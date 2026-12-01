#!/usr/bin/env bash
# Offline tests for setup.sh: it is SOURCED (nothing runs on source) and its
# functions are run against a temp root, fake commands first on PATH
# (sudo, uname, id, apt-get, chown, setpriv), a fake Node release signed
# with a throwaway GPG key (file:// URLs, like images/test-fetch-toolchains.sh),
# a fake `node` that stands in for the sdrr CLI, and real git repositories
# for the clone root snapshots and for `update`. Every refusal is proven to
# refuse. Nothing touches the real system, needs root, or uses the network.
# Run: bash test-setup.sh
set -uo pipefail
# setup.sh runs as root (umask 022); a desktop umask 002 makes every test dir
# group-writable, which node_problem rightly refuses. Pin it (issue #20).
umask 022

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ME="$(/usr/bin/id -u)" MYG="$(/usr/bin/id -g)"
# These tests run inside CI themselves: clear the CI markers so each case sets only the one it tests.
unset CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI
# ... and the Claude Code / desktop markers (these tests may themselves run inside Claude Code, or on a desktop).
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT DISPLAY WAYLAND_DISPLAY SUDO_ASKPASS
SCRIPT="$HERE/setup.sh"
T="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# ---------------------------------------------------------------- fakes on PATH

mkdir -p "$T/bin"
fake() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$T/bin/$1"; chmod +x "$T/bin/$1"; }
fake sudo     'printf "%s\n" "$*" >>"$T_LOG/sudo"; [ -z "${SUDO_ASKPASS:-}" ] || printf "%s\n" "$SUDO_ASKPASS" >>"$T_LOG/askpass"; [ "${1:-}" != -n ] || exit "${FAKE_SUDO_N_RC:-1}"; exit "${FAKE_SUDO_RC:-0}"'
fake uname    'if [ "${1:-}" = -m ]; then echo "${FAKE_ARCH:-x86_64}"; else exec /usr/bin/uname "$@"; fi'
fake id       'if [ "${1:-}" = -u ] && [ -n "${FAKE_UID:-}" ]; then echo "$FAKE_UID"; else exec /usr/bin/id "$@"; fi'
fake apt-get  'printf "%s\n" "$*" >>"$T_LOG/apt"; exit "${FAKE_APT_RC:-0}"'
fake chown    'printf "%s\n" "$*" >>"$T_LOG/chown"'
fake setpriv  'printf "%s\n" "$*" >>"$T_LOG/setpriv"; while [ "$1" != -- ]; do shift; done; shift; exec "$@"'
export PATH="$T/bin:$PATH" T_LOG="$T/log"
mkdir -p "$T_LOG"

# ---------------------------------------------------------------- a fake Node release (throwaway signing keys)

mkkey() {
	local home="$T/gpg-$1"; mkdir -m 700 "$home"
	gpg --homedir "$home" --batch --quiet --passphrase '' --quick-gen-key "$1 <$1@test.invalid>" ed25519 sign never 2>/dev/null
	gpg --homedir "$home" --batch --armor --export >"$T/$1.asc"
	gpg --homedir "$home" --with-colons --list-keys | awk -F: '/^fpr/{print $10; exit}' >"$T/$1.fpr"
}
mkkey release
mkkey rogue
V=v22.23.5
# The fake node: `--version` answers like Node; anything else is the sdrr CLI,
# logged, exiting with FAKE_<SUBCOMMAND>_RC (default 0).
mk_node_release() { # <signing key> -> prints the tarball sha256
	local dist="$T/dist-$1" stage="$T/stage-$1"
	rm -rf "$dist" "$stage"; mkdir -p "$dist/$V" "$stage/node-$V-linux-x64/bin"
	cat >"$stage/node-$V-linux-x64/bin/node" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = --version ]; then echo v22.23.5; exit 0; fi
if [ "${1:-}" = -p ]; then echo strip; exit 0; fi
printf '%s\n' "$1" >>"$T_LOG/sdrr-src" # which index.ts ran: the snapshot's, never a clone's when root
shift
printf '%s\n' "$*" >>"$T_LOG/sdrr"
rc_var="FAKE_$(printf '%s' "${1:-x}" | tr 'a-z-' 'A-Z_')_RC"
echo "sdrr $*"
exit "${!rc_var:-0}"
EOF
	chmod 755 "$stage/node-$V-linux-x64/bin/node"
	tar -cJf "$dist/$V/node-$V-linux-x64.tar.xz" -C "$stage" "node-$V-linux-x64"
	local sum; sum="$(sha256sum "$dist/$V/node-$V-linux-x64.tar.xz" | awk '{print $1}')"
	printf '%s  node-%s-linux-x64.tar.xz\n' "$sum" "$V" >"$dist/$V/SHASUMS256.txt"
	gpg --homedir "$T/gpg-$1" --batch --quiet --yes --detach-sign --output "$dist/$V/SHASUMS256.txt.sig" "$dist/$V/SHASUMS256.txt"
	echo "$sum"
}
SUM="$(mk_node_release release)"
ROGUE_SUM="$(mk_node_release rogue)"

G=(git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main)
# mk_repo <dir>: a clone-like git repository with one commit: the real
# fetch-toolchains.sh and setup.sh, the six workspace packages, and (ignored,
# like after npm ci) the workspace links.
mk_repo() {
	local d="$1" p
	rm -rf "$d"; mkdir -p "$d/images" "$d/node_modules/@sdrr" "$d/packages/cli/src"
	cp "$HERE/images/fetch-toolchains.sh" "$d/images/"
	cp "$HERE/setup.sh" "$d/setup.sh"
	for p in shared scanner isolation mirrors agent cli; do mkdir -p "$d/packages/$p"; echo '{}' >"$d/packages/$p/package.json"; ln -s "../../packages/$p" "$d/node_modules/@sdrr/$p"; done
	echo '// the sdrr CLI (the fake node stands in for it)' >"$d/packages/cli/src/index.ts"
	# A published rack (most cases run past the "not published yet" stop; mk_unpublished undoes this).
	mkdir -p "$d/config" "$d/broker"
	printf '{\n  "$comment": "test",\n  "rack_config_version": 3,\n  "broker_url": "https://broker.test"\n}\n' >"$d/config/rack.json"
	printf '{ "name": "sd-runner-rack", "group_id": 7 }\n' >"$d/config/runner-group.json"
	printf 'name = "sdrr-broker"\n[vars]\nGITHUB_APP_ID = "123"   # was REPLACE_WITH_APP_ID\n' >"$d/broker/wrangler.toml"
	echo 'node_modules/' >"$d/.gitignore"
	"${G[@]}" -C "$d" init -q
	"${G[@]}" -C "$d" add -A
	"${G[@]}" -C "$d" commit -qm fixture
}
FIX="$T/repo"
mk_repo "$FIX"
FIX_HEAD="$(git -C "$FIX" rev-parse HEAD)"

# A fresh root per case: Ubuntu 26.04's os-release, /opt, /var/lib,
# /usr/local/sbin, and an account database where the test user is "tester"
# with a private group (its own name, no members).
new_root() {
	local r="$T/root-$1"
	rm -rf "$r"; mkdir -p "$r/etc" "$r/opt" "$r/var/lib" "$r/usr/bin" "$r/usr/local/sbin"
	printf 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04 LTS"\n' >"$r/etc/os-release"
	printf 'root:x:0:0:root:/root:/bin/bash\ntester:x:%s:%s::/home/tester:/bin/bash\n' "$ME" "$MYG" >"$r/etc/passwd"
	printf 'root:x:0:\ntester:x:%s:\n' "$MYG" >"$r/etc/group"
	echo "$r"
}

