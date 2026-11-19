#!/usr/bin/env bash
# sd-runner-rack: set up THIS machine as a rack runner, from a clone of the
# repo on this machine (docs/INSTALL.md). Nothing is ever set up from
# another computer, and nothing runs without a person at this terminal
# (THREAT-MODEL rule 6).
#
#   ./setup.sh            install: checks, Node 22, doctor, guided enroll
#   ./setup.sh status     how this machine is doing (no sudo)
#   ./setup.sh pause      finish the current job, then take no more
#   ./setup.sh resume     take jobs again
#   ./setup.sh test       verify the isolation rules + the full self-test
#   ./setup.sh update     fast-forward to origin/main, refresh, self-test, restart
#   ./setup.sh remove     undo everything (the enrollment, then what this script added)
#   ./setup.sh help
#
# Bash on purpose: it runs before Node exists. Everything after the checks
# and Node is the `sdrr` CLI (TypeScript), run with the system-wide Node
# this script verified or installed. Never curl|sh, never a Node under /home.
#
# What this script itself adds is recorded in /var/lib/sdrr-setup/manifest
# (Node, if it installed it; apt packages it needed for that), and
# `./setup.sh remove` undoes exactly that, after `sdrr remove` undid the
# enrollment (which deletes the sdrr-agent user and both services itself).
#
# Tests: bash test-setup.sh (sources this file; nothing runs on source).

set -euo pipefail
shopt -s inherit_errexit

# ---------------------------------------------------------------- where things are

SETUP_SH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
REPO="$(dirname "$SETUP_SH")"
# A filesystem root prefix: "" on a real machine. Only tests change it (after sourcing).
R=""
# The uid that must own a system Node (tests: their own uid).
ROOT_OWNER=0
# The Node pins come from ONE place, images/flavors.Dockerfile (what the job
# images use too), and the release keys from images/keys/. Set by node_pins.
NODE_VERSION="" NODE_SHA256=""
NODE_KEYRING="" NODE_FPRS=""
NODE_MIN="22.18.0"
SETUP_MANIFEST_REL="/var/lib/sdrr-setup/manifest"
# Tools the Node download needs, and the Ubuntu package for each.
NEEDED_TOOLS="curl gpg gpgv xz"
# The Node found or installed (absolute path), set by ensure_node / find_node.
NODE=""
# Env vars that mean "an automated environment, not a person at a terminal".
# The same list as packages/agent/src/enroll.ts CI_ENV_VARS (test-setup.sh checks they match).
CI_VARS="CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI"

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

# ---------------------------------------------------------------- step 1: checks

is_tty() { [ -t 0 ] && [ -t 1 ]; }
my_uid() { id -u; }

# Rule 6: a person at a real terminal, outside any CI. Checked before sudo
# too, because sudo's env_reset would hide the CI variables afterwards.
check_person() {
	is_tty || refuse "not running in a terminal (stdin and stdout must be a TTY)" \
		"Only a person at this machine's terminal may set it up: open a terminal on it (or ssh -t into it) and run ./setup.sh there."
	local v
	for v in $CI_VARS; do
		if [ -n "${!v:-}" ]; then
			refuse "running inside CI ($v is set)" "A rack machine is set up by a person, never by automation (THREAT-MODEL rule 6)."
		fi
	done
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
	say "Running it again with sudo: you may be asked for your password."
	exec sudo -- "$SETUP_SH" "$@"
}

# ---------------------------------------------------------------- the checkout's owner

# The checkout belongs to a person; git runs as them, never as root on their repository.
owner_uid()  { stat -c %u "$REPO"; }
owner_gid()  { stat -c %g "$REPO"; }
owner_home() { getent passwd "$(owner_uid)" | cut -d: -f6; }

