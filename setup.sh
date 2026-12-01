#!/usr/bin/env bash
# sd-runner-rack: set up THIS machine as a rack runner, from a clone of the
# repo on this machine (docs/INSTALL.md). Nothing is ever set up from
# another computer, and nothing runs without a person: at this terminal, or
# (--claude) approving each step in an attended Claude Code session on this
# machine, typing the sudo password themselves (THREAT-MODEL rule 6).
#
#   ./setup.sh            install: checks, Node 22, doctor, guided enroll
#   ./setup.sh status     how this machine is doing (no sudo)
#   ./setup.sh pause      finish the current job, then take no more
#   ./setup.sh resume     take jobs again
#   ./setup.sh test       verify the isolation rules + the full self-test
#   ./setup.sh update     fast-forward to origin/main, refresh, self-test, restart
#   ./setup.sh remove     undo everything (the enrollment, then what this script added)
#   ./setup.sh node       only the verified Node (for Claude Code's project guard; any time)
#   ./setup.sh help
#
# Bash on purpose: it runs before Node exists. Everything after the checks
# and Node is the `sdrr` CLI (TypeScript), run with the system-wide Node
# this script verified or installed. Never curl|sh, never a Node under /home.
#
# Root never runs files from the clone's working tree. `install` and
# `update` (the only two that take new code from the clone) check that the
# clone is yours alone, then build a ROOT-OWNED SNAPSHOT of exactly one
# commit from git's objects (`git archive`, run as you; the bytes captured
# and unpacked by root into /opt/sdrr/src/<commit>, then checked to hash to
# that commit's tree), and run the CLI, the Node download and its pinned
# keys from there. After enroll, /usr/local/sbin/sdrr-setup runs that
# snapshot's copy of this script: pause, resume, test, status and remove
# hand over to it, so they never run the clone either. What this does NOT
# stop: whoever controls your account controls your clone, so they can
# commit something and have it installed by the next install or update you
# run. The commit and how it relates to origin/main are shown each time.
#
# What this script itself adds is recorded in /var/lib/sdrr-setup/manifest
# (Node, if it installed it; apt packages it needed for that; the snapshots;
# the entry point), and `./setup.sh remove` undoes exactly that, after
# `sdrr remove` undid the enrollment (which deletes the sdrr-agent user and
# both services itself).
#
# Tests: bash test-setup.sh (sources this file; nothing runs on source).

set -euo pipefail
shopt -s inherit_errexit

# ---------------------------------------------------------------- where things are

# -P: the physical path (no symlink on the way), which is what the ownership walk checks.
SETUP_SH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"
REPO="$(dirname "$SETUP_SH")"
# A filesystem root prefix: "" on a real machine. Only tests change it (after sourcing).
R=""
# The uid that must own a system Node and the snapshots (tests: their own uid).
ROOT_OWNER=0
# Where the ownership walk above the clone stops: "/" on a real machine (tests: their temp dir).
PATH_CHECK_TOP="/"
# The Node pins come from ONE place, images/flavors.Dockerfile (what the job
# images use too), and the release keys from images/keys/. Set by node_pins.
NODE_VERSION="" NODE_SHA256=""
NODE_KEYRING="" NODE_FPRS=""
NODE_MIN="22.18.0"
SETUP_MANIFEST_REL="/var/lib/sdrr-setup/manifest"
# Root-owned snapshots of one commit each, and the marker at the top of one
# (packages/agent/src/install/steps.ts SNAPSHOT_MARK: the agent copy checks it).
SNAP_BASE_REL="/opt/sdrr/src"
SNAP_MARK=".sdrr-source-commit"
# The root-owned entry point installed after enroll: runs the snapshot's setup.sh.
ENTRY_REL="/usr/local/sbin/sdrr-setup"
# The snapshot root runs code from (absolute, under $R), and its commit. Set by
# make_snapshot, or at start when this script IS a snapshot's copy.
SNAP="" COMMIT=""
# The workspaces the CLI resolves through node_modules/@sdrr (no other runtime dependency).
WORKSPACES="shared scanner isolation mirrors agent cli"
# Tools the Node download needs, and the Ubuntu package for each.
NEEDED_TOOLS="curl gpg gpgv xz"
# The Node found or installed (absolute path), set by ensure_node / find_node.
NODE=""
# Env vars that mean "an automated environment, not a person at a terminal".
# The same list as packages/agent/src/enroll.ts CI_ENV_VARS (test-setup.sh checks they match).
CI_VARS="CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI"
# The only PATH any command run for root or for the owner gets.
SAFE_PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
# Variable names passed through clean_node besides its fixed set: none on a
# real machine (tests set a pattern after sourcing, for their fake node's log).
NODE_PASS_RE=""

# clean_node <node> <args...>: run Node with a clean environment. Node reads
# NODE_OPTIONS (--require, --import, --inspect), NODE_PATH, NODE_EXTRA_CA_CERTS
# and more from the environment, which `sudo -E` or a root shell would hand
# over: that would run someone's code as root. The CLI needs only PATH (it
# finds nft, docker, systemctl through it), HOME and a locale.
clean_node() {
	local args=(PATH="$SAFE_PATH" LANG=C.UTF-8) v
	if [ "$(my_uid)" = 0 ]; then args+=(HOME=/root); else args+=(HOME="${HOME:-/nonexistent}"); fi
	# The CI markers go through, so the CLI's own rule-6 check (enroll.ts CI_ENV_VARS)
	# still sees them; check_person refuses them first anyway. They load no code.
	for v in $CI_VARS; do [ -z "${!v:-}" ] || args+=("$v=${!v}"); done
	if [ -n "$NODE_PASS_RE" ]; then
		while IFS= read -r v; do [[ "$v" =~ $NODE_PASS_RE ]] && args+=("$v=${!v}"); done < <(compgen -e)
	fi
	/usr/bin/env -i "${args[@]}" "$@"
}

# ---- the attended Claude Code path (THREAT-MODEL rule 6, Nico 2026-11-20)
# `./setup.sh <cmd> --claude`: Claude Code runs this, for THIS machine, in an
# attended interactive session, and the person approves each step at Claude
# Code's permission prompt. Claude Code's shell has no terminal (stdin is
# /dev/null, no controlling TTY), so in this mode the TTY check is replaced
# by claude_problems (the process table) and sudo asks for the password in
# a root-owned askpass window on this machine's screen (sudo -A): the
# password goes from that window to sudo, never through Claude. With no such
# window, setup stops before root and the person runs that one step in their
# own terminal (EXIT_ROOT_STEP). A guardrail, not proof that a person is
# there: the permission prompt and the person-typed password are the gates.
ATTENDED=""                 # "claude" with --claude
PLAN_OK=""                  # --plan-ok <hash>: the enroll plan the person approved (install --claude only)
PROC_ROOT="/proc"           # the process table (tests: a fake one)
SELF_PID=""                 # where the ancestor walk starts ("" = $$; tests set it)
# Same lists as packages/agent/src/attended.ts (test-setup.sh checks they match).
CLAUDE_REFUSED_FLAGS="--print --dangerously-skip-permissions --allow-dangerously-skip-permissions --permission-prompt-tool --input-format --output-format --sdk-url --settings --setting-sources --allowedTools --allowed-tools"
CLAUDE_REFUSED_MODES="bypassPermissions dontAsk auto"
# Askpass helpers sudo may run (root-owned system programs only, never a file
# from the clone: whoever controls the clone could make it keep the password).
ASKPASS_CANDIDATES="/usr/bin/ssh-askpass /usr/lib/openssh/gnome-ssh-askpass /usr/bin/ksshaskpass /usr/bin/lxqt-openssh-askpass /usr/lib/ssh/x11-ssh-askpass"
# Exit code when --claude can't get the person's root password through a
# window: nothing was changed, the person runs this step in a terminal.
EXIT_ROOT_STEP=5

# ---------------------------------------------------------------- output

say()  { printf '%s\n' "$*"; }
step() { printf '\nStep %s/%s: %s\n' "$1" "$2" "$3"; }
# die <message> <fix>: what went wrong, and what to do about it. Exit 1.
die() {
	printf '\nsetup.sh: %s\n' "$1" >&2
	[ -n "${2:-}" ] && printf '  Fix: %s\n' "$2" >&2
	exit 1
}
# refuse: a safety guard said no. Exit 3 (like the sdrr CLI).
refuse() {
	printf '\nsetup.sh: refused: %s\n' "$1" >&2
	[ -n "${2:-}" ] && printf '  %s\n' "$2" >&2
	exit 3
}
# Hand this process over to another program (tests replace it to see what would run).
hand_over() { exec "$@"; }

# ---------------------------------------------------------------- step 1: checks

is_tty() { [ -t 0 ] && [ -t 1 ]; }
my_uid() { id -u; }

# Rule 6: a person at a real terminal (or, with --claude, an attended Claude
# Code session on this machine), outside any CI. Checked before sudo too,
# because sudo's env_reset would hide the CI variables afterwards.
check_person() {
	if [ "$ATTENDED" = claude ]; then
		check_attended
	else
		is_tty || refuse "not running in a terminal (stdin and stdout must be a TTY)" \
			"Only a person at this machine's terminal may set it up: open a terminal on it (or ssh -t into it) and run ./setup.sh there. From an attended Claude Code session on this machine: ./setup.sh <command> --claude (you approve each step)."
	fi
	local v
	for v in $CI_VARS; do
		if [ -n "${!v:-}" ]; then
			refuse "running inside CI ($v is set)" "A rack machine is set up by a person, never by automation (THREAT-MODEL rule 6)."
		fi
	done
}

