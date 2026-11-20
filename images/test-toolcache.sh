#!/usr/bin/env bash
# Offline tests for images/toolcache.sh: no root, no network. Fake node
# installs stand in for /opt/node24 and /opt/node22; the owner check runs
# against the test user's uid (SDRR_TOOLCACHE_OWNER). Each refusal is proven
# to refuse, and a small re-implementation of @actions/tool-cache's find()
# (the lookup setup-node does) proves the layout is one it would accept.
# Run: bash images/test-toolcache.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/toolcache.sh"
T="$(mktemp -d)"
trap 'chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -qF -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }
export SDRR_TOOLCACHE_OWNER="$(id -u)"

mknode() { # <dir> <version, with v> : a fake node install
	mkdir -p "$1/bin"
	printf '#!/bin/sh\n[ "$1" = --version ] && echo %s\n' "$2" > "$1/bin/node"
	chmod 0755 "$1/bin/node"; chmod -R go-w "$1"
}
mknode "$T/opt/node24" v24.22.3
mknode "$T/opt/node22" v22.23.5
TC="$T/cache"
add() { bash "$SCRIPT" add "$TC" "$@"; }

expect_ok "add node 24 (amd64)" add node 24.22.3 amd64 "$T/opt/node24"
expect_ok "add node 22 (amd64)" add node 22.23.5 amd64 "$T/opt/node22"
[ "$(readlink "$TC/node/22.23.5/x64")" = "$T/opt/node22" ] && ok || bad "x64 entry is not a link to the install"
[ -f "$TC/node/22.23.5/x64.complete" ] && [ ! -s "$TC/node/22.23.5/x64.complete" ] && ok || bad "no empty .complete marker"
[ "$(stat -c %a "$TC/node/22.23.5")" = 755 ] && [ "$(stat -c %a "$TC/node/22.23.5/x64.complete")" = 644 ] && ok || bad "modes are not 0755 / 0644"
expect_ok "verify: good cache" bash "$SCRIPT" verify "$TC"
grep -q "2 entries verified" "$T/out" && ok || bad "verify counted wrong: $(cat "$T/out")"