# Run a command as the checkout's owner (their git config and credentials, never root's).
as_owner() {
	local uid
	uid="$(owner_uid)"
	if [ "$(my_uid)" = "$uid" ]; then "$@"; return; fi
	[ "$(my_uid)" = 0 ] || die "can't act as the checkout's owner (uid $uid)" "Run ./setup.sh as that user (or with sudo)."
	setpriv --reuid="$uid" --regid="$(owner_gid)" --init-groups -- env HOME="$(owner_home)" "$@"
}

# ---------------------------------------------------------------- step 2: Node

# The pinned Node 22: version and x64 checksum from images/flavors.Dockerfile, keys from images/keys/.
node_pins() {
	# Already set (tests set fake pins after sourcing; on a real run they start empty, above).
	[ -n "$NODE_VERSION" ] && return 0
	local df="$REPO/images/flavors.Dockerfile"
	[ -r "$df" ] && [ -r "$REPO/images/keys/nodejs-release-keys.asc" ] && [ -r "$REPO/images/keys/nodejs-release-keys.fingerprints" ] \
		|| die "can't read the pinned Node 22 version and checksum from images/flavors.Dockerfile, or the release keys in images/keys/" "Use a clean clone of the repo (git status should be clean)."
	NODE_VERSION="$(sed -n 's/^ARG NODE22_VERSION=\(v[0-9.]*\)$/\1/p' "$df")"
	NODE_SHA256="$(sed -n 's/^ARG NODE22_SHA256_X64=\([0-9a-f]\{64\}\)$/\1/p' "$df")"
	NODE_KEYRING="$REPO/images/keys/nodejs-release-keys.asc"
	NODE_FPRS="$REPO/images/keys/nodejs-release-keys.fingerprints"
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
	ver="$("$bin" --version 2>/dev/null || true)"
	[[ "$ver" =~ ^v([0-9]+\.[0-9]+\.[0-9]+)$ ]] || { echo "$bin --version said '${ver:0:40}'"; return; }
	version_ge "${BASH_REMATCH[1]}" "$NODE_MIN" || { echo "$bin is Node ${BASH_REMATCH[1]}, older than $NODE_MIN"; return; }
	[ "${BASH_REMATCH[1]%%.*}" -ge 22 ] || { echo "$bin is too old"; return; }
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
# (images/fetch-toolchains.sh: the same verification the images use).
# Unpacked root-owned, never group/world-writable, and recorded.
install_node() {
	local base="$R/opt/sdrr" dest="$R/opt/sdrr/node/$NODE_VERSION" part
	part="$dest.partial"
	ensure_tools
	if [ ! -d "$base" ]; then mkdir -p "$base"; chmod 755 "$base"; record rmdir /opt/sdrr; fi
	if [ ! -d "$base/node" ]; then mkdir -p "$base/node"; chmod 755 "$base/node"; record rmdir /opt/sdrr/node; fi
	rm -rf "$part"
	if ! bash "$REPO/images/fetch-toolchains.sh" node "$NODE_VERSION" x64 "$NODE_SHA256" "$NODE_KEYRING" "$NODE_FPRS" "$part"; then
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
	if find_node; then say "  Using $NODE ($("$NODE" --version))."; return 0; fi
	say "  No system-wide Node $NODE_MIN+ (root-owned, outside /home) here: installing the pinned $NODE_VERSION to /opt/sdrr/node."
	install_node
	say "  Installed $NODE ($("$NODE" --version)), signature and checksum verified."
}

# The CLI resolves @sdrr/* through node_modules/@sdrr: link the workspaces
# if `npm ci` never ran in this clone. As the checkout's owner (it's their
# tree), only symlinks to ../../packages/<name>; nothing is downloaded.
ensure_links() {
	[ -e "$REPO/node_modules/@sdrr/cli/package.json" ] && return 0
	local p
	as_owner mkdir -p "$REPO/node_modules/@sdrr"
	for p in shared scanner isolation mirrors agent cli; do
		[ -e "$REPO/node_modules/@sdrr/$p" ] || as_owner ln -s "../../packages/$p" "$REPO/node_modules/@sdrr/$p"
	done
}

# Root runs the CLI from this clone: node_modules/@sdrr/* must be exactly the
# relative workspace links (node_modules is git-ignored, so the clean-tree
# checks never see it). Anything else, and nothing runs.
check_links() {
	local p t
	for p in shared scanner isolation mirrors agent cli; do
		t="$(readlink "$REPO/node_modules/@sdrr/$p" 2>/dev/null || true)"
		[ "$t" = "../../packages/$p" ] || refuse "node_modules/@sdrr/$p isn't the workspace link (../../packages/$p)" \
			"Remove $REPO/node_modules (rm -rf node_modules) and run ./setup.sh again: it recreates the links."
	done
}

# The sdrr CLI with the verified system-wide Node.
sdrr() { check_links; "$NODE" "$REPO/packages/cli/src/index.ts" "$@"; }

need_node_for() {
	node_pins
	find_node || die "this machine has no verified system-wide Node, so it isn't set up" "Run ./setup.sh to set it up."
	ensure_links
}

# ---------------------------------------------------------------- install

enrolled()  { [ -e "$R/etc/sd-runner-rack/agent.json" ]; }
half_done() { [ -e "$R/etc/sd-runner-rack/install-manifest.json" ]; }

cmd_install() {
	step 1 5 "Check this machine (a person at a terminal, not CI, Ubuntu 24.04/26.04 x86_64, root)"
	check_person
	check_os
	ensure_root install
	check_person
	say "  OK: $(. "$R/etc/os-release" && printf '%s' "${PRETTY_NAME:-Ubuntu}"), $(uname -m), root, at a terminal."

	step 2 5 "Node.js $NODE_MIN+ for the agent (system-wide, signature and checksum verified)"
	ensure_node
	ensure_links

	if enrolled; then
		step 5 5 "Already set up"
		say "This machine is already enrolled. Its status:"
		sdrr status || true
		say ""
		say "To update it: ./setup.sh update. To undo everything: sudo ./setup.sh remove."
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
	local rc=0
	sdrr enroll || rc=$?
	case "$rc" in
		0) ;;
		3) die "enroll stopped before registering this machine (see above)" "Fix the cause and run ./setup.sh again: it resumes. To undo what was installed: sudo ./setup.sh remove." ;;
		*) die "enroll didn't finish (see above)" "Fix the cause and run ./setup.sh again: it resumes where it stopped. To undo everything: sudo ./setup.sh remove." ;;
	esac

	step 5 5 "Done"
	say "This machine waits for a runner-rack-admins approval; it gets no job before that."
	say "Check it:  ./setup.sh status     Undo it:  sudo ./setup.sh remove"
}