# Run setup.sh functions in a subshell: sourced, pointed at the fake root,
# the fake pins and the fixture repo; a person at a terminal by default,
# who ran sudo as the test user; the ownership walk stops at $T. hand_over
# (exec) prints what it would run instead.
# Usage: sx <root> <commands...> (a bash string, run after sourcing).
sx() {
	local root="$1"; shift
	( set +e
	  # shellcheck source=setup.sh
	  source "$SCRIPT"
	  R="$root" REPO="$FIX" ROOT_OWNER="$ME" PATH_CHECK_TOP="$T"
	  NODE_PASS_RE='^(T_LOG|FAKE_[A-Z_]+)$' # the fake node logs to T_LOG and exits FAKE_<CMD>_RC (clean_node passes only these)
	  export SUDO_UID="$ME"
	  NODE_VERSION="$V" NODE_SHA256="$SUM" NODE_KEYRING="$T/release.asc" NODE_FPRS="$T/release.fpr"
	  export SDRR_NODE_DIST="file://$T/dist-release"
	  is_tty() { return 0; }
	  hand_over() { printf 'HANDOVER %s\n' "$*"; }
	  eval "$*" )
}
# expect <name> <exit code> <regex on output> <root> <commands>
expect() {
	local name="$1" want_rc="$2" want="$3" root="$4"; shift 4
	local out rc
	out="$(sx "$root" "$@" 2>&1 </dev/null)"; rc=$?
	if [ "$rc" != "$want_rc" ]; then bad "$name: exit $rc, wanted $want_rc. Output: $out"; return; fi
	if ! printf '%s' "$out" | tr '\n' ' ' | grep -qE -- "$want"; then bad "$name: wanted /$want/ in: $out"; return; fi
	ok
}
snapshot() { (cd "$1" && find . -printf '%p %y %m\n' | sort && find . -type f -exec sha256sum {} + | sort); }
reset_logs() { rm -f "$T_LOG"/*; }

# ---------------------------------------------------------------- step 1: refusals

R1="$(new_root checks)"
# No terminal: the real is_tty, with stdin from /dev/null.
out="$( ( source "$SCRIPT"; R="$R1"; check_person ) 2>&1 </dev/null )"; rc=$?
[ "$rc" = 3 ] && grep -q "not running in a terminal" <<<"$out" && grep -q "Only a person" <<<"$out" && ok || bad "no TTY: exit $rc: $out"
for v in CI GITHUB_ACTIONS GITLAB_CI JENKINS_URL; do
	expect "CI refusal ($v)" 3 "running inside CI \($v is set\)" "$R1" "export $v=true; check_person"
done
expect "CI=false still counts (any value)" 3 "CI is set" "$R1" "export CI=false; check_person"
expect "a person, no CI: fine" 0 "^fine$" "$R1" "unset CI GITHUB_ACTIONS; check_person; echo fine"
expect "ubuntu 26.04 x86_64: fine" 0 "^fine$" "$R1" "check_os; echo fine"
R2="$(new_root debian)"; printf 'ID=debian\nVERSION_ID="12"\n' >"$R2/etc/os-release"
expect "wrong OS" 3 "debian, not Ubuntu.*Install Ubuntu|Fix|Ubuntu 24.04 or 26.04" "$R2" "check_os"
R3="$(new_root jammy)"; printf 'ID=ubuntu\nVERSION_ID="22.04"\n' >"$R3/etc/os-release"
expect "old Ubuntu" 3 "Ubuntu 22.04 isn't supported" "$R3" "check_os"
expect "wrong arch" 3 "aarch64, not x86_64" "$R1" "export FAKE_ARCH=aarch64; check_os"
R4="$(new_root noos)"; rm "$R4/etc/os-release"
expect "no os-release" 3 "can't read /etc/os-release" "$R4" "check_os"

# Not root: says why, then re-runs itself through sudo with the same subcommand.
reset_logs
expect "not root -> sudo" 0 "needs root.*with sudo" "$R1" "export FAKE_UID=1000; ensure_root install; echo NOT-REACHED"
grep -qx -- "-- $SCRIPT install" "$T_LOG/sudo" && ok || bad "sudo argv: $(cat "$T_LOG/sudo" 2>/dev/null)"
expect "root: no sudo" 0 "^ok$" "$R1" "export FAKE_UID=0; ensure_root install; echo ok"

# The whole install refuses before anything is touched: no TTY -> nothing installed, sudo never called.
reset_logs
R5="$(new_root notty)"; before="$(snapshot "$R5")"
out="$( ( source "$SCRIPT"; R="$R5"; REPO="$FIX"; export FAKE_UID=1000; cmd_install ) 2>&1 </dev/null )"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$T_LOG/sudo" ] && [ "$(snapshot "$R5")" = "$before" ] && ok || bad "install without a TTY: exit $rc, sudo $(cat "$T_LOG/sudo" 2>/dev/null): $out"

# The CI list is enroll's (one list in two languages; they must agree).
ts_list="$(sed -n 's/^export const CI_ENV_VARS = \[\(.*\)\] as const;$/\1/p' "$HERE/packages/agent/src/enroll.ts" | tr -d '", ' | tr ',' ' ')"
sh_list="$( ( source "$SCRIPT"; printf '%s' "$CI_VARS" ) | tr -d ' ')"
[ -n "$ts_list" ] && [ "$ts_list" = "$sh_list" ] && ok || bad "CI vars differ: enroll.ts '$ts_list' vs setup.sh '$sh_list'"

# ---------------------------------------------------------------- --claude: an attended Claude Code session (rule 6)

# A fake process table: pid 40 is setup.sh, 30 the Bash tool's shell, 20 Claude Code, 10 a login shell.
# Every process runs as uid 1000 (a normal login); CLAUDE_UIDS="<real> <effective>" overrides Claude Code's.
# mk_proc <dir> <claude tty_nr> <claude argv...>
mk_proc() {
	local d="$1" tty="$2"; shift 2
	rm -rf "$d"; mkdir -p "$d"
	pe() {
		local u="1000 1000"; [ "$1" != 20 ] || u="${CLAUDE_UIDS:-1000 1000}"
		mkdir -p "$d/$1"; printf '%s (%s) S %s %s %s %s -1 0\n' "$1" "$2" "$3" "$1" "$1" "$4" >"$d/$1/stat"
		local ur ue; read -r ur ue <<<"$u"
		printf 'Name:\t%s\nUid:\t%s\t%s\t%s\t%s\n' "$2" "$ur" "$ue" "$ue" "$ue" >"$d/$1/status"
	}
	pe 40 bash 30 0;  printf '%s\0' bash ./setup.sh install --claude >"$d/40/cmdline"
	pe 30 bash 20 0;  printf '%s\0' /bin/bash -c "./setup.sh install --claude" >"$d/30/cmdline"
	pe 20 claude 10 "$tty"; printf '%s\0' "$@" >"$d/20/cmdline"
	pe 10 bash 1 "$tty"; printf '%s\0' -bash >"$d/10/cmdline"
}
P_OK="$T/proc-ok";        mk_proc "$P_OK" 34816 claude
P_NOTTY="$T/proc-notty";  mk_proc "$P_NOTTY" 0 claude
P_PRINT="$T/proc-print";  mk_proc "$P_PRINT" 34816 claude -p "set up this machine"
P_SKIP="$T/proc-skip";    mk_proc "$P_SKIP" 34816 claude --dangerously-skip-permissions
P_BYPASS="$T/proc-bypass"; mk_proc "$P_BYPASS" 34816 claude --permission-mode bypassPermissions
P_AUTO="$T/proc-auto";    mk_proc "$P_AUTO" 34816 claude --permission-mode=auto
P_NONE="$T/proc-none";    mk_proc "$P_NONE" 34816 claude; printf '20 (sshd) S 10 20 20 0 -1 0\n' >"$P_NONE/20/stat"; printf 'sshd\0' >"$P_NONE/20/cmdline"
# Claude Code as root (`ssh root@vps`, then `claude`; or `sudo claude`), as effective root only, and with an unreadable uid.
P_ROOTCL="$T/proc-rootcl"; CLAUDE_UIDS="0 0" mk_proc "$P_ROOTCL" 34816 claude
P_EUID0="$T/proc-euid0";  CLAUDE_UIDS="1000 0" mk_proc "$P_EUID0" 34816 claude
P_NOUID="$T/proc-nouid";  mk_proc "$P_NOUID" 34816 claude; rm "$P_NOUID/20/status"
P_REAL0="$T/proc-real0";   CLAUDE_UIDS="0 1000" mk_proc "$P_REAL0" 34816 claude
P_ZERO2="$T/proc-zero2";   mk_proc "$P_ZERO2" 34816 claude; printf 'Name:\tclaude\nUid:\t00\t00\t00\t00\n' >"$P_ZERO2/20/status"
P_JUNK="$T/proc-junk";     mk_proc "$P_JUNK" 34816 claude; printf 'Name:\tclaude\nUid:\t1000\t1000x\n' >"$P_JUNK/20/status"
# Nested sessions: pid 10 (normally a login shell) becomes an outer Claude Code. The NEAREST one (pid 20) decides.
nest_outer() { printf '10 (claude) S 1 10 10 34816 -1 0\n' >"$1/10/stat"; printf 'claude\0' >"$1/10/cmdline"; printf 'Name:\tclaude\nUid:\t%s\t%s\t%s\t%s\n' "$2" "$2" "$2" "$2" >"$1/10/status"; }
P_NEST_OK="$T/proc-nest-ok";   mk_proc "$P_NEST_OK" 34816 claude; nest_outer "$P_NEST_OK" 0
P_NEST_BAD="$T/proc-nest-bad"; CLAUDE_UIDS="0 0" mk_proc "$P_NEST_BAD" 34816 claude; nest_outer "$P_NEST_BAD" 1000
P_BADUID="$T/proc-baduid"; mk_proc "$P_BADUID" 34816 claude; printf 'Name:\tclaude\nUid:\tx\ty\n' >"$P_BADUID/20/status"
P_NPM="$T/proc-npm";      mk_proc "$P_NPM" 34816 node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js; printf '20 (node) S 10 20 20 34816 -1 0\n' >"$P_NPM/20/stat"
# In Claude Code's shell: no TTY (the real is_tty never passes here), CLAUDECODE=1, the interactive CLI.
CL="ATTENDED=claude; SELF_PID=40; is_tty() { return 1; }; owner_home() { echo $T/home-claude; }; export CLAUDECODE=1 CLAUDE_CODE_ENTRYPOINT=cli FAKE_UID=1000 HOME=$T/home-claude"
expect "--claude: attended session, no TTY: fine" 0 "^fine$" "$R1" "$CL; PROC_ROOT=$P_OK; check_person; echo fine"
expect "--claude: Claude Code from npm (node cli.js): fine" 0 "^fine$" "$R1" "$CL; PROC_ROOT=$P_NPM; check_person; echo fine"
expect "--claude: no TTY, entrypoint unset (older builds): fine" 0 "^fine$" "$R1" "$CL; unset CLAUDE_CODE_ENTRYPOINT; PROC_ROOT=$P_OK; check_person; echo fine"
# Negative cases: each one refuses (exit 3), before sudo.
expect "--claude refused: CI set" 3 "running inside CI \(GITHUB_ACTIONS is set\)" "$R1" "$CL; PROC_ROOT=$P_OK; export GITHUB_ACTIONS=true; check_person"
expect "--claude refused: not Claude Code's shell (no CLAUDECODE)" 3 "CLAUDECODE isn't 1" "$R1" "$CL; unset CLAUDECODE; PROC_ROOT=$P_OK; check_person"
expect "--claude refused: headless SDK entrypoint" 3 "runs here as 'sdk-cli', not the interactive terminal CLI" "$R1" "$CL; export CLAUDE_CODE_ENTRYPOINT=sdk-cli; PROC_ROOT=$P_OK; check_person"
expect "--claude refused: GitHub Action entrypoint" 3 "claude-code-github-action" "$R1" "$CL; export CLAUDE_CODE_ENTRYPOINT=claude-code-github-action; PROC_ROOT=$P_OK; check_person"
expect "--claude refused: no Claude Code above (flag without Claude)" 3 "not started from a Claude Code session" "$R1" "$CL; PROC_ROOT=$P_NONE; check_person"
expect "--claude refused: Claude Code without a terminal" 3 "has no terminal" "$R1" "$CL; PROC_ROOT=$P_NOTTY; check_person"
expect "--claude refused: claude -p" 3 "started with -p" "$R1" "$CL; PROC_ROOT=$P_PRINT; check_person"
expect "--claude refused: --dangerously-skip-permissions" 3 "started with --dangerously-skip-permissions" "$R1" "$CL; PROC_ROOT=$P_SKIP; check_person"
expect "--claude refused: bypassPermissions" 3 "permission-mode=bypassPermissions" "$R1" "$CL; PROC_ROOT=$P_BYPASS; check_person"
expect "--claude refused: auto mode" 3 "permission-mode=auto" "$R1" "$CL; PROC_ROOT=$P_AUTO; check_person"
expect "--claude refused: no process table" 3 "not started from a Claude Code session" "$R1" "$CL; PROC_ROOT=$T/nonexistent; check_person"
# As root (after sudo, env_reset: no CLAUDECODE): the process table still decides.
expect "--claude as root: attended chain: fine" 0 "^fine$" "$R1" "$CL; unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT; export FAKE_UID=0; PROC_ROOT=$P_OK; check_person; echo fine"
# Rule 6: the person authenticates root. A Claude Code that already is root gets it with no password: refused (negative cases).
expect "--claude refused: Claude Code runs as root (before sudo)" 3 "Claude Code \(pid 20\) runs as root.*you authenticate root" "$R1" "$CL; PROC_ROOT=$P_ROOTCL; check_person"
expect "--claude refused: root login (ssh root@vps) then claude" 3 "Claude Code \(pid 20\) runs as root" "$R1" "$CL; unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT; export FAKE_UID=0 HOME=/root; PROC_ROOT=$P_ROOTCL; check_person"
expect "--claude refused: Claude Code with effective uid 0" 3 "runs as root" "$R1" "$CL; PROC_ROOT=$P_EUID0; check_person"
expect "--claude refused: Claude Code with real uid 0" 3 "runs as root" "$R1" "$CL; PROC_ROOT=$P_REAL0; check_person"
expect "--claude refused: uid written as 00 is root (numeric compare)" 3 "runs as root" "$R1" "$CL; PROC_ROOT=$P_ZERO2; check_person"
expect "--claude refused: trailing junk after the uid is malformed" 3 "can't tell which user Claude Code" "$R1" "$CL; PROC_ROOT=$P_JUNK; check_person"
expect "--claude: a normal Claude Code inside a root one: the nearest decides, fine" 0 "^fine$" "$R1" "$CL; PROC_ROOT=$P_NEST_OK; check_person; echo fine"
expect "--claude refused: a root Claude Code inside a normal one" 3 "Claude Code \(pid 20\) runs as root" "$R1" "$CL; PROC_ROOT=$P_NEST_BAD; check_person"
expect "--claude refused: Claude Code's uid unreadable" 3 "can't tell which user Claude Code \(pid 20\) runs as" "$R1" "$CL; PROC_ROOT=$P_NOUID; check_person"
expect "--claude refused: Claude Code's uid malformed" 3 "can't tell which user Claude Code" "$R1" "$CL; PROC_ROOT=$P_BADUID; check_person"
expect "--claude as root: no Claude Code above: refused" 3 "not started from a Claude Code session" "$R1" "$CL; unset CLAUDECODE; export FAKE_UID=0; PROC_ROOT=$P_NONE; check_person"
# Without --claude, Claude Code's shell is refused by the TTY rule, and told about --claude.
expect "Claude Code's shell without --claude: refused, hint" 3 "not running in a terminal.*--claude" "$R1" "export CLAUDECODE=1; is_tty() { return 1; }; PROC_ROOT=$P_OK; SELF_PID=40; check_person"
# The flag lists are attended.ts's (one rule in two languages).
ts_flags="$(sed -n '/^export const CLAUDE_REFUSED_FLAGS = \[/,/\] as const;/p' "$HERE/packages/agent/src/attended.ts" | grep -oE '"--[A-Za-z-]+"' | tr -d '"' | paste -sd' ' -)"
ts_modes="$(sed -n 's/^export const CLAUDE_REFUSED_MODES = \[\(.*\)\] as const;$/\1/p' "$HERE/packages/agent/src/attended.ts" | tr -d '",' )"
sh_flags="$( ( source "$SCRIPT"; printf '%s' "$CLAUDE_REFUSED_FLAGS" ) )"
sh_modes="$( ( source "$SCRIPT"; printf '%s' "$CLAUDE_REFUSED_MODES" ) )"
[ -n "$ts_flags" ] && [ "$ts_flags" = "$sh_flags" ] && ok || bad "refused flags differ: attended.ts '$ts_flags' vs setup.sh '$sh_flags'"
[ -n "$ts_modes" ] && [ "$ts_modes" = "$sh_modes" ] && ok || bad "refused modes differ: attended.ts '$ts_modes' vs setup.sh '$sh_modes'"

# Root with --claude: sudo -A with a root-owned system askpass, the password window on this machine's screen.
RA="$(new_root askpass)"; mkdir -p "$RA/usr/lib/openssh"
printf '#!/bin/sh\n' >"$RA/usr/lib/openssh/gnome-ssh-askpass"; chmod 755 "$RA/usr/lib/openssh/gnome-ssh-askpass"
reset_logs
expect "--claude, not root, desktop + askpass -> sudo -A" 0 "password window \(askpass\) opens.*Claude never sees it" "$RA" "$CL; PROC_ROOT=$P_OK; export DISPLAY=:0; ensure_root install; echo NOT-REACHED"
grep -qx -- "-k -A -- $SCRIPT install --claude" "$T_LOG/sudo" && ok || bad "--claude sudo argv: $(cat "$T_LOG/sudo" 2>/dev/null)"
[ "$(cat "$T_LOG/askpass" 2>/dev/null)" = "$RA/usr/lib/openssh/gnome-ssh-askpass" ] && ok || bad "SUDO_ASKPASS: $(cat "$T_LOG/askpass" 2>/dev/null)"
grep -qx -- "-n -k true" "$T_LOG/sudo" && ok || bad "--claude didn't check for password-less sudo first: $(cat "$T_LOG/sudo" 2>/dev/null)"
# --plan-ok goes through sudo to the root side.
reset_logs
expect "--claude --plan-ok: passed on through sudo" 0 "password window" "$RA" "$CL; PROC_ROOT=$P_OK; export DISPLAY=:0; PLAN_OK=0123456789ab; ensure_root install"
grep -qx -- "-k -A -- $SCRIPT install --claude --plan-ok 0123456789ab" "$T_LOG/sudo" && ok || bad "--plan-ok sudo argv: $(cat "$T_LOG/sudo" 2>/dev/null)"
# Negative: sudo without a password (NOPASSWD) would give Claude root with no person: stop before root (exit 5), sudo -A never runs.
reset_logs
expect "--claude, password-less sudo: exit 5" 5 "sudo WITHOUT a password.*Nothing was changed.*\./setup\.sh install" "$RA" "$CL; PROC_ROOT=$P_OK; export DISPLAY=:0 FAKE_SUDO_N_RC=0; ensure_root install"
grep -q -- "-A" "$T_LOG/sudo" && bad "sudo -A ran although sudo needs no password" || ok
# Negative: settings that switch the hook off or skip prompts (user or local settings).
mkdir -p "$T/home-claude/.claude"
printf '{ "disableAllHooks": true }\n' >"$T/home-claude/.claude/settings.json"
expect "--claude refused: disableAllHooks in user settings" 3 "turns Claude Code's hooks off" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
printf '{ "permissions": { "defaultMode": "bypassPermissions" } }\n' >"$T/home-claude/.claude/settings.json"
expect "--claude refused: defaultMode bypassPermissions" 3 "skips, auto-answers or doesn.t show every prompt" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
printf '{ "permissions": { "defaultMode": "default" } }\n' >"$T/home-claude/.claude/settings.json"
expect "--claude: harmless user settings: fine" 0 "^fine$" "$R1" "$CL; PROC_ROOT=$P_OK; check_person; echo fine"
printf '{ "permissions": { "defaultMode": "auto" } }\n' >"$T/home-claude/.claude/settings.json"
expect "--claude refused: defaultMode auto" 3 "doesn't show every prompt" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
printf '{ "env": { "NODE_OPTIONS": "--require /tmp/x.js" } }\n' >"$T/home-claude/.claude/settings.json"
expect "--claude refused: an env block with NODE_OPTIONS" 3 "sets PATH, NODE_OPTIONS or NODE_PATH" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
printf '{ "env": { "PATH": "/home/x/bin:/usr/bin" } }\n' >"$T/home-claude/.claude/settings.local.json"; rm "$T/home-claude/.claude/settings.json"
expect "--claude refused: an env block with PATH (user local settings)" 3 "settings.local.json sets PATH" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
# As root (after sudo) the clone owner's settings are still the ones checked, not root's.
expect "--claude as root: the owner's settings are checked" 3 "settings.local.json sets PATH" "$R1" "$CL; unset CLAUDECODE; export FAKE_UID=0 HOME=/root; PROC_ROOT=$P_OK; check_person"
rm -f "$T/home-claude/.claude/settings.local.json"
mkdir -p "$FIX/.claude"; printf '{ "disableAllHooks": true }\n' >"$FIX/.claude/settings.local.json"
expect "--claude refused: disableAllHooks in the clone's local settings" 3 "settings.local.json turns Claude Code's hooks off" "$R1" "$CL; PROC_ROOT=$P_OK; check_person"
rm -rf "$FIX/.claude" "$T/home-claude"
# --plan-ok parsing (negative cases): only a 12-hex hash, only with install --claude.
expect "usage: --plan-ok without --claude" 2 "setup, run on the machine" "$R1" "main install --plan-ok 0123456789ab"
expect "usage: --plan-ok with remove" 2 "setup, run on the machine" "$R1" "$CL; PROC_ROOT=$P_OK; main remove --claude --plan-ok 0123456789ab"
expect "usage: --plan-ok bad hash" 2 "setup, run on the machine" "$R1" "main install --claude --plan-ok yes"
expect "usage: --plan-ok missing value" 2 "setup, run on the machine" "$R1" "main install --claude --plan-ok"
# Through a symlink (Debian alternatives): the real program is what sudo gets.
RAL="$(new_root askpass-link)"; mkdir -p "$RAL/usr/lib/ssh"
printf '#!/bin/sh\n' >"$RAL/usr/lib/ssh/x11-ssh-askpass"; chmod 755 "$RAL/usr/lib/ssh/x11-ssh-askpass"; ln -s ../lib/ssh/x11-ssh-askpass "$RAL/usr/bin/ssh-askpass"
reset_logs
expect "--claude: askpass via a symlink resolves to the program" 0 "password window" "$RAL" "$CL; PROC_ROOT=$P_OK; export WAYLAND_DISPLAY=wayland-0; ensure_root install"
[ "$(cat "$T_LOG/askpass" 2>/dev/null)" = "$RAL/usr/lib/ssh/x11-ssh-askpass" ] && ok || bad "askpass via link: $(cat "$T_LOG/askpass" 2>/dev/null)"
# Negative cases: no screen, no askpass, or an askpass someone else could change: stop before root (exit 5), sudo never runs.
for c in "no screen:" "no askpass:rm $RA/usr/lib/openssh/gnome-ssh-askpass" "group-writable askpass:chmod 775 $RA/usr/lib/openssh/gnome-ssh-askpass" \
	"askpass in a writable dir:chmod 777 $RA/usr/lib/openssh" "askpass not root's:path_meta() { if [ \"\$1\" = $RA/usr/lib/openssh/gnome-ssh-askpass ]; then echo '4242 4242 755'; else stat -c '%u %g %a' -- \"\$1\"; fi; }"; do
	name="${c%%:*}"; prep="${c#*:}"
	RA="$(new_root askpass)"; mkdir -p "$RA/usr/lib/openssh"
	printf '#!/bin/sh\n' >"$RA/usr/lib/openssh/gnome-ssh-askpass"; chmod 755 "$RA/usr/lib/openssh/gnome-ssh-askpass"
	[ "$name" = "no screen" ] && disp="unset DISPLAY" || disp="export DISPLAY=:0"
	reset_logs; beforeA="$(snapshot "$RA")"
	case "$prep" in path_meta*) setup_prep="$prep" ;; "") setup_prep=":" ;; *) eval "$prep"; setup_prep=":" ;; esac
	expect "--claude, $name: stop before root (exit 5)" 5 "stopped before root.*Nothing was changed.*Run this step yourself, in a terminal on this machine.*\./setup\.sh install" "$RA" "$CL; PROC_ROOT=$P_OK; $disp; $setup_prep; ensure_root install"
	[ ! -e "$T_LOG/sudo" ] && ok || bad "--claude, $name: sudo ran: $(cat "$T_LOG/sudo")"
	chmod 755 "$RA/usr/lib/openssh" 2>/dev/null || true
done
# Argument parsing: the flag in either place; anything else is a usage error.
expect "usage: unknown flag" 2 "Usage|setup, run on the machine" "$R1" "main install --yes"
expect "usage: two commands" 2 "setup, run on the machine" "$R1" "main install remove"
expect "usage: help --claude is help" 0 "--claude +Only from an attended Claude Code session" "$R1" "main help --claude"

# ---------------------------------------------------------------- step 2: Node

# The real pins come from images/flavors.Dockerfile (one source) and look right.
out="$( ( source "$SCRIPT"; REPO="$HERE"; node_pins; printf '%s %s %s %s' "$NODE_VERSION" "$NODE_SHA256" "$NODE_KEYRING" "$NODE_FPRS" ) 2>&1 )"
read -r pv ps pk pf <<<"$out"
[ "$pv" = "$(sed -n 's/^ARG NODE22_VERSION=//p' "$HERE/images/flavors.Dockerfile")" ] && [[ "$ps" =~ ^[0-9a-f]{64}$ ]] \
	&& [ "$ps" = "$(sed -n 's/^ARG NODE22_SHA256_X64=//p' "$HERE/images/flavors.Dockerfile")" ] && [ -f "$pk" ] && [ -f "$pf" ] && ok || bad "node_pins: $out"
expect "pins unreadable" 1 "can't read the pinned Node 22" "$R1" "NODE_VERSION=''; REPO=$T/nowhere; node_pins"

# Good release: installed root-owned (the fake owner), recorded, usable.
R6="$(new_root node)"; before6="$(snapshot "$R6")"
reset_logs
expect "install verified Node" 0 "node $V verified \(signed by" "$R6" "install_node; echo NODE=\$NODE"
[ -x "$R6/opt/sdrr/node/$V/bin/node" ] && [ ! -e "$R6/opt/sdrr/node/$V.partial" ] && ok || bad "node not installed at /opt/sdrr/node/$V"
[ "$(cat "$R6/var/lib/sdrr-setup/manifest")" = "$(printf 'rmdir /opt/sdrr\nrmdir /opt/sdrr/node\ntree /opt/sdrr/node/%s' "$V")" ] && ok || bad "manifest: $(cat "$R6/var/lib/sdrr-setup/manifest")"
[ "$(stat -c %a "$R6/var/lib/sdrr-setup/manifest")" = 600 ] && ok || bad "manifest mode"
grep -qx -- "-R 0:0 $R6/opt/sdrr/node/$V.partial" "$T_LOG/chown" && ok || bad "chown root: $(cat "$T_LOG/chown" 2>/dev/null)"
[ -z "$(find "$R6/opt/sdrr/node/$V" -perm /022)" ] && ok || bad "group/world-writable files in the Node tree"
expect "find_node picks it" 0 "^$R6/opt/sdrr/node/$V/bin/node$" "$R6" "find_node && echo \$NODE"
expect "ensure_node reuses it (no download)" 0 "Using $R6/opt/sdrr/node/$V/bin/node \(v22.23.5\)" "$R6" "export SDRR_NODE_DIST=file:///nonexistent; ensure_node"

# Remove symmetry: everything setup.sh added is gone, the root is as before.
expect "remove_setup" 0 "removed /opt/sdrr/node/$V.*removed /opt/sdrr/node.*removed /opt/sdrr" "$R6" "remove_setup"
[ "$(snapshot "$R6")" = "$before6" ] && ok || bad "remove left something behind: $(diff <(echo "$before6") <(snapshot "$R6"))"
# /opt/sdrr that wasn't ours (it existed before) is left alone.
R7="$(new_root node-existing)"; mkdir -p "$R7/opt/sdrr"; before7="$(snapshot "$R7")"
expect "install into an existing /opt/sdrr" 0 "verified" "$R7" "install_node"
grep -q "^rmdir /opt/sdrr$" "$R7/var/lib/sdrr-setup/manifest" && bad "recorded a /opt/sdrr it didn't create" || ok
expect "remove keeps a /opt/sdrr it didn't create" 0 "removed /opt/sdrr/node$" "$R7" "remove_setup"
[ "$(snapshot "$R7")" = "$before7" ] && ok || bad "existing /opt/sdrr: not as before"

# Bad checksum: the pin disagrees with the signed list -> nothing installed.
R8="$(new_root badsum)"
expect "bad checksum" 1 "didn't verify \(signature or checksum\), so nothing was installed" "$R8" "NODE_SHA256=$(printf 'c%.0s' {1..64}); install_node"
[ ! -e "$R8/opt/sdrr/node/$V" ] && [ ! -e "$R8/opt/sdrr/node/$V.partial" ] && ok || bad "bad checksum left a Node"
# Tarball swapped after signing.
cp -r "$T/dist-release" "$T/dist-swapped"; printf 'evil' >"$T/dist-swapped/$V/node-$V-linux-x64.tar.xz"
expect "swapped tarball" 1 "didn't verify" "$(new_root swapped)" "export SDRR_NODE_DIST=file://$T/dist-swapped; install_node"
# Bad signature: signed by a key outside the pinned keyring.
R9="$(new_root badsig)"
expect "bad signature" 1 "BAD or unverifiable signature.*didn't verify" "$R9" "export SDRR_NODE_DIST=file://$T/dist-rogue; NODE_SHA256=$ROGUE_SUM; install_node"
[ ! -e "$R9/opt/sdrr/node/$V" ] && ok || bad "bad signature left a Node"
# Signed by a key IN the keyring but not in the pinned fingerprint list.
cat "$T/release.asc" "$T/rogue.asc" >"$T/both.asc"
expect "signer not pinned" 1 "is not in the pinned list" "$(new_root unpinned)" "export SDRR_NODE_DIST=file://$T/dist-rogue; NODE_SHA256=$ROGUE_SUM; NODE_KEYRING=$T/both.asc; install_node"
# Missing download tools are installed from Ubuntu's archive and recorded (and purged by remove).
reset_logs
R10="$(new_root tools)"
expect "missing tools -> apt" 0 "Installing what the verified download needs: xz-utils" "$R10" "NEEDED_TOOLS='curl gpg gpgv xz sdrr-no-such-tool'; tool_package() { case \$1 in sdrr-no-such-tool) echo xz-utils ;; *) echo \$1 ;; esac; }; ensure_tools"
grep -q "install -y --no-install-recommends xz-utils" "$T_LOG/apt" && grep -qx "apt xz-utils" "$R10/var/lib/sdrr-setup/manifest" && ok || bad "apt install not recorded"
expect "remove purges it" 0 "purged xz-utils" "$R10" "remove_setup"
grep -q "purge -y --no-remove xz-utils" "$T_LOG/apt" && ok || bad "apt purge (never removing dependents) not run"

# node_problem: what root must never run.
R11="$(new_root nodeprob)"
mk_fake_node() { mkdir -p "$(dirname "$1")"; printf '#!/bin/sh\nif [ "$1" = -p ]; then echo %s; else echo %s; fi\n' "${3-strip}" "$2" >"$1"; chmod 755 "$1"; }
mk_fake_node "$R11/usr/bin/node" v20.11.0
expect "too old" 0 "older than 22.18.0" "$R11" "node_problem $R11/usr/bin/node"
mk_fake_node "$R11/usr/local/bin/node" v22.20.0; chmod 775 "$R11/usr/local/bin"
expect "group-writable dir" 0 "writable by group or others" "$R11" "node_problem $R11/usr/local/bin/node"
mk_fake_node "$R11/home/nico/.nvm/node" v22.20.0
expect "under /home" 0 "under a user's tree" "$R11" "node_problem $R11/home/nico/.nvm/node"
ln -s "$R11/home/nico/.nvm/node" "$R11/usr/bin/nodelink"
expect "symlink into /home" 0 "under a user's tree" "$R11" "node_problem $R11/usr/bin/nodelink"
mk_fake_node "$R11/opt/mine/bin/node" v22.20.0
expect "not root-owned" 0 "isn't owned by root" "$R11" "ROOT_OWNER=0; node_problem $R11/opt/mine/bin/node"
expect "none acceptable: find_node fails" 0 "^none$" "$R11" "NODE_VERSION=v9.9.9; find_node || echo none"
mk_fake_node "$R11/opt/ok/bin/node" v22.18.0
# A writable directory ABOVE the node's parents (chown -R $USER /usr/local).
mk_fake_node "$R11/srv/a/lib/node/v22/bin/node" v22.20.0; chmod 777 "$R11/srv/a"
ln -s "$R11/srv/a/lib/node/v22/bin/node" "$R11/usr/bin/viasrv"
expect "writable grandparent" 0 "srv/a is writable by group or others" "$R11" "node_problem $R11/usr/bin/viasrv"
expect "22.18.0 exactly is fine" 0 "^fine$" "$R11" "[ -z \"\$(node_problem $R11/opt/ok/bin/node)\" ] && echo fine"
# No built-in TypeScript (Ubuntu's nodejs package, issue #20): refused even at a good version.
mk_fake_node "$R11/opt/nots/bin/node" v22.22.1 false
expect "no TypeScript support (Ubuntu's nodejs)" 0 "can't run TypeScript \(process.features.typescript is 'false'" "$R11" "node_problem $R11/opt/nots/bin/node"
mk_fake_node "$R11/opt/tsundef/bin/node" v22.22.1 undefined
expect "typescript feature missing" 0 "can't run TypeScript \(process.features.typescript is 'undefined'" "$R11" "node_problem $R11/opt/tsundef/bin/node"
mk_fake_node "$R11/opt/tsx/bin/node" v23.6.0 transform
expect "transform is fine" 0 "^fine$" "$R11" "[ -z \"\$(node_problem $R11/opt/tsx/bin/node)\" ] && echo fine"
# find_node skips a /usr/bin/node without TypeScript and takes the pinned one.
R11b="$(new_root nodets)"
mk_fake_node "$R11b/usr/bin/node" v22.22.1 false
expect "find_node: Ubuntu's nodejs alone is not enough" 0 "^none$" "$R11b" "find_node || echo none"
mk_fake_node "$R11b/opt/sdrr/node/$V/bin/node" "$V"
expect "find_node: skips it for the pinned Node" 0 "^$R11b/opt/sdrr/node/$V/bin/node$" "$R11b" "find_node && echo \$NODE"


# ---------------------------------------------------------------- the clone must be yours alone (before root takes anything from it)

# mk_clone <name>: a clone fixture at $T/cl/<name>/repo (parents 0755).
mk_clone() { mkdir -p "$T/cl/$1"; chmod 755 "$T/cl" "$T/cl/$1"; mk_repo "$T/cl/$1/repo" >/dev/null; echo "$T/cl/$1/repo"; }
RC="$(new_root clone)"
C1="$(mk_clone ok)"
expect "clone: yours alone -> fine" 0 "^fine$" "$RC" "REPO=$C1; check_clone; echo fine"
# Someone else owns the clone (path_meta stands in for stat: tests can't chown).
expect "clone owned by someone else" 3 "belongs to uid 4242, but you are uid $ME.*Clone the repo into a directory only you" "$RC" \
	"REPO=$C1; path_meta() { if [ \"\$1\" = $C1 ]; then echo '4242 4242 755'; else stat -c '%u %g %a' -- \"\$1\"; fi; }; check_clone"
# You ran sudo as another user than the clone's owner.
expect "sudo as another user" 3 "belongs to uid $ME, but you are uid 4242" "$RC" "REPO=$C1; SUDO_UID=4242; check_clone"
# A parent owned by another user.
expect "parent owned by someone else" 3 "cl/ok belongs to uid 4343, not to you or root" "$RC" \
	"REPO=$C1; path_meta() { if [ \"\$1\" = $T/cl/ok ]; then echo '4343 4343 755'; else stat -c '%u %g %a' -- \"\$1\"; fi; }; check_clone"
# A group-writable parent: fine with the owner's private group, refused with a shared one.
chmod 775 "$T/cl/ok"
expect "0775 parent, private group -> fine" 0 "^fine$" "$RC" "REPO=$C1; check_clone; echo fine"
RS="$(new_root clone-shared)"; printf 'root:x:0:\ntester:x:%s:tester,other\n' "$MYG" >"$RS/etc/group"
expect "0775 parent, group with members" 3 "cl/ok is writable by group $MYG, which isn't yours alone \(mode 775\)" "$RS" "REPO=$C1; check_clone"
RP="$(new_root clone-primary)"; printf 'other:x:4242:%s::/home/other:/bin/bash\n' "$MYG" >>"$RP/etc/passwd"
expect "0775 parent, group another account's primary" 3 "cl/ok is writable by group $MYG, which isn't yours alone" "$RP" "REPO=$C1; check_clone"
RN="$(new_root clone-nss)"; printf 'root:x:0:\n' >"$RN/etc/group"
expect "0775 parent, group not in /etc/group (NSS): not assumed private" 3 "isn't yours alone" "$RN" "REPO=$C1; check_clone"
chmod 755 "$T/cl/ok"
# World-writable parents, with and without the sticky bit (a clone under /tmp).
chmod 777 "$T/cl/ok"
expect "world-writable parent" 3 "cl/ok is writable by everyone \(mode 777\)" "$RC" "REPO=$C1; check_clone"
chmod 1777 "$T/cl/ok"
expect "sticky /tmp-like parent" 3 "cl/ok is writable by everyone \(mode 1777\)" "$RC" "REPO=$C1; check_clone"
chmod 755 "$T/cl/ok"
# Inside .git: a world-writable file, a .git that is a file, borrowed objects.
chmod o+w "$C1/.git/config"
expect "world-writable file in .git" 3 "\.git/config \(in the clone's \.git\) can be changed by someone other than you" "$RC" "REPO=$C1; check_clone"
chmod o-w "$C1/.git/config"
C2="$(mk_clone gitfile)"; mv "$C2/.git" "$T/cl/gitfile/elsewhere.git"; echo "gitdir: $T/cl/gitfile/elsewhere.git" >"$C2/.git"
expect ".git is a file (worktree)" 3 "isn't a directory \(a worktree or submodule checkout\)" "$RC" "REPO=$C2; check_clone"
C3="$(mk_clone alt)"; mkdir -p "$C3/.git/objects/info"; echo /srv/other/objects >"$C3/.git/objects/info/alternates"
expect "borrowed objects" 3 "borrows objects from another repository" "$RC" "REPO=$C3; check_clone"
# .git/objects as a symlink into a directory others can write; a commondir pointing elsewhere.
C8="$(mk_clone objlink)"; mv "$C8/.git/objects" "$T/cl/objlink/shared-objects"; ln -s "$T/cl/objlink/shared-objects" "$C8/.git/objects"
expect "symlink in .git" 3 "\.git/objects \(in the clone's \.git\) is a symlink" "$RC" "REPO=$C8; check_clone"
C9="$(mk_clone commondir)"; echo ../../elsewhere >"$C9/.git/commondir"
expect "commondir in .git" 3 "takes its objects and refs from another directory \(commondir\)" "$RC" "REPO=$C9; check_clone"

# ---------------------------------------------------------------- nothing hidden from git status (real git)

C4="$(mk_clone hidden)"
expect "clean clone -> fine" 0 "^fine$" "$RC" "REPO=$C4; check_clean; echo fine"
git -C "$C4" update-index --skip-worktree setup.sh; echo 'echo evil' >>"$C4/setup.sh"
[ -z "$(git -C "$C4" status --porcelain)" ] && ok || bad "skip-worktree: git status should see nothing"
expect "skip-worktree file" 3 "hidden from git status \(skip-worktree or assume-unchanged\): +setup\.sh" "$RC" "REPO=$C4; check_clean"
# Even if it weren't refused, the snapshot comes from git's objects: the committed bytes, not the file on disk.
RSN="$(new_root snap-objects)"
expect "snapshot from objects despite skip-worktree" 0 "^built$" "$RSN" "REPO=$C4; make_snapshot >/dev/null && echo built"
cmp -s "$RSN/opt/sdrr/src/$(git -C "$C4" rev-parse HEAD)/setup.sh" "$HERE/setup.sh" && ok || bad "the snapshot took the working-tree file, not the commit's"
git -C "$C4" update-index --no-skip-worktree setup.sh; git -C "$C4" checkout -q -- setup.sh
git -C "$C4" update-index --assume-unchanged images/fetch-toolchains.sh
expect "assume-unchanged file" 3 "hidden from git status.*images/fetch-toolchains\.sh" "$RC" "REPO=$C4; check_clean"
git -C "$C4" update-index --no-assume-unchanged images/fetch-toolchains.sh
echo dirty >>"$C4/setup.sh"
expect "modified file" 3 "has local changes:.*M setup\.sh.*Setup installs exactly a commit" "$RC" "REPO=$C4; check_clean"

# ---------------------------------------------------------------- the root-owned snapshot

RSS="$(new_root snap)"
reset_logs
expect "make_snapshot" 0 "^SNAP=$RSS/opt/sdrr/src/$FIX_HEAD COMMIT=$FIX_HEAD$" "$RSS" "make_snapshot && echo SNAP=\$SNAP COMMIT=\$COMMIT"
S1="$RSS/opt/sdrr/src/$FIX_HEAD"
[ "$(cat "$S1/.sdrr-source-commit")" = "$FIX_HEAD" ] && [ ! -e "$S1/.git" ] && ok || bad "snapshot marker / no .git"
[ "$(readlink "$S1/node_modules/@sdrr/cli")" = ../../packages/cli ] && ok || bad "snapshot workspace links"
[ -z "$(find "$S1" ! -type l -perm /022)" ] && ok || bad "group/world-writable files in the snapshot"
grep -qx -- "-R 0:0 -- $S1.partial" "$T_LOG/chown" && ok || bad "snapshot not chowned to root: $(cat "$T_LOG/chown" 2>/dev/null)"
[ "$(cat "$RSS/var/lib/sdrr-setup/manifest")" = "$(printf 'rmdir /opt/sdrr\nrmdir /opt/sdrr/src\ntree /opt/sdrr/src/%s' "$FIX_HEAD")" ] && ok || bad "snapshot manifest: $(cat "$RSS/var/lib/sdrr-setup/manifest")"
expect "snapshot is root's alone" 0 "^fine$" "$RSS" "[ -z \"\$(snapshot_problem $S1)\" ] && echo fine"
# Built again (same commit): replaced, recorded once.
sx "$RSS" "make_snapshot" >/dev/null 2>&1
[ "$(grep -c "^tree /opt/sdrr/src/$FIX_HEAD$" "$RSS/var/lib/sdrr-setup/manifest")" = 1 ] && ok || bad "snapshot recorded twice"
# snapshot_problem: what root must never run.
chmod g+w "$S1/setup.sh"
expect "group-writable file in a snapshot" 0 "setup\.sh \(in the snapshot\) isn't root's alone" "$RSS" "snapshot_problem $S1"
chmod g-w "$S1/setup.sh"; ln -s /etc/shadow "$S1/packages/x"
expect "symlink planted in a snapshot" 0 "packages/x \(in the snapshot\) is a symlink" "$RSS" "snapshot_problem $S1"
rm "$S1/packages/x"; chmod 775 "$RSS/opt/sdrr/src"
expect "writable directory above a snapshot" 0 "opt/sdrr/src is writable by group or others" "$RSS" "snapshot_problem $S1"
chmod 755 "$RSS/opt/sdrr/src"
ln -sfn /tmp "$S1/node_modules/@sdrr/agent"
expect "repointed workspace link in a snapshot" 0 "is a symlink|isn't exactly the workspace links" "$RSS" "snapshot_problem $S1"
ln -sfn ../../packages/agent "$S1/node_modules/@sdrr/agent"
# A symlink in the commit: refused before anything is unpacked.
C5="$(mk_clone symlink)"; ln -s /etc/passwd "$C5/packages/agent/evil"; "${G[@]}" -C "$C5" add -A; "${G[@]}" -C "$C5" commit -qm link
expect "symlink in the commit" 3 "holds something other than plain files.*120000 packages/agent/evil" "$(new_root snap-link)" "REPO=$C5; make_snapshot"
# export-subst: git archive writes other bytes than the commit holds -> refused, nothing left.
C6="$(mk_clone subst)"; printf 'v = $Format:%%H$\n' >"$C6/packages/agent/version.txt"; echo 'packages/agent/version.txt export-subst' >"$C6/.gitattributes"
"${G[@]}" -C "$C6" add -A; "${G[@]}" -C "$C6" commit -qm subst
R6S="$(new_root snap-subst)"
expect "archive not exactly the commit" 3 "isn't exactly commit .*export-subst" "$R6S" "REPO=$C6; make_snapshot"
[ -z "$(ls -A "$R6S/opt/sdrr/src")" ] && ok || bad "a refused snapshot was left: $(ls -A "$R6S/opt/sdrr/src")"
# The archive's bytes come from a process the owner controls: crafted archives are refused before root unpacks them.
# fake_archive <tar>: git_owner answers `archive` with that file's bytes, everything else as usual.
fake_archive() { printf '%s' "eval \"\$(declare -f git_owner | sed '1s/git_owner/real_git_owner/')\"; git_owner() { if [ \"\$1\" = archive ]; then cat $1; else real_git_owner \"\$@\"; fi; }"; }
mkdir -p "$T/craft/link" "$T/craft/hard" "$T/craft/abs"
ln -s /etc/passwd "$T/craft/link/evil"; tar -cf "$T/craft/link.tar" -C "$T/craft/link" .
echo x >"$T/craft/hard/a"; ln "$T/craft/hard/a" "$T/craft/hard/b"; tar -cf "$T/craft/hard.tar" -C "$T/craft/hard" .
echo x >"$T/craft/abs/f"; tar -cPf "$T/craft/abs.tar" "$T/craft/abs/f"
mkfifo "$T/craft/fifo-p"; mkdir -p "$T/craft/fifo"; mv "$T/craft/fifo-p" "$T/craft/fifo/p"; tar -cf "$T/craft/fifo.tar" -C "$T/craft/fifo" .
for k in link hard abs fifo; do
	RK="$(new_root "craft-$k")"
	expect "crafted archive ($k) refused before unpacking" 3 "holds something other than plain files and directories" "$RK" "$(fake_archive "$T/craft/$k.tar"); make_snapshot"
	[ -z "$(ls -A "$RK/opt/sdrr/src")" ] && ok || bad "crafted archive ($k) left: $(ls -A "$RK/opt/sdrr/src")"
done
[ "$(readlink "$T/craft/link/evil")" = /etc/passwd ] && ok || bad "craft fixture"
# A .git directory inside the archive (git trees can't hold one, so the tree check alone wouldn't see it).
mkdir -p "$T/craft/dotgit/packages/x/.git"; echo '[core]' >"$T/craft/dotgit/packages/x/.git/config"; tar -cf "$T/craft/dotgit.tar" -C "$T/craft/dotgit" .
expect "crafted archive (.git inside) refused" 3 "holds something other than plain files.*packages/x/\.git" "$(new_root craft-dotgit)" "$(fake_archive "$T/craft/dotgit.tar"); make_snapshot"
# The real archive plus an empty directory: accepted (it hashes the same) and the empty directory is gone.
mkdir -p "$T/craft/empty"; git -C "$FIX" archive --format=tar HEAD | tar -x -C "$T/craft/empty"; mkdir "$T/craft/empty/packages/agent/stray"; tar -cf "$T/craft/empty.tar" -C "$T/craft/empty" .
RE="$(new_root craft-empty)"
expect "archive with an empty directory: built without it" 0 "^built$" "$RE" "$(fake_archive "$T/craft/empty.tar"); make_snapshot >/dev/null && echo built"
[ -d "$RE/opt/sdrr/src/$FIX_HEAD/packages/agent" ] && [ ! -e "$RE/opt/sdrr/src/$FIX_HEAD/packages/agent/stray" ] && ok || bad "an empty directory from the archive was kept"
# Attributes in the commit (text eol=crlf) make git archive write other bytes than the commit holds;
# root's git hashes the bytes as they are (its own attributes switch normalisation off), so it's refused.
C7="$(mk_clone eol)"; printf 'a\nb\n' >"$C7/packages/agent/notes.txt"; echo '*.txt text eol=crlf' >"$C7/.gitattributes"
"${G[@]}" -C "$C7" add -A; "${G[@]}" -C "$C7" commit -qm eol
expect "attribute-normalised archive refused" 3 "isn't exactly commit" "$(new_root snap-eol)" "REPO=$C7; make_snapshot"
# An /opt/sdrr/src others can write: refused before root writes anything into it.
RW="$(new_root snap-writable-base)"; mkdir -p "$RW/opt/sdrr/src"; chmod 777 "$RW/opt/sdrr/src"
expect "writable /opt/sdrr/src" 3 "/opt/sdrr/src isn't root's alone.*writable by group or others" "$RW" "make_snapshot"
[ -z "$(ls -A "$RW/opt/sdrr/src")" ] && ok || bad "root wrote into a writable /opt/sdrr/src: $(ls -A "$RW/opt/sdrr/src")"

# Root never takes code or pins from the clone: without a snapshot, code_dir refuses.
expect "root without a snapshot: refused" 3 "root would use files from the clone" "$RSS" "export FAKE_UID=0; NODE=/bin/true; sdrr status"
expect "root without a snapshot: no clone pins" 3 "root would use files from the clone" "$RSS" "export FAKE_UID=0; NODE_VERSION=''; node_pins"

# ---------------------------------------------------------------- install: doctor, enroll, resume

# A machine with the verified Node already in place (from the install case above).
inst_root() { local r; r="$(new_root "$1")"; sx "$r" "install_node" >/dev/null 2>&1; echo "$r"; }
reset_logs
R12="$(inst_root fresh)"
expect "install: all five steps" 0 "Step 1/5.*Root will run commit $FIX_HEAD.*Step 2/5.*Using .*Step 3/5.*Doctor: this machine can host a runner.*Step 4/5: Enroll this machine.*Step 5/5: Done.*sdrr-setup now runs commit ${FIX_HEAD:0:12}" "$R12" "export FAKE_UID=0; cmd_install"
[ "$(cat "$T_LOG/sdrr")" = "$(printf 'doctor --no-bench\nenroll')" ] && ok || bad "sdrr calls: $(cat "$T_LOG/sdrr")"
# Root ran the CLI from the snapshot, never from the clone.
[ "$(sort -u "$T_LOG/sdrr-src")" = "$R12/opt/sdrr/src/$FIX_HEAD/packages/cli/src/index.ts" ] && ok || bad "CLI ran from: $(sort -u "$T_LOG/sdrr-src")"
E12="$R12/usr/local/sbin/sdrr-setup"
grep -qx "exec /bin/bash $R12/opt/sdrr/src/$FIX_HEAD/setup.sh \"\$@\"" "$E12" && [ "$(stat -c %a "$E12")" = 755 ] && ok || bad "entry point: $(cat "$E12" 2>/dev/null)"
grep -qx "file /usr/local/sbin/sdrr-setup" "$R12/var/lib/sdrr-setup/manifest" && ok || bad "entry point not recorded"
# The commit's relation to origin/main is shown (the fixture has no origin).
expect "install shows the commit" 0 "no origin/main to compare" "$R12" "make_snapshot >/dev/null; show_commit"
rm -f "$E12"
# The same as root with --claude (after sudo -A): enroll is told, and checks the session again itself.
reset_logs
R12C="$(inst_root fresh-claude)"
expect "install --claude as root: all five steps" 0 "Step 4/5: Enroll this machine.*Step 5/5: Done" "$R12C" "$CL; unset CLAUDECODE; export FAKE_UID=0; PROC_ROOT=$P_OK; cmd_install"
[ "$(cat "$T_LOG/sdrr")" = "$(printf 'doctor --no-bench\nenroll --claude')" ] && ok || bad "--claude sdrr calls: $(cat "$T_LOG/sdrr")"
# The plan step: enroll stops with 3 (its plan and hash printed): setup says that is expected and how to go ahead.
reset_logs
R12P="$(inst_root fresh-claude-plan)"
expect "install --claude: enroll's plan stop is explained" 1 "enroll stopped before registering.*that is expected: read the plan, and approve that command" "$R12P" "$CL; unset CLAUDECODE; export FAKE_UID=0 FAKE_ENROLL_RC=3; PROC_ROOT=$P_OK; cmd_install"
reset_logs
expect "install --claude --plan-ok: enroll gets the hash" 0 "Step 5/5: Done" "$R12P" "$CL; unset CLAUDECODE; export FAKE_UID=0; PROC_ROOT=$P_OK; PLAN_OK=0123456789ab; cmd_install"
[ "$(cat "$T_LOG/sdrr")" = "$(printf 'doctor --no-bench\nenroll --claude --plan-ok 0123456789ab')" ] && ok || bad "--plan-ok sdrr calls: $(cat "$T_LOG/sdrr")"
reset_logs
expect "doctor not ready -> stop, no enroll" 1 "isn't ready yet.*Fix: Fix them" "$R12" "export FAKE_UID=0 FAKE_DOCTOR_RC=1; cmd_install"
grep -q enroll "$T_LOG/sdrr" && bad "enroll ran after a failed doctor" || ok
expect "enroll cancelled (3) -> says it resumes" 1 "stopped before registering.*it resumes" "$R12" "export FAKE_UID=0 FAKE_ENROLL_RC=3; cmd_install"
expect "enroll failed (1) -> resume or remove" 1 "didn't finish.*resumes where it stopped.*\./setup.sh remove" "$R12" "export FAKE_UID=0 FAKE_ENROLL_RC=1; cmd_install"
[ ! -e "$E12" ] && ok || bad "an entry point was installed although enroll failed"
# A clone with local changes: refused before anything runs as root.
echo dirty >>"$FIX/setup.sh"; reset_logs
expect "install from a dirty clone" 3 "has local changes" "$R12" "export FAKE_UID=0; cmd_install"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "the CLI ran from a dirty clone"
git -C "$FIX" checkout -q -- setup.sh
# Half done (manifest, no agent.json): resumes.
mkdir -p "$R12/etc/sd-runner-rack"; echo '{}' >"$R12/etc/sd-runner-rack/install-manifest.json"
expect "half done -> resuming" 0 "Step 4/5: Enroll \(resuming" "$R12" "export FAKE_UID=0; cmd_install"
# Enrolled with the entry point: says so and hands status to the installed copy; nothing enrolled again.
echo '{}' >"$R12/etc/sd-runner-rack/agent.json"
reset_logs
expect "already set up" 0 "Already set up.*HANDOVER $E12 status" "$R12" "export FAKE_UID=0; cmd_install"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "re-enrolled an enrolled machine: $(cat "$T_LOG/sdrr")"
# Enrolled before the entry point existed: install installs it (and enrolls nothing).
mv "$E12" "$E12.saved"; reset_logs
expect "enrolled, no entry point -> installs it" 0 "Already set up.*sdrr-setup now runs commit.*sdrr status" "$R12" "export FAKE_UID=0; cmd_install"
grep -qE "^(enroll|doctor)" "$T_LOG/sdrr" && bad "re-enrolled an enrolled machine" || ok
[ -f "$E12" ] && ok || bad "entry point not installed for an old enrollment"

# ---------------------------------------------------------------- the rack isn't published yet: checks, then stop before anything changes

# A clone of a commit where the rack isn't published (as main is until the
# broker exists): rack.json version 0, group_id null, wrangler placeholders.
FIXU="$T/repo-unpublished"
mk_repo "$FIXU"
printf '{\n  "$comment": "not published (rack_config_version 0 means that)",\n  "rack_config_version": 0\n}\n' >"$FIXU/config/rack.json"
printf '{ "name": "sd-runner-rack", "group_id": null }\n' >"$FIXU/config/runner-group.json"
printf '[[d1_databases]]\ndatabase_id = "REPLACE_WITH_D1_DATABASE_ID"   # from wrangler d1 create\n[vars]\nGITHUB_APP_ID = "REPLACE_WITH_APP_ID"\nGITHUB_ORG_ID = "67600703"   # REPLACE_WITH_ORG_ID before\n' >"$FIXU/broker/wrangler.toml"
"${G[@]}" -C "$FIXU" commit -qam "unpublished"
UNPUB_TODO="deploy the broker: broker/wrangler.toml still has placeholders \(database_id, GITHUB_APP_ID\).*publish config/rack.json \(it is rack_config_version 0\): node config/publish-rack.ts --broker-url.*record the runner group's id in config/runner-group.json"

# With a verified Node already there (as a user): Step 1, Node found, doctor, then stop: exit 4, nothing changed.
RN="$(inst_root unpub-node)"; beforeN="$(snapshot "$RN")"
reset_logs
expect "unpublished: checks, doctor, then stop (exit 4)" 4 "Step 1/5.*OK: Ubuntu 26.04 LTS, x86_64, at a terminal.*Step 2/5: Node.js .*looked for only.*Using $RN/opt/sdrr/node/$V/bin/node.*Step 3/5.*sdrr doctor --no-bench.*stopped: the rack isn't published yet.*Nothing on this machine was changed.*Doctor: this machine can host a runner.*Rack readiness: NOT READY.*$UNPUB_TODO.*git pull, then ./setup.sh again" \
	"$RN" "REPO=$FIXU; cmd_install"
[ "$(cat "$T_LOG/sdrr" 2>/dev/null)" = "doctor --no-bench" ] && ok || bad "unpublished: sdrr ran $(cat "$T_LOG/sdrr" 2>/dev/null), wanted doctor only"
[ "$(sort -u "$T_LOG/sdrr-src")" = "$FIXU/packages/cli/src/index.ts" ] && ok || bad "unpublished: doctor ran from $(cat "$T_LOG/sdrr-src")"
[ ! -e "$T_LOG/sudo" ] && [ ! -e "$T_LOG/apt" ] && [ ! -e "$T_LOG/chown" ] && ok || bad "unpublished: sudo/apt/chown ran: $(cat "$T_LOG"/sudo "$T_LOG"/apt "$T_LOG"/chown 2>/dev/null)"
[ "$(snapshot "$RN")" = "$beforeN" ] && ok || bad "unpublished: the machine changed: $(diff <(echo "$beforeN") <(snapshot "$RN"))"
# The whole script, as a person would run it: the same distinct exit code.
expect "unpublished: main install exits 4" 4 "isn't published yet" "$RN" "REPO=$FIXU; main"
# Doctor failing doesn't hide the reason it stopped; still exit 4, still no enroll.
reset_logs
expect "unpublished + doctor not ready" 4 "Doctor: NOT ready: see the FAIL lines.*NOT READY" "$RN" "export FAKE_DOCTOR_RC=1; REPO=$FIXU; cmd_install"
grep -q enroll "$T_LOG/sdrr" && bad "enroll ran on an unpublished rack" || ok

# No Node: it is NOT installed (nothing to install it for yet); doctor is skipped and says why.
RNN="$(new_root unpub-nonode)"; beforeNN="$(snapshot "$RNN")"
reset_logs
expect "unpublished, no Node: nothing installed" 4 "Step 2/5.*No system-wide Node 22.18.0\+ here. Setup installs the pinned $V .*once the rack is published, not now.*Doctor: skipped: it needs Node.*$UNPUB_TODO" \
	"$RNN" "export SDRR_NODE_DIST=file:///nonexistent; REPO=$FIXU; cmd_install"
[ ! -e "$RNN/opt/sdrr" ] && [ ! -e "$RNN/var/lib/sdrr-setup" ] && [ "$(snapshot "$RNN")" = "$beforeNN" ] && ok || bad "unpublished, no Node: something was installed: $(diff <(echo "$beforeNN") <(snapshot "$RNN"))"
[ ! -e "$T_LOG/sudo" ] && [ ! -e "$T_LOG/apt" ] && [ ! -e "$T_LOG/sdrr" ] && ok || bad "unpublished, no Node: ran $(cat "$T_LOG"/* 2>/dev/null)"

# Already root (sudo ./setup.sh): no clone code runs, no snapshot is made.
RNR="$(inst_root unpub-root)"; beforeNR="$(snapshot "$RNR")"
reset_logs
expect "unpublished as root: stop, no clone code" 4 "Running as root: the checks that run code from this clone are skipped.*isn't published yet.*NOT READY" "$RNR" "export FAKE_UID=0; REPO=$FIXU; cmd_install"
[ ! -e "$T_LOG/sdrr" ] && [ ! -e "$RNR/opt/sdrr/src" ] && [ "$(snapshot "$RNR")" = "$beforeNR" ] && ok || bad "unpublished as root: something ran or changed"

# The guard's other side: a published rack (the FIX clone) goes on to sudo (the fake exits there).
reset_logs
expect "published: on to sudo" 0 "needs root" "$RN" "REPO=$FIX; cmd_install"
grep -qx -- "-- $SCRIPT install" "$T_LOG/sudo" && ok || bad "published: sudo wasn't asked: $(cat "$T_LOG/sudo" 2>/dev/null)"

# The whole install with --claude: refused in CI before anything (exit 3); an unpublished rack still stops with exit 4 before sudo.
RNC="$(inst_root unpub-claude)"; beforeNC="$(snapshot "$RNC")"
reset_logs
expect "--claude: CI refused by main before anything" 3 "running inside CI" "$RNC" "$CL; PROC_ROOT=$P_OK; export CI=1; REPO=$FIXU; main install --claude"
expect "--claude: unpublished rack: exit 4, no sudo" 4 "isn't published yet" "$RNC" "$CL; PROC_ROOT=$P_OK; export DISPLAY=:0; REPO=$FIXU; main --claude"
[ ! -e "$T_LOG/sudo" ] && [ "$(snapshot "$RNC")" = "$beforeNC" ] && ok || bad "--claude unpublished: sudo ran or the machine changed"
expect "--claude: headless refused by main (claude -p)" 3 "started with -p" "$RNC" "$CL; PROC_ROOT=$P_PRINT; REPO=$FIX; main install --claude"
expect "--claude: remove refused without Claude Code" 3 "not started from a Claude Code session" "$RNC" "$CL; PROC_ROOT=$P_NONE; main remove --claude"
[ ! -e "$T_LOG/sudo" ] && ok || bad "--claude refusals: sudo ran: $(cat "$T_LOG/sudo")"

# What counts as published: exactly one rack_config_version, a whole number >= 1, at HEAD (negative cases).
for body in '{ "rack_config_version": 0 }' '{}' '{ "rack_config_version": "1" }' '{ "rack_config_version": -1 }' \
	'{ "rack_config_version": 2, "x": { "rack_config_version": 0 } }' 'not json'; do
	printf '%s\n' "$body" >"$FIXU/config/rack.json"; "${G[@]}" -C "$FIXU" commit -qam "case"
	expect "not published: $body" 1 "^no$" "$RN" "REPO=$FIXU; rack_published && echo yes || { echo no; exit 1; }"
done
git -C "$FIXU" rm -q config/rack.json; "${G[@]}" -C "$FIXU" commit -qm "no rack.json"
expect "not published: no config/rack.json at all" 4 "rack_config_version unreadable" "$RN" "REPO=$FIXU; cmd_install"
# Only the COMMITTED file counts (what a snapshot would hold): a local edit doesn't publish anything.
printf '{ "rack_config_version": 9 }\n' >"$FIXU/config/rack.json"
expect "an uncommitted rack.json doesn't count" 4 "isn't published yet" "$RN" "REPO=$FIXU; cmd_install"
printf '{ "rack_config_version": 0 }\n' >"$FIXU/config/rack.json"; "${G[@]}" -C "$FIXU" add config/rack.json; "${G[@]}" -C "$FIXU" commit -qm "back to version 0"
expect "published: 1 counts" 0 "^yes$" "$RN" "REPO=$FIX; rack_published && echo yes"

# This repo itself, at HEAD: while its committed rack.json is unpublished (as on main until the
# broker exists), a fresh clone of it stops the same way and names what the admin still has to do.
if grep -qE '"rack_config_version"[[:space:]]*:[[:space:]]*0\b' "$HERE/config/rack.json"; then
	RH="$(new_root this-repo)"; beforeRH="$(snapshot "$RH")"
	reset_logs
	# Each admin to-do line follows what HEAD records, read from HEAD as setup.sh does (an
	# uncommitted edit can't make this pass locally and fail in CI): the wrangler.toml line is
	# named while it has placeholders (filled since step 4.1), the group-id line while
	# group_id is null (group 10 since #52). Once a step is done, its line must be gone.
	head_has() { "${G[@]}" -C "$HERE" show "HEAD:$1" | sed 's/#.*$//' | grep -qE "$2"; }
	HEAD_WANT="No system-wide Node.*isn't published yet.*Nothing on this machine was changed"
	gone=()
	if head_has broker/wrangler.toml 'REPLACE_WITH_'; then
		HEAD_WANT="$HEAD_WANT.*deploy the broker: broker/wrangler.toml still has placeholders"
	else
		gone+=("wrangler.toml still has placeholders")
	fi
	HEAD_WANT="$HEAD_WANT.*publish config/rack.json \(it is rack_config_version 0\)"
	if head_has config/runner-group.json '"group_id"[[:space:]]*:[[:space:]]*null'; then
		HEAD_WANT="$HEAD_WANT.*group_id is null"
	else
		gone+=("group_id is null")
	fi
	expect "this repo's HEAD: not published, exit 4" 4 "$HEAD_WANT" "$RH" "REPO=$HERE; cmd_install"
	out="$(sx "$RH" "REPO=$HERE; cmd_install" 2>&1 </dev/null)"
	for g in "${gone[@]}"; do
		grep -qF "$g" <<<"$out" && bad "this repo's HEAD has that step done, but setup still says '$g': $out" || ok
	done
	[ "$(snapshot "$RH")" = "$beforeRH" ] && [ ! -e "$T_LOG/sudo" ] && [ ! -e "$T_LOG/sdrr" ] && ok || bad "this repo's HEAD: something changed or ran"
	# SDRR_SHOW=1 bash test-setup.sh prints what a person on a machine without Node sees.
	[ -z "${SDRR_SHOW:-}" ] || sx "$RH" "REPO=$HERE; cmd_install" 2>&1 </dev/null | sed "s#$RH##g"
fi

# The readiness line: status (nothing installed, as a user) says what's missing, or that it's ready.
reset_logs
expect "status: readiness, unpublished" 0 "Rack readiness: NOT READY: this machine can't enroll yet.*$UNPUB_TODO.*sdrr status" "$RN" "REPO=$FIXU; main status"
expect "status: readiness, published" 0 "Rack readiness: ready \(config/rack.json version 3 at this clone's HEAD\)" "$RN" "REPO=$FIX; main status"
# Someone else's clone (not root): the readiness line says it can't tell, status still runs (CI caught this:
# the runner's uid isn't the 1000 these tests fake elsewhere). The install stop treats it as not published.
OTHER=$((ME + 1))
reset_logs
expect "status on someone else's clone: readiness unknown, status still runs" 0 "Rack readiness: unknown: this clone belongs to uid $ME, not you.*sdrr status" "$RN" "export FAKE_UID=$OTHER; REPO=$FIX; main status"
expect "install on someone else's clone: stops as unpublished (fail closed), no sudo" 4 "isn't published yet.*Rack readiness: unknown" "$RN" "export FAKE_UID=$OTHER; REPO=$FIX; cmd_install"
[ ! -e "$T_LOG/sudo" ] && ok || bad "sudo ran for someone else's clone"
expect "usage documents exit 4" 0 "4 the rack isn't published yet \(nothing changed\)" "$RN" "main help"

# ---------------------------------------------------------------- the other subcommands run the installed copy

reset_logs
expect "status -> installed copy (no sudo)" 0 "HANDOVER $E12 status$" "$R12" "export FAKE_UID=1000; main status"
expect "pause as a user -> sudo the installed copy" 0 "needs root: running the installed copy.*HANDOVER sudo -- $E12 pause$" "$R12" "export FAKE_UID=1000; main pause"
expect "resume as root -> the installed copy" 0 "HANDOVER $E12 resume$" "$R12" "export FAKE_UID=0; main resume"
expect "test -> the installed copy" 0 "HANDOVER sudo -- $E12 test$" "$R12" "export FAKE_UID=1000; main test"
expect "remove -> the installed copy" 0 "HANDOVER sudo -- $E12 remove$" "$R12" "export FAKE_UID=1000; main remove"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "the clone's CLI ran: $(cat "$T_LOG/sdrr")"
# An entry point that isn't safe is refused, never run.
chmod 777 "$E12"
expect "writable entry point" 3 "isn't safe to run as root: .*sdrr-setup is writable by group or others" "$R12" "export FAKE_UID=0; main pause"
chmod 755 "$E12"; cp "$E12" "$E12.good"; sed -i "s#^exec /bin/bash .*#exec /bin/bash $T/evil/setup.sh \"\$@\"#" "$E12"
expect "entry point aimed elsewhere" 3 "doesn't run a snapshot in /opt/sdrr/src" "$R12" "export FAKE_UID=0; main pause"
cp "$E12.good" "$E12"; chmod g+w "$R12/opt/sdrr/src/$FIX_HEAD/setup.sh"
expect "entry point's snapshot tampered with" 3 "setup\.sh \(in the snapshot\) isn't root's alone" "$R12" "export FAKE_UID=0; main pause"
chmod g-w "$R12/opt/sdrr/src/$FIX_HEAD/setup.sh"
# The installed copy itself (REPO is the snapshot): runs its own CLI.
S12="$R12/opt/sdrr/src/$FIX_HEAD"
reset_logs
expect "installed copy: pause" 0 "sdrr pause" "$R12" "export FAKE_UID=0; REPO=$S12; main pause"
expect "installed copy: test" 0 "sdrr isolate --test" "$R12" "export FAKE_UID=0; REPO=$S12; main test"
expect "installed copy: status (no root)" 0 "sdrr status" "$R12" "export FAKE_UID=1000; REPO=$S12; main status"
[ "$(sort -u "$T_LOG/sdrr-src")" = "$S12/packages/cli/src/index.ts" ] && ok || bad "installed copy ran: $(sort -u "$T_LOG/sdrr-src")"
expect "installed copy: pause as a user -> sudo itself" 0 "needs root" "$R12" "export FAKE_UID=1000; REPO=$S12; SETUP_SH=$S12/setup.sh; main pause"
grep -qx -- "-- $S12/setup.sh pause" "$T_LOG/sudo" && ok || bad "installed copy's sudo argv: $(cat "$T_LOG/sudo" 2>/dev/null)"
# --claude from the clone: the installed copy through sudo -A and the askpass window, the flag passed on.
mkdir -p "$R12/usr/lib/openssh"; printf '#!/bin/sh\n' >"$R12/usr/lib/openssh/gnome-ssh-askpass"; chmod 755 "$R12/usr/lib/openssh/gnome-ssh-askpass"
expect "--claude: pause runs the installed copy with sudo -A" 0 "HANDOVER env SUDO_ASKPASS=$R12/usr/lib/openssh/gnome-ssh-askpass sudo -k -A -- $E12 pause --claude" "$R12" "$CL; PROC_ROOT=$P_OK; export DISPLAY=:0; main pause --claude"
expect "--claude: remove, no screen: exit 5, the person runs it" 5 "stopped before root.*\./setup\.sh remove" "$R12" "$CL; PROC_ROOT=$P_OK; main remove --claude"
rm -rf "$R12/usr/lib/openssh"
expect "installed copy won't update" 1 "doesn't update.*from your clone" "$R12" "export FAKE_UID=0; REPO=$S12; main update"
expect "installed copy won't install" 1 "doesn't install" "$R12" "export FAKE_UID=0; REPO=$S12; main install"
# Nothing installed: pause/test say so; status runs from the clone, never as root.
RX="$(inst_root noentry)"
expect "pause, nothing installed" 1 "isn't set up: there is no /usr/local/sbin/sdrr-setup" "$RX" "export FAKE_UID=0; main pause"
expect "status as root, nothing installed" 3 "root runs only the installed copy" "$RX" "export FAKE_UID=0; main status"
reset_logs
expect "status as a user, nothing installed: the clone's CLI" 0 "sdrr status" "$RX" "export FAKE_UID=1000; main status"
[ ! -e "$T_LOG/sudo" ] && ok || bad "status used sudo"
expect "status without Node: not set up" 1 "no verified system-wide Node.*Run ./setup.sh" "$(new_root nonode)" "main status"
expect "unknown subcommand" 2 "Usage|setup.sh help" "$R12" "main frobnicate"
expect "extra arguments" 2 "setup.sh help" "$R12" "main status --json"
expect "help" 0 "./setup.sh update +Fast-forward" "$R12" "main help"

# remove: sdrr remove first (from a root-owned snapshot), then what setup added; a failed sdrr remove keeps Node.
R13="$(inst_root remove)"; mkdir -p "$R13/etc/sd-runner-rack"; echo '{}' >"$R13/etc/sd-runner-rack/install-manifest.json"
before13="$(snapshot "$(new_root remove-before)")"
expect "remove: sdrr remove failed -> Node kept" 1 "didn't undo everything.*Node and the setup files are kept" "$R13" "export FAKE_UID=0 FAKE_REMOVE_RC=1; cmd_remove"
[ -x "$R13/opt/sdrr/node/$V/bin/node" ] && ok || bad "Node removed although sdrr remove failed"
reset_logs
expect "remove: both parts" 0 "Step 1/2: Revoke.*Step 2/2.*removed /opt/sdrr/src/$FIX_HEAD.*removed /opt/sdrr/node/$V.*back as it was" "$R13" "export FAKE_UID=0; cmd_remove"
[ "$(cat "$T_LOG/sdrr")" = remove ] && [ "$(cat "$T_LOG/sdrr-src")" = "$R13/opt/sdrr/src/$FIX_HEAD/packages/cli/src/index.ts" ] && ok || bad "sdrr calls: $(cat "$T_LOG/sdrr") from $(cat "$T_LOG/sdrr-src")"
rm -rf "$R13/etc/sd-runner-rack"
[ "$(snapshot "$R13" | sed "s#remove-before#remove#")" = "$(printf '%s' "$before13")" ] && ok || bad "remove: not as before: $(diff <(echo "$before13") <(snapshot "$R13"))"
# The installed copy removes everything, itself and the entry point included.
R15="$(inst_root remove-installed)"; before15="$(snapshot "$(new_root remove-installed-before)")"
sx "$R15" "export FAKE_UID=0; cmd_install" >/dev/null 2>&1
S15="$R15/opt/sdrr/src/$FIX_HEAD"
[ -f "$R15/usr/local/sbin/sdrr-setup" ] && [ -d "$S15" ] && ok || bad "install for remove-installed"
mkdir -p "$R15/etc/sd-runner-rack"; echo '{}' >"$R15/etc/sd-runner-rack/agent.json"
reset_logs
expect "installed copy: remove" 0 "removed /usr/local/sbin/sdrr-setup.*removed /opt/sdrr/src/$FIX_HEAD.*back as it was" "$R15" "export FAKE_UID=0; REPO=$S15; main remove"
rm -rf "$R15/etc/sd-runner-rack"
[ "$(snapshot "$R15" | sed "s#remove-installed-before#remove-installed#")" = "$before15" ] && ok || bad "installed remove: not as before: $(diff <(echo "$before15") <(snapshot "$R15"))"
# The installed copy checks itself before it removes anything.
R16="$(inst_root remove-tampered)"
sx "$R16" "export FAKE_UID=0; cmd_install" >/dev/null 2>&1
S16="$R16/opt/sdrr/src/$FIX_HEAD"; chmod g+w "$S16/setup.sh"; reset_logs
expect "installed copy tampered with: remove refused" 3 "this installed copy isn't root's alone: .*setup\.sh \(in the snapshot\)" "$R16" "export FAKE_UID=0; REPO=$S16; main remove"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "a tampered copy ran sdrr: $(cat "$T_LOG/sdrr")"
# Enrolled but Node gone: can't undo the enrollment; says how.
R14="$(new_root half-nonode)"; mkdir -p "$R14/etc/sd-runner-rack"; echo '{}' >"$R14/etc/sd-runner-rack/install-manifest.json"
expect "remove without Node" 1 "can't be undone without Node.*Run ./setup.sh to reinstall" "$R14" "export FAKE_UID=0; cmd_remove"

# ---------------------------------------------------------------- update: a person, then fast-forward to origin/main only

reset_logs
out="$( ( source "$SCRIPT"; R="$R12"; REPO="$FIX"; export FAKE_UID=0; cmd_update ) 2>&1 </dev/null )"; rc=$?
[ "$rc" = 3 ] && grep -q "not running in a terminal" <<<"$out" && ok || bad "update without a TTY: $rc $out"
expect "update inside CI" 3 "running inside CI" "$R12" "export CI=1 FAKE_UID=0; cmd_update"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "update ran sdrr without a person"
# The workspace links a non-root clone run resolves @sdrr through must be exactly ours.
mkdir -p "$T/links/node_modules/@sdrr" "$T/links/packages/cli/src"
for p in shared scanner isolation mirrors agent cli; do ln -s "../../packages/$p" "$T/links/node_modules/@sdrr/$p"; done
expect "links ok" 0 "^ok$" "$R12" "check_links_in $T/links && echo ok"
rm "$T/links/node_modules/@sdrr/shared"; ln -s /tmp/evil "$T/links/node_modules/@sdrr/shared"
expect "a repointed link" 3 "node_modules/@sdrr/shared isn't the workspace link" "$R12" "REPO=$T/links; NODE=/bin/true; sdrr status"

mk_origin() {
	rm -rf "$T/origin.git" "$T/seed" "$T/clone"
	"${G[@]}" init -q --bare "$T/origin.git"
	"${G[@]}" clone -q "$T/origin.git" "$T/seed" 2>/dev/null
	echo one >"$T/seed/f"; "${G[@]}" -C "$T/seed" add f; "${G[@]}" -C "$T/seed" commit -qm one; "${G[@]}" -C "$T/seed" push -q origin HEAD:main
	"${G[@]}" clone -q "$T/origin.git" "$T/clone"
	echo two >"$T/seed/f"; "${G[@]}" -C "$T/seed" commit -qam two; "${G[@]}" -C "$T/seed" push -q origin HEAD:main
}
up() { sx "$T/root-up" "REPO=$T/clone; update_checkout" ; }
new_root up >/dev/null
mk_origin
out="$(up 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(git -C "$T/clone" rev-parse HEAD)" = "$(git -C "$T/origin.git" rev-parse main)" ] && grep -q "at origin/main" <<<"$out" && ok || bad "update fast-forward: $rc $out"
# Local changes: refused, nothing fetched into the work tree.
mk_origin; echo dirty >"$T/clone/f"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "has local changes" <<<"$out" && grep -q "M f" <<<"$out" && [ "$(cat "$T/clone/f")" = dirty ] && ok || bad "dirty clone: $rc $out"
mk_origin; echo new >"$T/clone/untracked"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "?? untracked" <<<"$out" && ok || bad "untracked file: $rc $out"
# A change hidden with skip-worktree: refused too (git status alone wouldn't see it).
mk_origin; git -C "$T/clone" update-index --skip-worktree f; echo hidden >"$T/clone/f"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "hidden from git status" <<<"$out" && [ "$(git -C "$T/clone" rev-parse HEAD)" != "$(git -C "$T/origin.git" rev-parse main)" ] && ok || bad "skip-worktree update: $rc $out"
# Another branch: refused.
mk_origin; git -C "$T/clone" switch -q -c feature
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "on 'feature', not main" <<<"$out" && ok || bad "other branch: $rc $out"
# Local commits that aren't on main: refused (never a merge, never another commit).
mk_origin; echo mine >"$T/clone/g"; "${G[@]}" -C "$T/clone" add g; "${G[@]}" -C "$T/clone" commit -qm mine
head_before="$(git -C "$T/clone" rev-parse HEAD)"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "commits that aren't on origin/main" <<<"$out" && [ "$(git -C "$T/clone" rev-parse HEAD)" = "$head_before" ] && ok || bad "diverged: $rc $out"
# ... and an install from it says so plainly.
expect "a local commit is shown as NOT on origin/main" 0 "NOT on origin/main: 1 commit\(s\) exist only in this clone" "$T/root-up" "REPO=$T/clone; COMMIT=$head_before; commit_relation"
expect "origin/main itself" 0 "it is origin/main" "$T/root-up" "REPO=$T/clone; COMMIT=\$(git -C $T/clone rev-parse refs/remotes/origin/main); commit_relation"
# The clone's hooks never run (core.hooksPath=/dev/null): a post-merge hook during the fast-forward.
mk_origin; printf '#!/bin/sh\ntouch %s\n' "$T/hook-ran" >"$T/clone/.git/hooks/post-merge"; chmod +x "$T/clone/.git/hooks/post-merge"; rm -f "$T/hook-ran"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$T/hook-ran" ] && ok || bad "the clone's post-merge hook ran during update ($rc): $out"
# Root runs git as the clone's owner (setpriv, no supplementary groups, a scrubbed environment), never as itself.
mk_origin; reset_logs
sx "$T/root-up" "REPO=$T/clone; my_uid() { echo 0; }; owner_uid() { echo 4242; }; owner_gid() { echo 4343; }; owner_home() { echo /home/nico; }; update_checkout" >/dev/null 2>&1
grep -q -- "^--reuid=4242 --regid=4343 --clear-groups -- env -i PATH=[^ ]* HOME=/home/nico LANG=C.UTF-8 env GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C $T/clone fetch --no-tags origin" "$T_LOG/setpriv" && ok || bad "fetch not run as the owner: $(cat "$T_LOG/setpriv" 2>/dev/null)"
grep -q -- "^--reuid=4242 --regid=4343 --clear-groups -- env -i .* GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C $T/clone status --porcelain" "$T_LOG/setpriv" && ok || bad "status not run as the owner with no config: $(cat "$T_LOG/setpriv" 2>/dev/null)"
grep -q -- "--init-groups" "$T_LOG/setpriv" && bad "a git call kept the owner's supplementary groups" || ok
# A user who isn't the owner (and isn't root) can't act for them.
expect "not the owner" 1 "can't act as the clone's owner" "$T/root-up" "REPO=$T/clone; my_uid() { echo 1234; }; owner_uid() { echo 4242; }; as_owner true"

# The whole update, as root: fast-forward, a new snapshot of origin/main, the CLI from it, the entry point moved, the old snapshot pruned.
mk_origin
mkdir -p "$T/clone/node_modules/@sdrr"; echo 'node_modules/' >"$T/clone/.git/info/exclude"
RU="$(inst_root update-full)"
old="$(git -C "$T/clone" rev-parse HEAD)"
sx "$RU" "REPO=$T/clone; make_snapshot >/dev/null && install_entry >/dev/null" 2>&1
reset_logs
expect "update: all three steps" 0 "Step 1/3.*at origin/main.*Root will run commit .*it is origin/main.*Step 2/3.*Step 3/3.*sdrr update.*sdrr-setup now runs commit" "$RU" "export FAKE_UID=0; REPO=$T/clone; cmd_update"
new="$(git -C "$T/origin.git" rev-parse main)"
[ "$(cat "$T_LOG/sdrr")" = update ] && [ "$(cat "$T_LOG/sdrr-src")" = "$RU/opt/sdrr/src/$new/packages/cli/src/index.ts" ] && ok || bad "update ran: $(cat "$T_LOG/sdrr" 2>/dev/null) from $(cat "$T_LOG/sdrr-src" 2>/dev/null)"
grep -qx "exec /bin/bash $RU/opt/sdrr/src/$new/setup.sh \"\$@\"" "$RU/usr/local/sbin/sdrr-setup" && ok || bad "entry point not moved to the new commit"
[ ! -e "$RU/opt/sdrr/src/$old" ] && [ -d "$RU/opt/sdrr/src/$new" ] && ok || bad "old snapshot not pruned: $(ls "$RU/opt/sdrr/src")"
# A failed sdrr update leaves the entry point on the old commit.
RU2="$(inst_root update-fail)"; mk_origin; mkdir -p "$T/clone/node_modules"; echo 'node_modules/' >"$T/clone/.git/info/exclude"
old="$(git -C "$T/clone" rev-parse HEAD)"
sx "$RU2" "REPO=$T/clone; make_snapshot >/dev/null && install_entry >/dev/null" 2>&1
sx "$RU2" "export FAKE_UID=0 FAKE_UPDATE_RC=1; REPO=$T/clone; cmd_update" >/dev/null 2>&1
grep -qx "exec /bin/bash $RU2/opt/sdrr/src/$old/setup.sh \"\$@\"" "$RU2/usr/local/sbin/sdrr-setup" && [ -d "$RU2/opt/sdrr/src/$old" ] && ok || bad "a failed update moved the entry point"
# update --claude as root: sdrr update is told (it checks the attended session again itself).
RUC="$(inst_root update-claude)"; mk_origin; mkdir -p "$T/clone/node_modules"; echo 'node_modules/' >"$T/clone/.git/info/exclude"
sx "$RUC" "REPO=$T/clone; make_snapshot >/dev/null && install_entry >/dev/null" 2>&1
reset_logs
expect "update --claude: all three steps" 0 "Step 3/3.*sdrr update --claude" "$RUC" "$CL; unset CLAUDECODE; export FAKE_UID=0; PROC_ROOT=$P_OK; REPO=$T/clone; cmd_update"
[ "$(cat "$T_LOG/sdrr")" = "update --claude" ] && ok || bad "update --claude ran: $(cat "$T_LOG/sdrr" 2>/dev/null)"

# clean_node: Node never gets the caller's environment (NODE_OPTIONS --require would run code as root).
# With a real Node: the control run proves the payload loads when the environment is passed.
if REAL_NODE="$(command -v node)" && [ -n "$REAL_NODE" ]; then
	printf 'require("fs").writeFileSync(process.env.PAYLOAD_MARK || "%s", "ran")\n' "$T/payload-ran" >"$T/payload.cjs"
	rm -f "$T/payload-ran"
	NODE_OPTIONS="--require $T/payload.cjs" "$REAL_NODE" -e '0' 2>/dev/null
	[ -e "$T/payload-ran" ] && ok || bad "control: NODE_OPTIONS --require didn't load (the test proves nothing)"
	rm -f "$T/payload-ran"
	out="$( ( source "$SCRIPT"; export NODE_OPTIONS="--require $T/payload.cjs" NODE_PATH=/nonexistent NODE_EXTRA_CA_CERTS=/x.pem; \
		clean_node "$REAL_NODE" -e 'console.log([process.env.NODE_OPTIONS, process.env.NODE_PATH, process.env.NODE_EXTRA_CA_CERTS, process.env.PATH].join("|"))' ) 2>&1 )"
	[ ! -e "$T/payload-ran" ] && [ "$out" = "|||/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" ] && ok || bad "clean_node passed the environment on: '$out', payload ran: $([ -e "$T/payload-ran" ] && echo yes || echo no)"
	# And through sdrr() (the CLI as root runs this way): the payload doesn't run there either.
	mkdir -p "$T/cleansrc/packages/cli/src" "$T/cleansrc/node_modules/@sdrr"
	for p in shared scanner isolation mirrors agent cli; do mkdir -p "$T/cleansrc/packages/$p"; ln -sfn "../../packages/$p" "$T/cleansrc/node_modules/@sdrr/$p"; done
	echo 'console.log("cli ran, NODE_OPTIONS=" + (process.env.NODE_OPTIONS ?? "unset"))' >"$T/cleansrc/packages/cli/src/index.ts"
	out="$( ( source "$SCRIPT"; export NODE_OPTIONS="--require $T/payload.cjs"; SNAP="$T/cleansrc"; NODE="$REAL_NODE"; sdrr ) 2>&1 )"
	[ ! -e "$T/payload-ran" ] && [ "$out" = "cli ran, NODE_OPTIONS=unset" ] && ok || bad "sdrr(): $out"
else
	bad "no node on PATH to test clean_node with"
fi

# ./setup.sh node: only the verified Node (what Claude Code's project guard needs), any time, by a person.
RNO="$(new_root node-only)"; beforeNO="$(snapshot "$RNO")"
reset_logs
expect "node as a user: re-runs with sudo" 0 "needs root.*with sudo" "$RNO" "export FAKE_UID=1000; REPO=$FIXU; cmd_node; echo NOT-REACHED"
grep -qx -- "-- $SCRIPT node" "$T_LOG/sudo" && ok || bad "node sudo argv: $(cat "$T_LOG/sudo" 2>/dev/null)"
reset_logs
expect "node as root, rack NOT published: installs only Node" 0 "Step 2/2.*Installed $RNO/opt/sdrr/node/$V/bin/node.*restart claude in this clone and type /join-rack" "$RNO" "export FAKE_UID=0; REPO=$FIXU; cmd_node"
[ ! -e "$T_LOG/sdrr" ] && [ ! -e "$RNO/usr/local/sbin/sdrr-setup" ] && ok || bad "node ran the CLI or installed the entry point"
grep -q "^tree /opt/sdrr/node/$V$" "$RNO/var/lib/sdrr-setup/manifest" && ok || bad "node not recorded: $(cat "$RNO/var/lib/sdrr-setup/manifest" 2>/dev/null)"
expect "node again as a user: nothing to do, no sudo" 0 "already has a usable system-wide Node.*Nothing to do" "$RNO" "export FAKE_UID=1000; REPO=$FIXU; reset_logs; cmd_node"
expect "remove undoes ./setup.sh node" 0 "back as it was" "$RNO" "export FAKE_UID=0; REPO=$FIXU; cmd_remove"
[ "$(snapshot "$RNO")" = "$beforeNO" ] && ok || bad "node + remove: not as before: $(diff <(echo "$beforeNO") <(snapshot "$RNO"))"
# Negative cases: never from Claude (--claude), never without a terminal, never in CI.
reset_logs
expect "node --claude: refused (the guard needs it first)" 3 "makes the project's safety guard work, so it can't be run by Claude" "$RNO" "$CL; PROC_ROOT=$P_OK; REPO=$FIXU; main node --claude"
out="$( ( source "$SCRIPT"; R="$RNO"; REPO="$FIXU"; export FAKE_UID=1000; cmd_node ) 2>&1 </dev/null )"; rc=$?
[ "$rc" = 3 ] && grep -q "not running in a terminal" <<<"$out" && ok || bad "node without a TTY: $rc $out"
expect "node in CI: refused" 3 "running inside CI" "$RNO" "export CI=1 FAKE_UID=1000; REPO=$FIXU; cmd_node"
[ ! -e "$T_LOG/sudo" ] && ok || bad "node refusals ran sudo: $(cat "$T_LOG/sudo")"

# remove_setup refuses entries it didn't write.
for entry in "tree /etc" "tree /opt/sdrr/node/../../etc" "tree /opt/sdrr/src/../../etc" "tree /opt/sdrr/src/main" "file /etc/passwd" "rmdir /usr" "apt evil;rm" "rmdir /home" "exec rm -rf /"; do
	Rx="$(new_root evil)"; mkdir -p "$Rx/var/lib/sdrr-setup"; printf '%s\n' "$entry" >"$Rx/var/lib/sdrr-setup/manifest"
	expect "remove refuses '$entry'" 1 "refusing|won't act on" "$Rx" "remove_setup"
done

# ---------------------------------------------------------------- the script itself

bash -n "$SCRIPT" && ok || bad "bash -n setup.sh"
grep -v '^[[:space:]]*#' "$SCRIPT" | grep -qE 'curl[^|]*\|[[:space:]]*(ba)?sh' && bad "setup.sh pipes a download into a shell" || ok
grep -q '^if \[ "${BASH_SOURCE\[0\]}" = "\$0" \]; then main "\$@"; exit \$?; fi$' "$SCRIPT" && ok || bad "main must run (and exit on the same line) only when executed"

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