# proc_stat <pid>: "comm<TAB>ppid<TAB>tty_nr" from /proc/<pid>/stat (comm can
# hold spaces and parentheses: it ends at the LAST ")"). Returns 1 if unreadable.
proc_stat() {
	local line="" comm rest ppid tty
	{ IFS= read -r line <"$PROC_ROOT/$1/stat" || [ -n "$line" ]; } 2>/dev/null || return 1
	case "$line" in *"("*")"*) ;; *) return 1 ;; esac
	comm="${line#*(}"; comm="${comm%)*}"
	rest="${line##*)}"
	read -r _ ppid _ _ tty _ <<<"$rest"
	[[ "$ppid" =~ ^[0-9]+$ ]] && [[ "$tty" =~ ^-?[0-9]+$ ]] || return 1
	printf '%s\t%s\t%s' "$comm" "$ppid" "$tty"
}

# proc_uids <pid>: "real<TAB>effective" uid from /proc/<pid>/status. Returns 1
# if unreadable or malformed (the caller refuses: fail closed).
proc_uids() {
	local line real eff
	line="$(grep -m1 '^Uid:' "$PROC_ROOT/$1/status" 2>/dev/null)" || return 1
	read -r _ real eff _ <<<"$line"
	[[ "$real" =~ ^[0-9]+$ ]] && [[ "$eff" =~ ^[0-9]+$ ]] || return 1
	printf '%s\t%s' "$real" "$eff"
}

# is_claude <comm> <argv...>: Claude Code itself (the native binary, or node
# running the npm package's cli.js).
is_claude() {
	local comm="$1"; shift
	[ "$comm" = claude ] && return 0
	[ "$#" -ge 1 ] && [ "${1##*/}" = claude ] && return 0
	[ "$#" -ge 2 ] || return 1
	[[ "$2" =~ (^|/)@anthropic-ai/claude-code/cli\.m?js$ ]] || [ "${2##*/}" = claude ]
}