# ---------------------------------------------------------------- update

# Fast-forward this clone to origin/main, and only that: no local changes,
# on the main branch, the new commit a descendant of the current one.
# git runs as the checkout's owner (their credentials fetch the private
# repo; root never runs git on a user's repository).
update_checkout() {
	local g=(git -C "$REPO") dirty branch head
	dirty="$(as_owner "${g[@]}" status --porcelain --untracked-files=normal)" || die "git status failed in $REPO" "Is this a clone of the repo?"
	[ -z "$dirty" ] || refuse "this clone has local changes, so it won't be updated:
$(printf '%s\n' "$dirty" | head -n 10 | sed 's/^/      /')" \
		"Root only runs code that is in a reviewed commit. Commit or stash them (git stash -u), then run ./setup.sh update again."
	branch="$(as_owner "${g[@]}" symbolic-ref --quiet --short HEAD || true)"
	[ "$branch" = main ] || refuse "this clone is on '${branch:-a detached HEAD}', not main" "Updates come only from main: git switch main, then ./setup.sh update."
	as_owner "${g[@]}" fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main" \
		|| die "git fetch origin main failed" "Check the network and that you can read the repo (git fetch works for you), then run ./setup.sh update again."
	as_owner "${g[@]}" merge-base --is-ancestor HEAD refs/remotes/origin/main \
		|| refuse "this clone has commits that aren't on origin/main" "Only reviewed commits on main run here: git reset --keep origin/main (after saving your work), then ./setup.sh update."
	as_owner "${g[@]}" merge --ff-only --quiet refs/remotes/origin/main \
		|| die "the fast-forward to origin/main failed" "Run git status in $REPO, fix it, then ./setup.sh update again."
	head="$(as_owner "${g[@]}" rev-parse HEAD)"
	[ "$head" = "$(as_owner "${g[@]}" rev-parse refs/remotes/origin/main)" ] || die "the clone isn't at origin/main after the update" "Run git status in $REPO."
	say "  The clone is at origin/main: ${head:0:12}."
}

