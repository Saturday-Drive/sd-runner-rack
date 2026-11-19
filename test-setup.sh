#!/usr/bin/env bash
# Offline tests for setup.sh: it is SOURCED (nothing runs on source) and its
# functions are run against a temp root, fake commands first on PATH
# (sudo, uname, id, apt-get, chown, setpriv), a fake Node release signed
# with a throwaway GPG key (file:// URLs, like images/test-fetch-toolchains.sh),
# a fake `node` that stands in for the sdrr CLI, and real git repositories
# for `update`. Every refusal is proven to refuse. Nothing touches the real
# system, needs root, or uses the network.
# Run: bash test-setup.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# These tests run inside CI themselves: clear the CI markers so each case sets only the one it tests.
unset CI GITHUB_ACTIONS GITLAB_CI BUILDKITE JENKINS_URL TF_BUILD TEAMCITY_VERSION CIRCLECI
SCRIPT="$HERE/setup.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# ---------------------------------------------------------------- fakes on PATH

mkdir -p "$T/bin"
fake() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$T/bin/$1"; chmod +x "$T/bin/$1"; }
fake sudo     'printf "%s\n" "$*" >>"$T_LOG/sudo"; exit "${FAKE_SUDO_RC:-0}"'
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
shift # the CLI's index.ts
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

# A repo fixture: the real fetch-toolchains.sh, and the workspace links already there.
FIX="$T/repo"
mkdir -p "$FIX/images" "$FIX/node_modules/@sdrr" "$FIX/packages/cli/src"
cp "$HERE/images/fetch-toolchains.sh" "$FIX/images/"
for p in shared scanner isolation mirrors agent cli; do mkdir -p "$FIX/packages/$p"; ln -s "../../packages/$p" "$FIX/node_modules/@sdrr/$p"; done
echo '{}' >"$FIX/packages/cli/package.json"

# A fresh root per case: Ubuntu 26.04's os-release, /opt and /var/lib present.
new_root() {
	local r="$T/root-$1"
	rm -rf "$r"; mkdir -p "$r/etc" "$r/opt" "$r/var/lib" "$r/usr/bin"
	printf 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04 LTS"\n' >"$r/etc/os-release"
	echo "$r"
}