# --- find() as @actions/tool-cache does it (setup-node v7.1.0 dist/setup/index.js):
# explicit-version children of <tool>/ whose <arch> and <arch>.complete exist,
# the highest that satisfies the spec. Specs here: a major ("22"), or x.y.z.
tc_find() { # <root> <tool> <spec> <arch> -> path or nothing
	local best="" v
	for d in "$1/$2"/*/; do
		v="$(basename "$d")"
		[[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
		[ -e "$1/$2/$v/$4" ] && [ -e "$1/$2/$v/$4.complete" ] || continue
		case "$3" in "$v"|"${v%%.*}") ;; *) continue ;; esac
		if [ -z "$best" ] || [ "$(printf '%s\n%s\n' "$best" "$v" | sort -V | tail -1)" = "$v" ]; then best="$v"; fi
	done
	[ -n "$best" ] && printf '%s\n' "$1/$2/$best/$4"
}
[ "$(tc_find "$TC" node 22 x64)" = "$TC/node/22.23.5/x64" ] && ok || bad "find(node, 22) did not pick the baked 22"
[ "$(tc_find "$TC" node 24 x64)" = "$TC/node/24.22.3/x64" ] && ok || bad "find(node, 24) did not pick the baked 24"
[ -z "$(tc_find "$TC" node 20 x64)" ] && ok || bad "find(node, 20) found something: nothing is baked for 20"
[ -z "$(tc_find "$TC" node 22 arm64)" ] && ok || bad "find(node, 22, arm64) found an x64 entry"
# setup-node's verifyNodeVersion: <entry>/bin/node --version == v<dirname>.
[ "$("$(tc_find "$TC" node 22 x64)/bin/node" --version)" = v22.23.5 ] && ok || bad "entry's node doesn't report its directory's version"

# --- add refuses
expect_fail "add: version != binary" "setup-node would refuse it" add node 22.23.4 amd64 "$T/opt/node22"
expect_fail "add: already there" "already exists" add node 22.23.5 amd64 "$T/opt/node22"
expect_fail "add: leading v" "bad version" add node v22.23.5 amd64 "$T/opt/node22"
expect_fail "add: major only" "bad version" add node 22 amd64 "$T/opt/node22"
expect_fail "add: bad arch" "bad arch" add node 22.23.5 x64 "$T/opt/node22"
expect_fail "add: unknown tool" "unknown tool" add python 3.12.0 amd64 "$T/opt/node22"
expect_fail "add: relative install" "absolute" add node 22.23.5 arm64 opt/node22
expect_fail "add: missing install" "is not a directory" add node 22.23.5 arm64 "$T/opt/nope"
ln -s "$T/opt/node22" "$T/opt/node22-link"
expect_fail "add: install is a symlink" "is not a directory" add node 22.23.5 arm64 "$T/opt/node22-link"
mkdir -p "$T/opt/broken/bin"; printf '#!/bin/sh\nexit 1\n' > "$T/opt/broken/bin/node"; chmod 755 "$T/opt/broken/bin/node"
expect_fail "add: node doesn't run" "does not run" add node 1.2.3 amd64 "$T/opt/broken"
expect_fail "usage" "usage" bash "$SCRIPT" add "$TC" node
expect_fail "usage: no command" "usage" bash "$SCRIPT"

# --- verify refuses (each on a fresh copy of the good cache)
fresh() { rm -rf "$T/c2"; cp -a "$TC" "$T/c2"; }
vfy() { bash "$SCRIPT" verify "$T/c2"; }
fresh; chmod g+w "$T/c2/node/22.23.5"
expect_fail "verify: group-writable version dir" "writable by the job" vfy
fresh; chmod o+w "$T/c2/node/22.23.5/x64.complete"
expect_fail "verify: world-writable marker" "writable by the job" vfy
fresh; chmod o+w "$T/c2"
expect_fail "verify: world-writable root" "writable by the job" vfy
fresh; chmod g+w "$T/opt/node22/bin/node"
expect_fail "verify: writable binary in the install" "writable by the job" vfy
chmod g-w "$T/opt/node22/bin/node"
fresh; SDRR_TOOLCACHE_OWNER=4242 bash "$SCRIPT" verify "$T/c2" >"$T/out" 2>&1 && bad "verify: wrong owner accepted" || { grep -q "not owned by uid 4242" "$T/out" && ok || bad "verify: wrong owner, wrong error: $(cat "$T/out")"; }
fresh; rm "$T/c2/node/22.23.5/x64.complete"
expect_fail "verify: missing .complete" "no .complete marker" vfy
fresh; rm "$T/c2/node/22.23.5/x64"
expect_fail "verify: marker without entry" "has no entry next to it" vfy
fresh; mv "$T/c2/node/22.23.5" "$T/c2/node/22.23.4"
expect_fail "verify: dir name != binary version" "setup-node would refuse it" vfy
fresh; mv "$T/c2/node/22.23.5" "$T/c2/node/22"
expect_fail "verify: non-explicit version dir" "not an explicit x.y.z" vfy
fresh; mv "$T/c2/node/22.23.5/x64" "$T/c2/node/22.23.5/x86"; mv "$T/c2/node/22.23.5/x64.complete" "$T/c2/node/22.23.5/x86.complete"
expect_fail "verify: unknown arch" "is not x64 or arm64" vfy
fresh; rm "$T/c2/node/22.23.5/x64"; ln -s "$T/opt/gone" "$T/c2/node/22.23.5/x64"
expect_fail "verify: dangling entry" "points at nothing" vfy
rm -rf "$T/empty"; mkdir "$T/empty"
expect_fail "verify: empty cache" "is empty" bash "$SCRIPT" verify "$T/empty"
expect_fail "verify: no cache" "no tool cache" bash "$SCRIPT" verify "$T/nothing"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