cmd_update() {
	# Rule 6: an update provisions new root code, so only a person at the terminal runs it.
	check_person
	ensure_root update
	check_person
	step 1 3 "Fast-forward this clone to origin/main (no local changes, main only)"
	update_checkout
	step 2 3 "Node.js for the agent (the pinned version may have changed)"
	ensure_node
	ensure_links
	say "  Using $NODE ($("$NODE" --version))."
	step 3 3 "Refresh the agent and rack config, verify the rules, full self-test, restart (sdrr update)"
	sdrr update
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
			rmdir:/opt/sdrr|rmdir:/opt/sdrr/node)
				rmdir -- "$R$arg" 2>/dev/null && say "  removed $arg" || say "  kept $arg (not empty)" ;;
			apt:*)
				[[ "$arg" =~ ^[a-z0-9][a-z0-9.+-]*$ ]] || die "refusing to purge '$arg'" "Look at $m."
				DEBIAN_FRONTEND=noninteractive apt-get purge -y --no-remove "$arg" >/dev/null \
					|| die "apt-get purge $arg failed (or other packages now depend on it: then it stays)" "Remove the 'apt $arg' line from $m if you want to keep it, then run sudo ./setup.sh remove again."
				say "  purged $arg" ;;
			*) die "the setup manifest has an entry it won't act on: ${lines[i]}" "Look at $m." ;;
		esac
	done
	rm -f -- "$m"
	rmdir -- "$(dirname "$m")" 2>/dev/null || true
}

cmd_remove() {
	ensure_root remove
	node_pins
	if find_node; then
		ensure_links
		step 1 2 "Revoke this machine and undo the enrollment (sdrr remove)"
		local rc=0
		sdrr remove || rc=$?
		[ "$rc" = 0 ] || die "sdrr remove didn't undo everything (see above): Node is kept so you can run it again" "Fix the cause, then run sudo ./setup.sh remove again."
	elif half_done; then
		die "the enrollment can't be undone without Node, and this script's Node is gone" "Run ./setup.sh to reinstall the verified Node, then sudo ./setup.sh remove."
	else
		step 1 2 "Nothing enrolled here"
	fi
	step 2 2 "Undo what setup.sh itself added (Node, if it installed it)"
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
  ./setup.sh help       This text.

Exit codes: 0 ok, 1 failed (the message says how to fix it), 2 usage,
3 refused by a safety guard.
EOF
}

main() {
	local cmd="${1:-install}"
	[ "$#" -gt 0 ] && shift
	[ "$#" = 0 ] || { usage >&2; exit 2; }
	case "$cmd" in
		install) cmd_install ;;
		status) need_node_for status; sdrr status ;;
		pause|resume) ensure_root "$cmd"; need_node_for "$cmd"; sdrr "$cmd" ;;
		test) ensure_root test; need_node_for test; sdrr isolate --test ;;
		update) cmd_update ;;
		remove) cmd_remove ;;
		help|-h|--help) usage ;;
		*) usage >&2; exit 2 ;;
	esac
}

# Run only when executed, never when sourced (tests). `exit` on the same
# line: bash has read it all before `update` can change this file on disk.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; exit $?; fi