# Run setup.sh functions in a subshell: sourced, pointed at the fake root,
# the fake pins and the fixture repo; a person at a terminal by default.
# Usage: sx <root> <commands...> (a bash string, run after sourcing).
sx() {
	local root="$1"; shift
	( set +e
	  # shellcheck source=setup.sh
	  source "$SCRIPT"
	  R="$root" REPO="$FIX" ROOT_OWNER="$(/usr/bin/id -u)"
	  NODE_VERSION="$V" NODE_SHA256="$SUM" NODE_KEYRING="$T/release.asc" NODE_FPRS="$T/release.fpr"
	  export SDRR_NODE_DIST="file://$T/dist-release"
	  is_tty() { return 0; }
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
mk_fake_node() { mkdir -p "$(dirname "$1")"; printf '#!/bin/sh\necho %s\n' "$2" >"$1"; chmod 755 "$1"; }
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

# remove_setup refuses entries it didn't write.
for entry in "tree /etc" "tree /opt/sdrr/node/../../etc" "apt evil;rm" "rmdir /home" "exec rm -rf /"; do
	Rx="$(new_root evil)"; mkdir -p "$Rx/var/lib/sdrr-setup"; printf '%s\n' "$entry" >"$Rx/var/lib/sdrr-setup/manifest"
	expect "remove refuses '$entry'" 1 "refusing|won't act on" "$Rx" "remove_setup"
done

# ---------------------------------------------------------------- install: doctor, enroll, resume

# A machine with the verified Node already in place (from the install case above).
inst_root() { local r; r="$(new_root "$1")"; sx "$r" "install_node" >/dev/null 2>&1; echo "$r"; }
reset_logs
R12="$(inst_root fresh)"
expect "install: all five steps" 0 "Step 1/5.*Step 2/5.*Using .*Step 3/5.*Doctor: this machine can host a runner.*Step 4/5: Enroll this machine.*Step 5/5: Done" "$R12" "export FAKE_UID=0; cmd_install"
[ "$(cat "$T_LOG/sdrr")" = "$(printf 'doctor --no-bench\nenroll')" ] && ok || bad "sdrr calls: $(cat "$T_LOG/sdrr")"
reset_logs
expect "doctor not ready -> stop, no enroll" 1 "isn't ready yet.*Fix: Fix them" "$R12" "export FAKE_UID=0 FAKE_DOCTOR_RC=1; cmd_install"
grep -q enroll "$T_LOG/sdrr" && bad "enroll ran after a failed doctor" || ok
expect "enroll cancelled (3) -> says it resumes" 1 "stopped before registering.*it resumes" "$R12" "export FAKE_UID=0 FAKE_ENROLL_RC=3; cmd_install"
expect "enroll failed (1) -> resume or remove" 1 "didn't finish.*resumes where it stopped.*sudo ./setup.sh remove" "$R12" "export FAKE_UID=0 FAKE_ENROLL_RC=1; cmd_install"
# Half done (manifest, no agent.json): resumes.
mkdir -p "$R12/etc/sd-runner-rack"; echo '{}' >"$R12/etc/sd-runner-rack/install-manifest.json"
expect "half done -> resuming" 0 "Step 4/5: Enroll \(resuming" "$R12" "export FAKE_UID=0; cmd_install"
# Enrolled: says so, shows status, enrolls nothing again.
echo '{}' >"$R12/etc/sd-runner-rack/agent.json"
reset_logs
expect "already set up" 0 "Already set up.*sdrr status" "$R12" "export FAKE_UID=0; cmd_install"
grep -qE "^(enroll|doctor)" "$T_LOG/sdrr" && bad "re-enrolled an enrolled machine" || ok

# ---------------------------------------------------------------- the other subcommands

reset_logs
expect "status (no root)" 0 "sdrr status" "$R12" "export FAKE_UID=1000; main status"
[ ! -e "$T_LOG/sudo" ] && ok || bad "status used sudo"
expect "test -> isolate --test" 0 "sdrr isolate --test" "$R12" "export FAKE_UID=0; main test"
expect "pause" 0 "sdrr pause" "$R12" "export FAKE_UID=0; main pause"
expect "resume" 0 "sdrr resume" "$R12" "export FAKE_UID=0; main resume"
reset_logs
expect "pause as a user -> sudo" 0 "needs root" "$R12" "export FAKE_UID=1000; main pause"
grep -qx -- "-- $SCRIPT pause" "$T_LOG/sudo" && ok || bad "pause sudo argv"
expect "status without Node: not set up" 1 "no verified system-wide Node.*Run ./setup.sh" "$(new_root nonode)" "main status"
expect "unknown subcommand" 2 "Usage|setup.sh help" "$R12" "main frobnicate"
expect "extra arguments" 2 "setup.sh help" "$R12" "main status --json"
expect "help" 0 "./setup.sh update +Fast-forward" "$R12" "main help"

# remove: sdrr remove first, then what setup added; a failed sdrr remove keeps Node.
R13="$(inst_root remove)"; mkdir -p "$R13/etc/sd-runner-rack"
before13="$(snapshot "$(new_root remove-before)")"
expect "remove: sdrr remove failed -> Node kept" 1 "didn't undo everything.*Node is kept" "$R13" "export FAKE_UID=0 FAKE_REMOVE_RC=1; cmd_remove"
[ -x "$R13/opt/sdrr/node/$V/bin/node" ] && ok || bad "Node removed although sdrr remove failed"
reset_logs
expect "remove: both parts" 0 "Step 1/2: Revoke.*Step 2/2.*removed /opt/sdrr/node/$V.*back as it was" "$R13" "export FAKE_UID=0; cmd_remove"
[ "$(cat "$T_LOG/sdrr")" = remove ] && ok || bad "sdrr calls: $(cat "$T_LOG/sdrr")"
rm -rf "$R13/etc/sd-runner-rack"
[ "$(snapshot "$R13" | sed "s#remove-before#remove#")" = "$(printf '%s' "$before13")" ] && ok || bad "remove: not as before: $(diff <(echo "$before13") <(snapshot "$R13"))"
# Enrolled but Node gone: can't undo the enrollment; says how.
R14="$(new_root half-nonode)"; mkdir -p "$R14/etc/sd-runner-rack"; echo '{}' >"$R14/etc/sd-runner-rack/install-manifest.json"
expect "remove without Node" 1 "can't be undone without Node.*Run ./setup.sh to reinstall" "$R14" "export FAKE_UID=0; cmd_remove"

# ---------------------------------------------------------------- update: a person, then fast-forward to origin/main only

reset_logs
out="$( ( source "$SCRIPT"; R="$R12"; REPO="$FIX"; export FAKE_UID=0; cmd_update ) 2>&1 </dev/null )"; rc=$?
[ "$rc" = 3 ] && grep -q "not running in a terminal" <<<"$out" && ok || bad "update without a TTY: $rc $out"
expect "update inside CI" 3 "running inside CI" "$R12" "export CI=1 FAKE_UID=0; cmd_update"
[ ! -e "$T_LOG/sdrr" ] && ok || bad "update ran sdrr without a person"
# The workspace links root resolves @sdrr through must be exactly ours.
mkdir -p "$T/links/node_modules/@sdrr" "$T/links/packages/cli/src"
for p in shared scanner isolation mirrors agent cli; do ln -s "../../packages/$p" "$T/links/node_modules/@sdrr/$p"; done
expect "links ok" 0 "^ok$" "$R12" "REPO=$T/links; check_links; echo ok"
rm "$T/links/node_modules/@sdrr/shared"; ln -s /tmp/evil "$T/links/node_modules/@sdrr/shared"
expect "a repointed link" 3 "node_modules/@sdrr/shared isn't the workspace link" "$R12" "REPO=$T/links; NODE=/bin/true; sdrr status"


G=(git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main)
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
# Another branch: refused.
mk_origin; git -C "$T/clone" switch -q -c feature
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "on 'feature', not main" <<<"$out" && ok || bad "other branch: $rc $out"
# Local commits that aren't on main: refused (never a merge, never another commit).
mk_origin; echo mine >"$T/clone/g"; "${G[@]}" -C "$T/clone" add g; "${G[@]}" -C "$T/clone" commit -qm mine
head_before="$(git -C "$T/clone" rev-parse HEAD)"
out="$(up 2>&1)"; rc=$?
[ "$rc" = 3 ] && grep -q "commits that aren't on origin/main" <<<"$out" && [ "$(git -C "$T/clone" rev-parse HEAD)" = "$head_before" ] && ok || bad "diverged: $rc $out"
# Root runs git as the checkout's owner (setpriv), never as itself.
mk_origin; reset_logs
sx "$T/root-up" "REPO=$T/clone; my_uid() { echo 0; }; owner_uid() { echo 4242; }; owner_gid() { echo 4343; }; owner_home() { echo /home/nico; }; update_checkout" >/dev/null 2>&1
grep -q -- "--reuid=4242 --regid=4343 --init-groups -- env HOME=/home/nico git -C $T/clone fetch --no-tags origin" "$T_LOG/setpriv" && ok || bad "git not run as the owner: $(cat "$T_LOG/setpriv" 2>/dev/null)"
# A user who isn't the owner (and isn't root) can't act for them.
expect "not the owner" 1 "can't act as the checkout's owner" "$T/root-up" "REPO=$T/clone; my_uid() { echo 1234; }; owner_uid() { echo 4242; }; as_owner true"

# ---------------------------------------------------------------- the script itself

bash -n "$SCRIPT" && ok || bad "bash -n setup.sh"
grep -v '^[[:space:]]*#' "$SCRIPT" | grep -qE 'curl[^|]*\|[[:space:]]*(ba)?sh' && bad "setup.sh pipes a download into a shell" || ok
grep -q '^if \[ "${BASH_SOURCE\[0\]}" = "\$0" \]; then main "\$@"; exit \$?; fi$' "$SCRIPT" && ok || bad "main must run (and exit on the same line) only when executed"

printf '%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