# refused_flags <argv...>: the headless / no-prompt flags in a Claude Code
# command line, space-separated ("" = none). Same rules as attended.ts.
refused_flags() {
	local found="" a name v i args=("$@")
	for (( i=1; i<${#args[@]}; i++ )); do
		a="${args[i]}"
		[ "$a" = -- ] && break
		name="${a%%=*}"
		if [[ " $CLAUDE_REFUSED_FLAGS " == *" $name "* ]]; then found="$found $name"
		elif [[ "$a" =~ ^-[A-Za-z]*p[A-Za-z]*$ ]]; then found="$found -p"
		elif [ "$name" = --permission-mode ]; then
			if [[ "$a" == *=* ]]; then v="${a#*=}"; else v="${args[i+1]:-}"; fi
			[[ " $CLAUDE_REFUSED_MODES " == *" $v "* ]] && found="$found --permission-mode=$v"
		fi
	done
	printf '%s' "${found# }"
}

# claude_problems: why this process isn't run from an attended interactive
# Claude Code session ("" = it is). Walks the process table up from this
# process: the NEAREST Claude Code ancestor must not run as root (a root
# session, e.g. `ssh root@vps` then `claude`, gets root for every step
# without the person typing a password: rule 6, like NOPASSWD below), must
# have a controlling terminal and none of the refused flags. Read from /proc, so it holds after sudo too.
claude_problems() {
	local pid="${SELF_PID:-$$}" i st comm ppid tty argv flags
	for (( i=0; i<64; i++ )); do
		st="$(proc_stat "$pid")" || break
		IFS=$'\t' read -r comm ppid tty <<<"$st"
		if [ "$pid" != "${SELF_PID:-$$}" ]; then
			argv=()
			[ -r "$PROC_ROOT/$pid/cmdline" ] && mapfile -d '' -t argv <"$PROC_ROOT/$pid/cmdline" 2>/dev/null
			if is_claude "$comm" "${argv[@]}"; then
				local uids real eff
				uids="$(proc_uids "$pid")" || { echo "can't tell which user Claude Code (pid $pid) runs as ($PROC_ROOT/$pid/status unreadable): refused, since a root session would skip your password"; return; }
				IFS=$'\t' read -r real eff <<<"$uids"
				# Numeric (base 10: "00" is root too; an overflowing value wraps and is refused).
				(( 10#$real != 0 && 10#$eff != 0 )) || { echo "Claude Code (pid $pid) runs as root: every step would get root without you typing a password (THREAT-MODEL rule 6: you authenticate root). Log in as your normal user (one with sudo rights), start claude there and try again, or run ./setup.sh yourself in your terminal"; return; }
				[ "$tty" != 0 ] || { echo "Claude Code (pid $pid) has no terminal: a headless or background session can't set up a machine"; return; }
				flags="$(refused_flags "${argv[@]}")"
				[ -z "$flags" ] || { echo "Claude Code (pid $pid) was started with $flags: setup needs a session where a person approves each step"; return; }
				return 0
			fi
		fi
		[ "$ppid" -gt 1 ] && [ "$ppid" != "$pid" ] || break
		pid="$ppid"
	done
	echo "not started from a Claude Code session (no claude process above this one)"
}

# --claude: an attended Claude Code session on this machine, nothing else.
check_attended() {
	local p fix="--claude is only for an attended Claude Code session on this machine (claude in a terminal, Manual mode, you approve each step). At a terminal yourself: run ./setup.sh without --claude."
	if [ "$(my_uid)" != 0 ]; then
		# Before sudo only: env_reset clears these for root.
		[ "${CLAUDECODE:-}" = 1 ] || refuse "--claude, but this isn't Claude Code's shell (CLAUDECODE isn't 1)" "$fix"
		case "${CLAUDE_CODE_ENTRYPOINT:-cli}" in
			cli) ;;
			*) refuse "--claude, but Claude Code runs here as '${CLAUDE_CODE_ENTRYPOINT}', not the interactive terminal CLI (headless, SDK, CI or an editor)" "$fix" ;;
		esac
	fi
	p="$(claude_problems)"
	[ -z "$p" ] || refuse "$p" "$fix"
	# Settings that switch the project hook (the per-step prompt) off, or skip
	# prompts from the start, without a flag on the command line. A text check
	# of the files Claude Code reads: a guardrail, like the rest.
	# As root (after sudo) HOME is root's: check the clone owner's settings then.
	local s home="${HOME:-/nonexistent}" again="Remove that setting (or run ./setup.sh yourself in a terminal), then try again."
	[ "$(my_uid)" != 0 ] || home="$(owner_home)"
	for s in "$home/.claude/settings.json" "$home/.claude/settings.local.json" "$REPO/.claude/settings.local.json" "$R/etc/claude-code/managed-settings.json"; do
		[ -r "$s" ] || continue
		if grep -qE '"disableAllHooks"[[:space:]]*:[[:space:]]*true' "$s"; then
			refuse "$s turns Claude Code's hooks off (disableAllHooks), so no step would be put to you for approval" "$again"
		fi
		if grep -qE '"defaultMode"[[:space:]]*:[[:space:]]*"(bypassPermissions|dontAsk|auto|acceptEdits)"' "$s"; then
			refuse "$s starts Claude Code in a mode that skips, auto-answers or doesn't show every prompt (defaultMode)" "$again"
		fi
		# An "env" block reaches the hooks: it could choose the guard's Node (PATH) or load code into it (NODE_OPTIONS).
		if grep -qE '"(PATH|NODE_OPTIONS|NODE_PATH)"[[:space:]]*:' "$s"; then
			refuse "$s sets PATH, NODE_OPTIONS or NODE_PATH for Claude Code (its \"env\" block), which reaches the project's safety guard" "$again"
		fi
	done
}

# The account can use sudo without a password (NOPASSWD, or a cached
# credential sudo -k doesn't ignore): then Claude would get root without the
# person typing anything, so --claude refuses to use sudo itself.
sudo_needs_no_password() { sudo -n -k true >/dev/null 2>&1 </dev/null; }

# The askpass helper sudo shows its password window with (--claude): a
# root-owned system program, every directory above it root's alone, and a
# screen on this machine to show it on. Returns 1 when there is none.
find_askpass() {
	local a f o m
	[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || return 1
	for a in $ASKPASS_CANDIDATES; do
		# -f: through the alternatives symlinks to the real program, which is what runs.
		f="$(readlink -f -- "$R$a" 2>/dev/null)" || continue
		[ -f "$f" ] && [ -x "$f" ] || continue
		read -r o _ m <<<"$(path_meta "$f")"
		[ "$o" = "$ROOT_OWNER" ] && ! (( 8#$m & 8#022 )) || continue
		[ -z "$(root_dir_problem "$(dirname "$f")")" ] || continue
		printf '%s' "$f"
		return 0
	done
	return 1
}

# --claude and sudo can't get the password through a window: stop before
# root (nothing changed) and say exactly what the person runs themselves.
root_step_for_person() {
	{
		if [ "${2:-}" = nopasswd ]; then
			printf '\nsetup.sh: stopped before root: this account can use sudo WITHOUT a password, so Claude would get root without you typing anything (THREAT-MODEL rule 6: you authenticate root). Nothing was changed.\n'
		else
			printf '\nsetup.sh: stopped before root: this step needs your sudo password, and Claude Code\x27s shell has no terminal to ask for it in (Claude never handles your password). Nothing was changed.\n'
		fi
		printf '  Run this step yourself, in a terminal on this machine (another terminal window, or another ssh session into it):\n'
		printf '    cd %q && ./setup.sh %s\n' "$REPO" "$1"
		printf '  Then tell Claude it is done: it checks the result with ./setup.sh status.\n'
		[ "${2:-}" = nopasswd ] || printf '  (For a password window instead, on a machine with a desktop: an askpass helper such as ssh-askpass-gnome, then ./setup.sh %s --claude again.)\n' "$1"
	} >&2
	exit "$EXIT_ROOT_STEP"
}

# Ubuntu 24.04 or 26.04 on x86_64 only, for v1 (docs/HARDWARE.md).
check_os() {
	local f="$R/etc/os-release" id ver arch
	[ -r "$f" ] || refuse "can't read /etc/os-release" "v1 runs on Ubuntu 24.04 or 26.04 (x86_64) only."
	id="$(. "$f" && printf '%s' "${ID:-}")"
	ver="$(. "$f" && printf '%s' "${VERSION_ID:-}")"
	arch="$(uname -m)"
	[ "$id" = ubuntu ] || refuse "this is ${id:-an unknown OS}, not Ubuntu" "v1 runs on Ubuntu 24.04 or 26.04 LTS (x86_64). Install Ubuntu on this machine (docs/HARDWARE.md)."
	case "$ver" in 24.04|26.04) ;; *) refuse "Ubuntu $ver isn't supported" "v1 supports Ubuntu 24.04 and 26.04 LTS: upgrade with do-release-upgrade, or reinstall." ;; esac
	[ "$arch" = x86_64 ] || refuse "this machine is $arch, not x86_64" "v1 runs on 64-bit Intel/AMD machines only."
}

# Not root: say why, then run again with sudo (the same subcommand).
ensure_root() {
	[ "$(my_uid)" = 0 ] && return 0
	say "This step changes the system (services, a locked system user, firewall rules), so it needs root."
	if [ "$ATTENDED" = claude ]; then
		local ap extra=(--claude)
		[ -z "$PLAN_OK" ] || extra+=(--plan-ok "$PLAN_OK")
		ap="$(find_askpass)" || root_step_for_person "$1"
		! sudo_needs_no_password || root_step_for_person "$1" nopasswd
		say "Running it again with sudo: the system's password window (askpass) opens on this machine's screen now. Type your password there yourself (Claude never sees it)."
		# -k: never a cached credential; the person types the password for this step.
		exec env SUDO_ASKPASS="$ap" sudo -k -A -- "$SETUP_SH" "$@" "${extra[@]}"
	fi
	say "Running it again with sudo: you may be asked for your password."
	exec sudo -- "$SETUP_SH" "$@"
}

# ---------------------------------------------------------------- the clone and its owner

# The clone belongs to a person; git runs as them, never as root on their repository.
owner_uid()  { stat -c %u "$REPO"; }
owner_gid()  { stat -c %g "$REPO"; }
owner_home() { getent passwd "$(owner_uid)" | cut -d: -f6; }

# Run a command as the clone's owner: their uid and primary group, NO
# supplementary groups, and a scrubbed environment (nothing of root's).
as_owner() {
	local uid
	uid="$(owner_uid)"
	if [ "$(my_uid)" = "$uid" ]; then "$@"; return; fi
	[ "$(my_uid)" = 0 ] || die "can't act as the clone's owner (uid $uid)" "Run ./setup.sh as that user (or with sudo)."
	setpriv --reuid="$uid" --regid="$(owner_gid)" --clear-groups -- env -i PATH="$SAFE_PATH" HOME="$(owner_home)" LANG=C.UTF-8 "$@"
}

# git on the clone, as its owner: no system or global config, no hooks, no
# fsmonitor command, no prompts (packages/agent/src/install/steps.ts runs git
# the same way). git_fetch keeps the owner's global config and prompts: the
# fetch needs their credentials.
GIT_SAFE_OPTS=(-c core.hooksPath=/dev/null -c core.fsmonitor=false)
git_owner() {
	as_owner env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 \
		git "${GIT_SAFE_OPTS[@]}" -C "$REPO" "$@"
}
git_fetch() { as_owner env GIT_CONFIG_NOSYSTEM=1 git "${GIT_SAFE_OPTS[@]}" -C "$REPO" "$@"; }

# "<uid> <gid> <octal mode>" of a path, not following a final symlink (tests replace it to fake an owner).
path_meta() { stat -c '%u %g %a' -- "$1"; }

# private_group <gid> <uid>: that group is the user's own: it has the user's
# name, lists no members, and no other account has it as its primary group.
# Read from /etc/passwd and /etc/group only (an NSS/LDAP group isn't seen,
# so it doesn't count as private: refused, never assumed).
private_group() {
	local gid="$1" uid="$2" user gname members
	user="$(awk -F: -v u="$uid" '$3 == u { print $1; exit }' "$R/etc/passwd" 2>/dev/null || true)"
	IFS=: read -r gname _ _ members <<<"$(awk -F: -v g="$gid" '$3 == g { print; exit }' "$R/etc/group" 2>/dev/null || true)"
	[ -n "$user" ] && [ "$gname" = "$user" ] && [ -z "$members" ] || return 1
	[ -z "$(awk -F: -v g="$gid" -v u="$uid" '$4 == g && $3 != u { print $1; exit }' "$R/etc/passwd")" ]
}

# writers_problem <path> <uid>: why someone other than root or <uid> could
# change <path> ("" = only they can). World-writable is refused, sticky or
# not (a /tmp-like parent); group-writable only for <uid>'s private group.
writers_problem() {
	local p="$1" uid="$2" o g m
	read -r o g m <<<"$(path_meta "$p")"
	if [ "$o" != "$ROOT_OWNER" ] && [ "$o" != "$uid" ]; then echo "$p belongs to uid $o, not to you or root"; return; fi
	if (( 8#$m & 8#002 )); then echo "$p is writable by everyone (mode $m)"; return; fi
	if (( 8#$m & 8#020 )) && ! private_group "$g" "$uid"; then echo "$p is writable by group $g, which isn't yours alone (mode $m)"; return; fi
	return 0
}

# Why the clone isn't safe to take code from ("" = it is): it must belong to
# the person who ran sudo (or to root, without sudo), and it and EVERY
# directory above it must be writable only by them or root, or anyone who can
# write there could swap the commit root installs. Its .git must be a plain
# directory of its own (no worktree pointer, no borrowed objects), and nothing
# in it may belong to or be writable by anyone else.
clone_problems() {
	local want="${SUDO_UID:-0}" real d o g pg bad
	real="$(realpath -e -- "$REPO" 2>/dev/null)" || { echo "$REPO can't be resolved"; return; }
	read -r o _ _ <<<"$(path_meta "$real")"
	[ "$o" = "$want" ] || echo "the clone $real belongs to uid $o, but you are uid $want: run ./setup.sh as the clone's owner (it uses sudo itself)"
	d="$real"
	while :; do
		writers_problem "$d" "$want"
		[ "$d" = / ] || [ "$d" = "$PATH_CHECK_TOP" ] && break
		d="$(dirname "$d")"
	done
	if [ ! -d "$real/.git" ] || [ -L "$real/.git" ]; then
		echo "$real/.git isn't a directory (a worktree or submodule checkout): use a plain clone"; return
	fi
	[ ! -e "$real/.git/objects/info/alternates" ] || echo "$real/.git borrows objects from another repository (objects/info/alternates): use a plain clone"
	[ ! -e "$real/.git/commondir" ] && [ ! -L "$real/.git/commondir" ] || echo "$real/.git takes its objects and refs from another directory (commondir): use a plain clone"
	# A symlink anywhere in .git (objects/, refs/, config) could lead outside the
	# checks below, into a directory others can write: none is allowed.
	bad="$(find "$real/.git" -type l -print -quit 2>/dev/null)" || { echo "can't read all of $real/.git"; return; }
	[ -z "$bad" ] || { echo "$bad (in the clone's .git) is a symlink: use a plain clone"; return; }
	# Group-writable files in .git are fine only with the owner's private group (umask 002 on Ubuntu).
	pg=()
	read -r _ g _ <<<"$(path_meta "$real")"
	if private_group "$g" "$want"; then pg=(! -gid "$g"); fi
	bad="$(find "$real/.git" \( \( ! -uid "$want" ! -uid "$ROOT_OWNER" \) -o \( ! -type l -perm -0002 \) -o \( ! -type l -perm -0020 "${pg[@]}" \) \) -print -quit 2>/dev/null)" \
		|| { echo "can't read all of $real/.git (find failed), so it can't be checked"; return; }
	[ -z "$bad" ] || echo "$bad (in the clone's .git) can be changed by someone other than you"
}

check_clone() {
	local p
	p="$(clone_problems)"
	[ -z "$p" ] || refuse "this clone isn't yours alone, so root won't take code from it:
$(printf '%s\n' "$p" | awk 'NR <= 10 { print "      " $0 }')" \
		"Clone the repo into a directory only you (and root) can write, e.g. under your home folder, and run ./setup.sh there."
}

# No local changes, and nothing hidden from git status. Only a commit is ever
# installed (the snapshot comes from git's objects), so this is about what you
# see being what runs: a modified file would NOT be installed, silently.
check_clean() {
	local dirty hidden
	dirty="$(git_owner status --porcelain --untracked-files=normal)" || die "git status failed in $REPO" "Is this a clone of the repo?"
	[ -z "$dirty" ] || refuse "this clone has local changes:
$(printf '%s\n' "$dirty" | awk 'NR <= 10 { print "      " $0 }')" \
		"Setup installs exactly a commit (root runs a root-owned copy made from git's objects, never your files), so what you see must be that commit. Commit or stash them (git stash -u), then run ./setup.sh again."
	# skip-worktree (S) and assume-unchanged (lower-case tag): git status can't see them.
	hidden="$(git_owner ls-files -v | awk 'substr($0, 1, 1) ~ /^[a-zS]$/ && substr($0, 2, 1) == " " { if (++n <= 10) print substr($0, 3) }')"
	[ -z "$hidden" ] || refuse "files in this clone are hidden from git status (skip-worktree or assume-unchanged):
$(printf '%s\n' "$hidden" | sed 's/^/      /')" \
		"They may differ from the commit. Clear the flags (git update-index --no-skip-worktree --no-assume-unchanged <file>), then run ./setup.sh again."
}

# ---------------------------------------------------------------- the root-owned snapshot

snap_base() { printf '%s' "$R$SNAP_BASE_REL"; }

# Root's own git on root's own temporary repository (never the clone's):
# the tree id of a plain directory, as git would record it.
tree_id_of() {
	local dir="$1" gd id
	local g=(env -i PATH="$SAFE_PATH" HOME=/nonexistent GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -c core.autocrlf=false -c core.hooksPath=/dev/null)
	gd="$(mktemp -d)"
	# No attribute from the snapshot's own .gitattributes may normalise bytes (eol, ident,
	# filters, encodings): the tree id must be of the bytes exactly as unpacked.
	if "${g[@]}" --git-dir="$gd" init -q && printf '* -text -ident -filter -working-tree-encoding\n' >"$gd/info/attributes" && "${g[@]}" --git-dir="$gd" --work-tree="$dir" add -A -f && id="$("${g[@]}" --git-dir="$gd" write-tree)"; then
		rm -rf -- "$gd"; printf '%s' "$id"; return 0
	fi
	rm -rf -- "$gd"; return 1
}

# mkdir_recorded </abs/path>: create a root-owned 0755 directory if it isn't there, and record it.
mkdir_recorded() {
	[ -d "$R$1" ] && return 0
	mkdir -p -- "$R$1"; chmod 755 -- "$R$1"; record rmdir "$1"
}

# Why <dir> or a directory above it (up to / or the test root) isn't root's
# alone ("" = it is): each a real directory, root-owned, not group/world-writable.
root_dir_problem() {
	local d="$1" o m
	while :; do
		[ -d "$d" ] && [ ! -L "$d" ] || { echo "$d isn't a directory"; return; }
		read -r o _ m <<<"$(path_meta "$d")"
		[ "$o" = "$ROOT_OWNER" ] || { echo "$d isn't owned by root"; return; }
		(( 8#$m & 8#022 )) && { echo "$d is writable by group or others"; return; }
		[ "$d" = / ] || [ "$d" = "${R:-/}" ] || [ "$d" = "$R" ] && break
		d="$(dirname "$d")"
	done
	return 0
}

# Why a snapshot isn't root's alone ("" = it is): the marker, the snapshot and
# every directory above it root-owned and not group/world-writable, nothing
# inside owned by anyone else or writable by others, and no symlink but the
# workspace links.
snapshot_problem() {
	local s="$1" d o m bad
	[ -f "$s/$SNAP_MARK" ] && [ ! -L "$s/$SNAP_MARK" ] || { echo "$s isn't a snapshot (no $SNAP_MARK)"; return; }
	d="$(root_dir_problem "$s")"
	[ -z "$d" ] || { echo "$d"; return; }
	bad="$(find "$s" \( ! -uid "$ROOT_OWNER" -o \( ! -type l -perm /022 \) \) -print -quit)"
	[ -z "$bad" ] || { echo "$bad (in the snapshot) isn't root's alone"; return; }
	bad="$(find "$s" -type l ! -path "$s/node_modules/@sdrr/*" -print -quit)"
	[ -z "$bad" ] || { echo "$bad (in the snapshot) is a symlink"; return; }
	check_links_in "$s" >/dev/null || { echo "$s/node_modules/@sdrr isn't exactly the workspace links"; return; }
}

# Build /opt/sdrr/src/<commit> from the clone's HEAD, root-owned:
#   1. as the owner: HEAD's commit and tree ids, and only plain files in it
#      (a symlink or a submodule is refused);
#   2. as the owner, `git archive` of that commit, written to a file ROOT
#      opened in root's own directory; unpacked by root (no owners, no modes
#      from the archive);
#   3. root's own git checks the unpacked tree hashes to the commit's tree id
#      (an export-subst or export-ignore attribute, or a filter that changed
#      bytes, is refused): the snapshot is exactly that commit;
#   4. the workspace links, root-owned, nothing group/world-writable, then
#      moved into place and recorded (./setup.sh remove deletes it).
make_snapshot() {
	local commit tree kinds base dest part got
	commit="$(git_owner rev-parse --verify --quiet 'HEAD^{commit}')" || die "git can't read HEAD in $REPO" "Is this a clone of the repo?"
	tree="$(git_owner rev-parse --verify --quiet "$commit^{tree}")" || die "git can't read the tree of $commit" "Run git fsck in $REPO."
	[[ "$commit" =~ ^[0-9a-f]{40}$ ]] && [[ "$tree" =~ ^[0-9a-f]{40}$ ]] || die "git gave an odd commit id '${commit:0:80}'" "Is this a clone of the repo?"
	kinds="$(git_owner ls-tree -r --full-tree "$commit" | awk '$1 != "100644" && $1 != "100755" { if (++n <= 5) print "      " $1 " " $4 }')"
	[ -z "$kinds" ] || refuse "commit ${commit:0:12} holds something other than plain files (a symlink or submodule):
$kinds" "Root installs only plain files. Check out a commit of the repo (main) and run ./setup.sh again."
	mkdir_recorded /opt/sdrr
	mkdir_recorded "$SNAP_BASE_REL"
	base="$(snap_base)"; dest="$base/$commit"; part="$dest.partial"
	# Before root writes anything there: /opt/sdrr/src and every directory above it root's alone.
	local bp; bp="$(root_dir_problem "$base")"
	[ -z "$bp" ] || refuse "$SNAP_BASE_REL isn't root's alone, so root won't build a snapshot there: $bp" "Fix the owner/mode (sudo chown root:root, chmod 755), or remove it if setup.sh didn't make it."
	rm -rf -- "$part" "$part.tar"
	mkdir -m 700 -- "$part"
	# noclobber: never write through something planted at that name (it was just removed).
	if ! ( set -o noclobber; git_owner archive --format=tar "$commit" >"$part.tar" ); then
		rm -rf -- "$part" "$part.tar"; die "git archive of $commit failed" "Run git fsck in $REPO, then ./setup.sh again."
	fi
	# The archive's bytes come from a process the owner controls (they could
	# attach to it): before root unpacks anything, every member must be a plain
	# file or directory (no symlink, hardlink, device or FIFO that could make
	# tar write or link outside the snapshot), with no absolute or `..` path.
	local odd
	odd="$( { tar -tvf "$part.tar" | awk 'substr($1, 1, 1) != "-" && substr($1, 1, 1) != "d" { print "      " $0 }'
		tar -tf "$part.tar" | awk '/^\// || /(^|\/)\.\.(\/|$)/ || /(^|\/)\.git(\/|$)/ { print "      " $0 }'; } | awk 'NR <= 5')"
	if [ -n "$odd" ]; then
		rm -rf -- "$part" "$part.tar"
		refuse "the archive of ${commit:0:12} holds something other than plain files and directories under it:
$odd" "Use a plain clone of the repo."
	fi
	if ! tar -x --no-same-owner --no-same-permissions -f "$part.tar" -C "$part"; then
		rm -rf -- "$part" "$part.tar"; die "couldn't unpack the snapshot of $commit" "Check the disk (df -h /opt), then ./setup.sh again."
	fi
	rm -f -- "$part.tar"
	# git trees hold no empty directory: one in the archive isn't part of the commit.
	find "$part" -mindepth 1 -type d -empty -delete
	got="$(tree_id_of "$part")" || { rm -rf -- "$part"; die "couldn't hash the snapshot of $commit" "Is git installed (apt install git)?"; }
	if [ "$got" != "$tree" ]; then
		rm -rf -- "$part"
		refuse "the unpacked snapshot isn't exactly commit ${commit:0:12} (its tree is $got, the commit's is $tree)" \
			"Something (a .gitattributes export-subst/export-ignore, or a filter in the clone's git config) changed the files. Use a plain clone of the repo."
	fi
	printf '%s\n' "$commit" >"$part/$SNAP_MARK"
	mkdir -p -- "$part/node_modules/@sdrr"
	local p
	for p in $WORKSPACES; do ln -s "../../packages/$p" "$part/node_modules/@sdrr/$p"; done
	chown -R 0:0 -- "$part"
	chmod -R go-w -- "$part"
	chmod 755 -- "$part"
	rm -rf -- "$dest"
	mv -- "$part" "$dest"
	grep -qxF "tree $SNAP_BASE_REL/$commit" "$(manifest)" 2>/dev/null || record tree "$SNAP_BASE_REL/$commit"
	p="$(snapshot_problem "$dest")"
	[ -z "$p" ] || die "the snapshot isn't root's alone: $p" "Run sudo ./setup.sh remove, then ./setup.sh again."
	SNAP="$dest" COMMIT="$commit"
}

# How the installed commit relates to origin/main, as this clone last fetched it.
commit_relation() {
	local om n
	om="$(git_owner rev-parse --verify --quiet refs/remotes/origin/main)" || { echo "this clone has no origin/main to compare it with"; return 0; }
	if [ "$om" = "$COMMIT" ]; then echo "it is origin/main, as this clone last fetched it"; return 0; fi
	if git_owner merge-base --is-ancestor "$COMMIT" "$om"; then
		n="$(git_owner rev-list --count "$COMMIT..$om")"
		echo "it is on origin/main, $n commit(s) behind it, as this clone last fetched it"; return 0
	fi
	n="$(git_owner rev-list --count "$om..$COMMIT")"
	echo "WARNING: it is NOT on origin/main: $n commit(s) exist only in this clone and were never reviewed on main"
}

show_commit() {
	say "  Root will run commit $COMMIT"
	say "  ($(commit_relation)),"
	say "  from a root-owned copy in $SNAP_BASE_REL/$COMMIT, never from this clone's files."
}

# Delete every snapshot but the current one (after a successful update).
prune_snapshots() {
	local d
	for d in "$(snap_base)"/*; do
		[ -e "$d" ] || continue
		[ "$d" = "$SNAP" ] && continue
		[[ "$(basename "$d")" =~ ^[0-9a-f]{40}(\.partial(\.tar)?)?$ ]] && rm -rf -- "$d"
	done
	return 0
}

# ---------------------------------------------------------------- the installed entry point

entry() { printf '%s' "$R$ENTRY_REL"; }

# Point /usr/local/sbin/sdrr-setup at the current snapshot's setup.sh (root-owned, 0755).
install_entry() {
	local e tmp
	e="$(entry)"; tmp="$e.new"
	[ -d "$(dirname "$e")" ] || die "$(dirname "$e") is missing" "It is part of every Ubuntu install: sudo mkdir -p $(dirname "$ENTRY_REL"), then ./setup.sh again."
	printf '#!/bin/bash\n# Generated by sd-runner-rack ./setup.sh; ./setup.sh remove deletes it.\n# Runs the root-owned copy of commit %s (never a clone).\nexec /bin/bash %s "$@"\n' "$COMMIT" "$SNAP/setup.sh" >"$tmp"
	chown 0:0 -- "$tmp"
	chmod 755 -- "$tmp"
	mv -f -- "$tmp" "$e"
	grep -qxF "file $ENTRY_REL" "$(manifest)" 2>/dev/null || record file "$ENTRY_REL"
	say "  $ENTRY_REL now runs commit ${COMMIT:0:12}: pause, resume, test, status and remove use it, not this clone."
}

# The snapshot the entry point runs ("" if it isn't one of ours).
entry_target() {
	local t
	t="$(sed -n 's|^exec /bin/bash \(.*\)/setup\.sh "\$@"$|\1|p' "$(entry)" 2>/dev/null | awk 'NR == 1')"
	[[ "$t" =~ ^"$R$SNAP_BASE_REL"/[0-9a-f]{40}$ ]] && printf '%s' "$t"
	return 0
}

# Why the entry point isn't safe to run as root ("" = it is).
entry_problem() {
	local e d o m t
	e="$(entry)"
	[ -f "$e" ] && [ ! -L "$e" ] || { echo "$ENTRY_REL isn't a regular file"; return; }
	d="$e"
	while :; do
		read -r o _ m <<<"$(path_meta "$d")"
		[ "$o" = "$ROOT_OWNER" ] || { echo "$d isn't owned by root"; return; }
		(( 8#$m & 8#022 )) && { echo "$d is writable by group or others"; return; }
		[ "$d" = / ] || [ "$d" = "${R:-/}" ] || [ "$d" = "$R" ] && break
		d="$(dirname "$d")"
	done
	t="$(entry_target)"
	[ -n "$t" ] || { echo "$ENTRY_REL doesn't run a snapshot in $SNAP_BASE_REL"; return; }
	snapshot_problem "$t"
}

# Run <cmd> with the installed copy instead of this clone. Returns 1 when
# there is none (or when this script already IS that copy).
use_installed() {
	local cmd="$1" e p
	[ -z "$SNAP" ] || return 1
	e="$(entry)"
	[ -e "$e" ] || [ -L "$e" ] || return 1
	p="$(entry_problem)"
	[ -z "$p" ] || refuse "the installed $ENTRY_REL isn't safe to run as root: $p" "Run ./setup.sh from your clone to reinstall it, or ask a rack admin."
	local claude=(); [ "$ATTENDED" = claude ] && claude=(--claude)
	if [ "$cmd" = status ] || [ "$(my_uid)" = 0 ]; then hand_over "$e" "$cmd" "${claude[@]}"; return 0; fi
	if [ "$ATTENDED" = claude ]; then
		local ap
		ap="$(find_askpass)" || root_step_for_person "$cmd"
		! sudo_needs_no_password || root_step_for_person "$cmd" nopasswd
		say "This needs root: running the installed copy ($ENTRY_REL) with sudo, not this clone. The system's password window (askpass) opens on this machine's screen now: type your password there yourself (Claude never sees it)."
		hand_over env SUDO_ASKPASS="$ap" sudo -k -A -- "$e" "$cmd" --claude
		return 0
	fi
	say "This needs root: running the installed copy ($ENTRY_REL) with sudo, not this clone. You may be asked for your password."
	hand_over sudo -- "$e" "$cmd"
}

# ---------------------------------------------------------------- step 2: Node

# The directory code and pins come from: the snapshot; the clone only when not root.
code_dir() {
	if [ -n "$SNAP" ]; then printf '%s' "$SNAP"; return 0; fi
	[ "$(my_uid)" != 0 ] || refuse "root would use files from the clone" "This is a bug in setup.sh (it makes the root-owned snapshot first): please report it."
	printf '%s' "$REPO"
}

# The pinned Node 22: version and x64 checksum from images/flavors.Dockerfile, keys from images/keys/.
node_pins() {
	# Already set (tests set fake pins after sourcing; on a real run they start empty, above).
	[ -n "$NODE_VERSION" ] && return 0
	local src df
	src="$(code_dir)" || exit $?
	df="$src/images/flavors.Dockerfile"
	[ -r "$df" ] && [ -r "$src/images/keys/nodejs-release-keys.asc" ] && [ -r "$src/images/keys/nodejs-release-keys.fingerprints" ] \
		|| die "can't read the pinned Node 22 version and checksum from images/flavors.Dockerfile, or the release keys in images/keys/" "Use a clean clone of the repo (git status should be clean)."
	NODE_VERSION="$(sed -n 's/^ARG NODE22_VERSION=\(v[0-9.]*\)$/\1/p' "$df")"
	NODE_SHA256="$(sed -n 's/^ARG NODE22_SHA256_X64=\([0-9a-f]\{64\}\)$/\1/p' "$df")"
	NODE_KEYRING="$src/images/keys/nodejs-release-keys.asc"
	NODE_FPRS="$src/images/keys/nodejs-release-keys.fingerprints"
	[[ "$NODE_VERSION" =~ ^v22\.[0-9]+\.[0-9]+$ ]] && [[ "$NODE_SHA256" =~ ^[0-9a-f]{64}$ ]] \
		|| die "can't read the pinned Node 22 version and checksum from images/flavors.Dockerfile" "Use a clean clone of the repo (git status should be clean)."
}

# version_ge <a> <b>: a >= b, both x.y.z.
version_ge() {
	local IFS=. i a b
	read -r -a a <<<"$1"; read -r -a b <<<"$2"
	for i in 0 1 2; do
		[ "${a[i]:-0}" -gt "${b[i]:-0}" ] && return 0
		[ "${a[i]:-0}" -lt "${b[i]:-0}" ] && return 1
	done
	return 0
}

# Why a node binary can't be what root runs ("" = it can): the same rules as
# the agent's nodeBinProblems (root-owned, not group/world-writable, nothing
# a user controls on the way), plus the version.
node_problem() {
	local bin="$1" real ver d
	[ -x "$bin" ] || { echo "$bin isn't there"; return; }
	real="$(readlink -f "$bin")"
	case "$real" in "$R"/home/*|"$R"/root/*|"$R"/tmp/*|"$R"/var/tmp/*|"$R"/run/user/*|"$R"/dev/shm/*) echo "$bin is under a user's tree ($real)"; return ;; esac
	[ -f "$real" ] || { echo "$real isn't a regular file"; return; }
	# The binary and EVERY directory above it, for the real path and the path as
	# given (a writable /usr/local after chown -R would let its owner swap the
	# node root runs). Under a test root, only the part below R is checked.
	local p
	for p in "$real" "$bin"; do
		d="$p"
		while :; do
			if [ -e "$d" ]; then
				[ "$(stat -L -c %u "$d")" = "$ROOT_OWNER" ] || { echo "$d isn't owned by root"; return; }
				[ $(( 8#$(stat -L -c %a "$d") & 8#022 )) = 0 ] || { echo "$d is writable by group or others"; return; }
			fi
			[ "$d" = / ] || [ "$d" = "${R:-/}" ] || [ "$d" = "$R" ] && break
			d="$(dirname "$d")"
		done
	done
	ver="$(clean_node "$bin" --version 2>/dev/null || true)"
	[[ "$ver" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "$bin --version said '${ver:0:40}'"; return; }
	version_ge "${BASH_REMATCH[1]}" "$NODE_MIN" || { echo "$bin is Node ${BASH_REMATCH[1]}, older than $NODE_MIN"; return; }
	[ "${BASH_REMATCH[1]%%.*}" -ge 22 ] || { echo "$bin is too old"; return; }
	# The CLI and agent are .ts run directly: Node's built-in type stripping.
	# Ubuntu's nodejs package is built without it (issue #20), so the version
	# alone isn't enough.
	local ts
	ts="$(clean_node "$bin" -p 'process.features.typescript' 2>/dev/null || true)"
	case "$ts" in
		strip | transform) ;;
		*) echo "$bin can't run TypeScript (process.features.typescript is '${ts:0:20}'; Ubuntu's nodejs package is built without it)"; return ;;
	esac
}

# The first acceptable system-wide Node: ours, then the distribution's.
find_node() {
	local c
	for c in "$R/opt/sdrr/node/$NODE_VERSION/bin/node" "$R/usr/bin/node" "$R/usr/local/bin/node"; do
		if [ -z "$(node_problem "$c")" ]; then NODE="$c"; return 0; fi
	done
	return 1
}

manifest() { printf '%s\n' "$R$SETUP_MANIFEST_REL"; }
# Record one thing this script added (undone in reverse by remove_setup).
record() {
	local m; m="$(manifest)"
	mkdir -p "$(dirname "$m")"; chmod 700 "$(dirname "$m")"
	printf '%s %s\n' "$1" "$2" >>"$m"; chmod 600 "$m"
}

tool_package() { case "$1" in xz) echo xz-utils ;; *) echo "$1" ;; esac; }

# curl, gpg, gpgv, xz: installed from Ubuntu's own (signed) archive if missing, and recorded.
ensure_tools() {
	local t missing=()
	for t in $NEEDED_TOOLS; do command -v "$t" >/dev/null 2>&1 || missing+=("$(tool_package "$t")"); done
	[ "${#missing[@]}" = 0 ] && return 0
	say "  Installing what the verified download needs: ${missing[*]}"
	DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}" \
		|| die "apt-get couldn't install ${missing[*]}" "Run sudo apt-get update, then ./setup.sh again."
	for t in "${missing[@]}"; do record apt "$t"; done
}

# Install the pinned Node 22 to /opt/sdrr/node/<version>: SHASUMS256.txt
# verified with gpgv against the pinned release keys (fingerprints pinned),
# then the tarball's SHA-256 against both the signed list and the pin
# (images/fetch-toolchains.sh: the same verification the images use; root
# runs the snapshot's copy of it, with the snapshot's keys).
# Unpacked root-owned, never group/world-writable, and recorded.
install_node() {
	local base="$R/opt/sdrr" dest="$R/opt/sdrr/node/$NODE_VERSION" part src
	src="$(code_dir)" || exit $?
	part="$dest.partial"
	ensure_tools
	if [ ! -d "$base" ]; then mkdir -p "$base"; chmod 755 "$base"; record rmdir /opt/sdrr; fi
	if [ ! -d "$base/node" ]; then mkdir -p "$base/node"; chmod 755 "$base/node"; record rmdir /opt/sdrr/node; fi
	rm -rf "$part"
	if ! bash "$src/images/fetch-toolchains.sh" node "$NODE_VERSION" x64 "$NODE_SHA256" "$NODE_KEYRING" "$NODE_FPRS" "$part"; then
		rm -rf "$part"
		die "the Node $NODE_VERSION download didn't verify (signature or checksum), so nothing was installed from it" \
			"Check the network and run ./setup.sh again. If it keeps failing, don't work around it: tell a rack admin (the pins live in images/flavors.Dockerfile)."
	fi
	chown -R 0:0 "$part"
	chmod -R go-w "$part"
	rm -rf "$dest"
	mv "$part" "$dest"
	record tree "/opt/sdrr/node/$NODE_VERSION"
	local p; p="$(node_problem "$dest/bin/node")"
	[ -z "$p" ] || die "the installed Node isn't usable: $p" "Run sudo ./setup.sh remove, then ./setup.sh again."
	NODE="$dest/bin/node"
}

ensure_node() {
	node_pins
	if find_node; then say "  Using $NODE ($(clean_node "$NODE" --version))."; return 0; fi
	say "  No system-wide Node $NODE_MIN+ (root-owned, outside /home) here: installing the pinned $NODE_VERSION to /opt/sdrr/node."
	install_node
	say "  Installed $NODE ($(clean_node "$NODE" --version)), signature and checksum verified."
}

# A clone run as its owner (status before anything is installed) resolves
# @sdrr/* through node_modules/@sdrr: link the workspaces if `npm ci` never
# ran. Only symlinks to ../../packages/<name>; nothing is downloaded. Never
# for root (the snapshot has its own root-owned links).
ensure_links() {
	[ -z "$SNAP" ] || return 0
	[ "$(my_uid)" != 0 ] || return 0
	[ -e "$REPO/node_modules/@sdrr/cli/package.json" ] && return 0
	local p
	mkdir -p "$REPO/node_modules/@sdrr"
	for p in $WORKSPACES; do
		[ -e "$REPO/node_modules/@sdrr/$p" ] || ln -s "../../packages/$p" "$REPO/node_modules/@sdrr/$p"
	done
}

# check_links_in <dir>: node_modules/@sdrr/* there must be exactly the
# relative workspace links (node_modules is git-ignored, so no clean-tree
# check sees it). Prints the first wrong one; returns 1 if there is one.
check_links_in() {
	local p t
	for p in $WORKSPACES; do
		t="$(readlink "$1/node_modules/@sdrr/$p" 2>/dev/null || true)"
		[ "$t" = "../../packages/$p" ] || { printf '%s\n' "$p"; return 1; }
	done
}

# The sdrr CLI with the verified system-wide Node: from the snapshot, or (only
# when not root) from the clone.
sdrr() {
	local src p
	src="$(code_dir)" || exit $?
	if ! p="$(check_links_in "$src")"; then
		refuse "node_modules/@sdrr/$p isn't the workspace link (../../packages/$p)" \
			"Remove $src/node_modules (rm -rf node_modules) and run ./setup.sh again: it recreates the links."
	fi
	clean_node "$NODE" "$src/packages/cli/src/index.ts" "$@"
}

need_node_for() {
	node_pins
	find_node || die "this machine has no verified system-wide Node, so it isn't set up" "Run ./setup.sh to set it up."
	ensure_links
}

# ---------------------------------------------------------------- is the rack published yet?

# Exit code of ./setup.sh when the rack isn't published yet: the checks ran,
# nothing on this machine was changed, and only a rack admin can fix it.
EXIT_NOT_PUBLISHED=4

# committed_file <path>: that file as committed at the clone's HEAD (what a
# snapshot would hold), read as the clone's owner; empty if it isn't there.
committed_file() {
	# git_owner dies when it can't act as the owner (someone else's clone, not root):
	# then the file just reads as absent (not published), never an exit.
	can_read_clone || return 0
	git_owner show "HEAD:$1" 2>/dev/null || true
}

# This process may run git on the clone as its owner (it is the owner, or root).
can_read_clone() { local me; me="$(my_uid)"; [ "$me" = 0 ] || [ "$me" = "$(owner_uid)" ]; }

# rack_version_of <json text>: the one rack_config_version number in it, or
# "" when there isn't exactly one (then it counts as not published).
rack_version_of() {
	local m
	m="$(printf '%s\n' "$1" | grep -oE '"rack_config_version"[[:space:]]*:[[:space:]]*[0-9]+' || true)"
	[ -n "$m" ] && [ "$(printf '%s\n' "$m" | wc -l)" = 1 ] || return 0
	printf '%s' "${m##*[!0-9]}"
}

# The committed config/rack.json is published: rack_config_version >= 1. Only
# a hint that lets setup stop early: enroll still validates the root-owned
# copy strictly (packages/agent config.ts) and refuses an unpublished one.
rack_published() { [[ "$(rack_version_of "$(committed_file config/rack.json)")" =~ ^[1-9][0-9]{0,6}$ ]]; }

# What a rack admin still has to do before machines can take jobs, one line
# each, in order (nothing = nothing left). Read from the clone's HEAD.
rack_todo() {
	local v left
	left="$(committed_file broker/wrangler.toml | sed 's/#.*$//' | sed -nE 's/^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=.*REPLACE_WITH_.*$/\1/p' | paste -sd, - | sed 's/,/, /g')"
	[ -z "$left" ] || echo "deploy the broker: broker/wrangler.toml still has placeholders ($left) (docs/MANUAL-CHECKLIST.md steps 1-4)"
	v="$(rack_version_of "$(committed_file config/rack.json)")"
	[[ "$v" =~ ^[1-9][0-9]{0,6}$ ]] || echo "publish config/rack.json (it is rack_config_version ${v:-unreadable}): node config/publish-rack.ts --broker-url https://<broker host>, then a reviewed PR (step 6.5)"
	if committed_file config/runner-group.json | grep -qE '"group_id"[[:space:]]*:[[:space:]]*null'; then
		echo "record the runner group's id in config/runner-group.json (group_id is null; until then the broker keeps minting paused) (step 3.1)"
	fi
	return 0
}

# One line saying whether this machine could enroll now, then what's left.
rack_readiness() {
	local todo v
	if ! can_read_clone; then
		say "Rack readiness: unknown: this clone belongs to uid $(owner_uid), not you, so its config/rack.json wasn't read."
		return 0
	fi
	todo="$(rack_todo)"
	if rack_published; then
		v="$(rack_version_of "$(committed_file config/rack.json)")"
		if [ -z "$todo" ]; then say "Rack readiness: ready (config/rack.json version $v at this clone's HEAD)."
		else say "Rack readiness: machines can enroll (config/rack.json version $v); a rack admin still has to:"; fi
	else
		say "Rack readiness: NOT READY: this machine can't enroll yet. A rack admin still has to:"
	fi
	[ -z "$todo" ] || printf '%s\n' "$todo" | sed 's/^/  - /'
	return 0
}

# The rack isn't published: run the checks that change nothing (Node is only
# looked for, never installed; doctor runs as you from this clone, the way
# ./setup.sh status does), say what's missing, and stop with
# EXIT_NOT_PUBLISHED. Never sudo, no snapshot, no apt, no Node install: none
# of that is any use until enroll can proceed. The only thing written is the
# workspace links in this clone's own node_modules/@sdrr (as you), which
# doctor needs to run.
stop_not_published() {
	local doctor
	say "  OK: $(. "$R/etc/os-release" && printf '%s' "${PRETTY_NAME:-Ubuntu}"), $(uname -m), at a terminal."
	step 2 5 "Node.js $NODE_MIN+ (looked for only: nothing is installed until the rack is published)"
	if [ "$(my_uid)" = 0 ]; then
		say "  Running as root: the checks that run code from this clone are skipped. Run ./setup.sh without sudo to see them."
		doctor="skipped (run ./setup.sh without sudo)"
	else
		node_pins
		if find_node; then
			say "  Using $NODE ($(clean_node "$NODE" --version))."
			ensure_links
			step 3 5 "Check the hardware and OS (sdrr doctor, from this clone, as you)"
			if sdrr doctor --no-bench; then doctor="this machine can host a runner"
			else doctor="NOT ready: see the FAIL lines above (each says what to do)"; fi
		else
			say "  No system-wide Node $NODE_MIN+ here. Setup installs the pinned $NODE_VERSION (signature and checksum verified) once the rack is published, not now."
			doctor="skipped: it needs Node, which setup installs once the rack is published"
		fi
	fi
	{
		printf '\nsetup.sh: stopped: the rack isn\x27t published yet, so this machine can\x27t enroll. Nothing on this machine was changed.\n'
		printf '  Doctor: %s.\n' "$doctor"
		rack_readiness | sed 's/^/  /'
		printf '  When that is merged to main: git pull, then ./setup.sh again.\n'
	} >&2
	exit "$EXIT_NOT_PUBLISHED"
}

# ---------------------------------------------------------------- install

enrolled()  { [ -e "$R/etc/sd-runner-rack/agent.json" ]; }
half_done() { [ -e "$R/etc/sd-runner-rack/install-manifest.json" ]; }

# Only a clone takes new code (the installed copy runs what it is).
from_clone_only() {
	[ -z "$SNAP" ] || die "the installed copy ($ENTRY_REL) doesn't $1" "Run ./setup.sh $1 from your clone of the repo (cd into it first)."
}

cmd_install() {
	from_clone_only install
	step 1 5 "Check this machine (a person at a terminal, not CI, Ubuntu 24.04/26.04 x86_64, root) and the clone"
	check_person
	check_os
	# Before sudo and before anything is written: an unpublished rack stops here.
	enrolled || rack_published || stop_not_published
	ensure_root install
	check_person
	say "  OK: $(. "$R/etc/os-release" && printf '%s' "${PRETTY_NAME:-Ubuntu}"), $(uname -m), root, at a terminal."

	if enrolled && { [ -e "$(entry)" ] || [ -L "$(entry)" ]; }; then
		step 5 5 "Already set up"
		say "This machine is already enrolled. To update it: ./setup.sh update. To undo everything: ./setup.sh remove."
		say "Its status:"
		use_installed status
		return 0
	fi

	check_clone
	check_clean
	make_snapshot
	show_commit

	step 2 5 "Node.js $NODE_MIN+ for the agent (system-wide, signature and checksum verified)"
	ensure_node

	if enrolled; then
		# Enrolled before the entry point existed: install it, from this commit.
		step 5 5 "Already set up"
		install_entry
		say "This machine is already enrolled. Its status:"
		sdrr status || true
		say ""
		say "To update it: ./setup.sh update. To undo everything: ./setup.sh remove."
		return 0
	fi

	step 3 5 "Check the hardware and OS (sdrr doctor)"
	if ! sdrr doctor --no-bench; then
		die "this machine isn't ready yet: see the FAIL lines above (each says what to do)" "Fix them, then run ./setup.sh again (nothing was installed for the rack yet)."
	fi
	say "  Doctor: this machine can host a runner."

	if half_done; then
		step 4 5 "Enroll (resuming: a step that was already done is skipped)"
	else
		step 4 5 "Enroll this machine (you confirm once, then sign in to GitHub)"
	fi
	show_commit
	local rc=0
	# --claude: enroll checks the attended session itself again (from /proc). With
	# no terminal to type "yes" in, it prints the plan and a hash and stops; the
	# person approves a second step with --plan-ok <that hash> (commands.ts).
	if [ "$ATTENDED" = claude ]; then
		local eargs=(enroll --claude); [ -z "$PLAN_OK" ] || eargs+=(--plan-ok "$PLAN_OK")
		sdrr "${eargs[@]}" || rc=$?
	else
		sdrr enroll || rc=$?
	fi
	case "$rc" in
		0) ;;
		3) [ "$ATTENDED" = claude ] && die "enroll stopped before registering this machine (see above)" \
			"If it printed its plan and a './setup.sh install --claude --plan-ok <hash>' line, that is expected: read the plan, and approve that command to go ahead with exactly it. Otherwise fix the cause and run ./setup.sh install --claude again: it resumes. To undo what was installed: ./setup.sh remove --claude."
			die "enroll stopped before registering this machine (see above)" "Fix the cause and run ./setup.sh again: it resumes. To undo what was installed: ./setup.sh remove." ;;
		*) die "enroll didn't finish (see above)" "Fix the cause and run ./setup.sh again: it resumes where it stopped. To undo everything: ./setup.sh remove." ;;
	esac

	step 5 5 "Done"
	install_entry
	say "This machine waits for a runner-rack-admins approval; it gets no job before that."
	say "Check it:  ./setup.sh status     Undo it:  ./setup.sh remove"
}

# ---------------------------------------------------------------- node

# `./setup.sh node`: only the verified system-wide Node (step 2 of install),
# at any time, the rack published or not. It is what the project's Claude
# Code guard (.claude/hooks/sdrr-guard.sh -> sdrr-guard.ts) needs to run on
# a fresh machine, so /join-rack can be used safely. A person runs it at the
# terminal: never --claude (without this Node the guard can't check Claude's
# steps). Recorded in the setup manifest; `./setup.sh remove` undoes it.
cmd_node() {
	from_clone_only node
	[ "$ATTENDED" != claude ] || refuse "./setup.sh node is the step that makes the project's safety guard work, so it can't be run by Claude" \
		"Run it yourself, in a terminal on this machine: cd $REPO && ./setup.sh node, then restart claude."
	step 1 2 "Check this machine (a person at a terminal, not CI, Ubuntu 24.04/26.04 x86_64) and the clone"
	check_person
	check_os
	if [ "$(my_uid)" != 0 ]; then
		node_pins
		if find_node; then say "  This machine already has a usable system-wide Node: $NODE ($(clean_node "$NODE" --version)). Nothing to do."; return 0; fi
	fi
	ensure_root node
	check_person
	check_clone
	check_clean
	make_snapshot
	show_commit
	step 2 2 "Node.js $NODE_MIN+ (system-wide, signature and checksum verified)"
	ensure_node
	say "Done: $NODE. Claude Code's project guard can run now: restart claude in this clone and type /join-rack. Undo: ./setup.sh remove."
}

# ---------------------------------------------------------------- update

# Fast-forward this clone to origin/main, and only that: no local changes
# (nothing hidden from git status either), on the main branch, the new commit
# a descendant of the current one. git runs as the clone's owner (their
# credentials fetch the private repo; root never runs git on a user's
# repository). What this checks is what git in YOUR clone reports: it keeps
# an honest clone on reviewed main, it can't stop someone who controls your
# account from rewriting that clone.
update_checkout() {
	local branch head
	check_clean
	branch="$(git_owner symbolic-ref --quiet --short HEAD || true)"
	[ "$branch" = main ] || refuse "this clone is on '${branch:-a detached HEAD}', not main" "Updates come only from main: git switch main, then ./setup.sh update."
	git_fetch fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main" \
		|| die "git fetch origin main failed" "Check the network and that you can read the repo (git fetch works for you), then run ./setup.sh update again."
	git_owner merge-base --is-ancestor HEAD refs/remotes/origin/main \
		|| refuse "this clone has commits that aren't on origin/main" "Updates install only origin/main: git reset --keep origin/main (after saving your work), then ./setup.sh update."
	git_owner merge --ff-only --quiet refs/remotes/origin/main \
		|| die "the fast-forward to origin/main failed" "Run git status in $REPO, fix it, then ./setup.sh update again."
	head="$(git_owner rev-parse HEAD)"
	[ "$head" = "$(git_owner rev-parse refs/remotes/origin/main)" ] || die "the clone isn't at origin/main after the update" "Run git status in $REPO."
	say "  The clone is at origin/main: ${head:0:12}."
}

cmd_update() {
	from_clone_only update
	# Rule 6: an update provisions new root code, so only a person at the terminal runs it.
	check_person
	ensure_root update
	check_person
	step 1 3 "Fast-forward this clone to origin/main (yours alone, no local changes, main only), then snapshot it"
	check_clone
	update_checkout
	make_snapshot
	show_commit
	step 2 3 "Node.js for the agent (the pinned version may have changed)"
	ensure_node
	step 3 3 "Refresh the agent and rack config, verify the rules, full self-test, restart (sdrr update)"
	if [ "$ATTENDED" = claude ]; then sdrr update --claude; else sdrr update; fi
	install_entry
	prune_snapshots
}

# ---------------------------------------------------------------- remove

# Undo what this script recorded, newest first. Only its own paths.
remove_setup() {
	local m kind arg lines i
	m="$(manifest)"
	[ -e "$m" ] || return 0
	mapfile -t lines <"$m"
	for (( i=${#lines[@]}-1; i>=0; i-- )); do
		kind="${lines[i]%% *}"; arg="${lines[i]#* }"
		case "$kind:$arg" in
			tree:/opt/sdrr/node/v*)
				[[ "$arg" =~ ^/opt/sdrr/node/v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "refusing to remove $arg: not a Node this script installed" "Look at $m."
				rm -rf -- "$R$arg"; say "  removed $arg" ;;
			tree:/opt/sdrr/src/*)
				[[ "$arg" =~ ^/opt/sdrr/src/[0-9a-f]{40}$ ]] || die "refusing to remove $arg: not a snapshot this script made" "Look at $m."
				rm -rf -- "$R$arg" "$R$arg.partial" "$R$arg.partial.tar"; say "  removed $arg" ;;
			file:/usr/local/sbin/sdrr-setup)
				rm -f -- "$R$arg" "$R$arg.new"; say "  removed $arg" ;;
			rmdir:/opt/sdrr|rmdir:/opt/sdrr/node|rmdir:/opt/sdrr/src)
				rmdir -- "$R$arg" 2>/dev/null && say "  removed $arg" || say "  kept $arg (not empty)" ;;
			apt:*)
				[[ "$arg" =~ ^[a-z0-9][a-z0-9.+-]*$ ]] || die "refusing to purge '$arg'" "Look at $m."
				DEBIAN_FRONTEND=noninteractive apt-get purge -y --no-remove "$arg" >/dev/null \
					|| die "apt-get purge $arg failed (or other packages now depend on it: then it stays)" "Remove the 'apt $arg' line from $m if you want to keep it, then run ./setup.sh remove again."
				say "  purged $arg" ;;
			*) die "the setup manifest has an entry it won't act on: ${lines[i]}" "Look at $m." ;;
		esac
	done
	rm -f -- "$m"
	rmdir -- "$(dirname "$m")" 2>/dev/null || true
}

# Anything the enrollment may have left (then `sdrr remove` must run first).
anything_enrolled() { enrolled || half_done || [ -e "$R/etc/sdrr-agent" ] || [ -L "$R/etc/sdrr-agent" ]; }

cmd_remove() {
	ensure_root remove
	if [ -n "$SNAP" ]; then
		local sp; sp="$(snapshot_problem "$SNAP")"
		[ -z "$sp" ] || refuse "this installed copy isn't root's alone: $sp" "Run ./setup.sh remove from your clone instead, or ask a rack admin."
	fi
	if anything_enrolled; then
		# The installed copy runs itself; a clone (an enroll that stopped before the
		# entry point existed) gets a root-owned snapshot of its HEAD first.
		if [ -z "$SNAP" ]; then check_clone; make_snapshot; fi
		node_pins
		find_node || die "the enrollment can't be undone without Node, and this script's Node is gone" "Run ./setup.sh to reinstall the verified Node, then ./setup.sh remove."
		step 1 2 "Revoke this machine and undo the enrollment (sdrr remove)"
		local rc=0
		sdrr remove || rc=$?
		[ "$rc" = 0 ] || die "sdrr remove didn't undo everything (see above): Node and the setup files are kept so you can run it again" "Fix the cause, then run ./setup.sh remove again."
	else
		step 1 2 "Nothing enrolled here"
	fi
	step 2 2 "Undo what setup.sh itself added (Node, if it installed it; the snapshots; $ENTRY_REL)"
	remove_setup
	say "Done: this machine is back as it was before ./setup.sh."
}

# ---------------------------------------------------------------- the rest

usage() {
	cat <<'EOF'
sd-runner-rack setup, run on the machine that becomes a runner.

  ./setup.sh            Set up this machine: checks, Node 22 (verified), doctor,
                        then enroll (you confirm once, then sign in to GitHub).
                        Run it again any time: it resumes, or says it's set up.
  ./setup.sh status     How this machine is doing (no sudo needed).
  ./setup.sh pause      Finish the current job, then take no more.
  ./setup.sh resume     Take jobs again.
  ./setup.sh test       Verify the isolation rules and run the full self-test.
  ./setup.sh update     Fast-forward this clone to origin/main (no local changes),
                        refresh the agent, self-test, restart.
  ./setup.sh remove     Revoke this machine and undo everything setup added.
  ./setup.sh node       Only the verified system-wide Node (any time, the rack
                        published or not): what Claude Code's project guard
                        needs on a fresh machine before /join-rack. You run
                        it, never Claude. ./setup.sh remove undoes it.
  ./setup.sh help       This text.

Root runs only a root-owned copy of one commit (/opt/sdrr/src/<commit>),
never this clone's files. After setup, status, pause, resume, test and
remove run the installed copy: sudo sdrr-setup <command> does the same.

Until a rack admin publishes config/rack.json, ./setup.sh runs its checks
(terminal, OS, Node, doctor), says what the admin still has to do, and
stops with exit 4 before sudo, installing or changing anything.

  --claude              Only from an attended Claude Code session on this
                        machine (/join-rack): you approve each step at
                        Claude Code's prompt, and type the sudo password
                        into the system's askpass window, never into Claude.
                        Refused in CI, headless (claude -p), a bypass or
                        auto mode, or without Claude Code above it. With no
                        password window possible, or sudo without a password
                        on this account, it stops (exit 5) and you run that
                        one step yourself in a terminal.
  --plan-ok <hash>      install --claude only: enroll prints its plan and a
                        hash and stops; approving the same command with
                        --plan-ok <that hash> goes ahead with exactly that plan.

Exit codes: 0 ok, 1 failed (the message says how to fix it), 2 usage,
3 refused by a safety guard, 4 the rack isn't published yet (nothing changed),
5 --claude: this step needs you to type the sudo password in a terminal (nothing changed).
EOF
}

# The CLI command behind each day-to-day subcommand.
cli_args() { case "$1" in test) echo "isolate --test" ;; *) echo "$1" ;; esac; }

# pause, resume, test, status run here: as the installed copy, or (status
# only, never as root) from a clone on a machine with nothing installed.
cmd_local() {
	local cmd="$1" p
	if [ -n "$SNAP" ]; then
		p="$(snapshot_problem "$SNAP")"
		[ -z "$p" ] || refuse "this installed copy isn't root's alone: $p" "Run ./setup.sh from your clone to reinstall it, or ask a rack admin."
		[ "$cmd" = status ] || ensure_root "$cmd"
		need_node_for "$cmd"
		# shellcheck disable=SC2046 # cli_args is one or two fixed words
		sdrr $(cli_args "$cmd")
		return
	fi
	case "$cmd" in
		status)
			[ "$(my_uid)" != 0 ] || refuse "root runs only the installed copy, never a clone, and nothing is installed here" "Run ./setup.sh status without sudo."
			rack_readiness
			need_node_for status
			sdrr status ;;
		*) die "this machine isn't set up: there is no $ENTRY_REL" "Run ./setup.sh to set it up (on a machine enrolled before $ENTRY_REL existed, ./setup.sh installs it)." ;;
	esac
}

main() {
	# [command] [--claude [--plan-ok <hash>]], in any order; nothing else.
	local cmd="" a
	while [ "$#" -gt 0 ]; do
		a="$1"; shift
		case "$a" in
			--claude) ATTENDED=claude ;;
			--plan-ok)
				[ "$#" -gt 0 ] && [[ "$1" =~ ^[0-9a-f]{12}$ ]] || { usage >&2; exit 2; }
				PLAN_OK="$1"; shift ;;
			-h|--help|help) [ -z "$cmd" ] && cmd=help || { usage >&2; exit 2; } ;;
			-*) usage >&2; exit 2 ;;
			*) [ -z "$cmd" ] && cmd="$a" || { usage >&2; exit 2; } ;;
		esac
	done
	cmd="${cmd:-install}"
	# --plan-ok only answers enroll's plan, so only with install --claude.
	[ -z "$PLAN_OK" ] || { [ "$ATTENDED" = claude ] && [ "$cmd" = install ]; } || { usage >&2; exit 2; }
	# Running as the installed copy (a snapshot has the marker and no .git).
	if [ -f "$REPO/$SNAP_MARK" ] && [ ! -e "$REPO/.git" ]; then
		SNAP="$REPO" COMMIT="$(head -c 40 "$REPO/$SNAP_MARK")"
	fi
	# --claude: the attended Claude Code session is checked first, for every
	# command (also remove, pause, resume, test), before sudo or anything else.
	[ "$ATTENDED" != claude ] || [ "$cmd" = help ] || check_person
	case "$cmd" in
		install) cmd_install ;;
		status|pause|resume|test) use_installed "$cmd" || cmd_local "$cmd" ;;
		update) cmd_update ;;
		node) cmd_node ;;
		remove) use_installed remove || cmd_remove ;;
		help|-h|--help) usage ;;
		*) usage >&2; exit 2 ;;
	esac
}

# Run only when executed, never when sourced (tests). `exit` on the same
# line: bash has read it all before `update` (or `remove`, deleting the
# installed copy) can change this file on disk.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; exit $?; fi
