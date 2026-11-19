#!/usr/bin/env bash
# Offline tests for images/fetch-toolchains.sh (no network: file:// URLs and a
# throwaway GPG key made here). Each refusal path is proven to refuse.
# Run: bash images/test-fetch-toolchains.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/fetch-toolchains.sh"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -q -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }

# --- two throwaway signing keys: "release" (pinned) and "rogue" (not pinned)
mkkey() {
	local home="$T/gpg-$1"; mkdir -m 700 "$home"
	gpg --homedir "$home" --batch --quiet --passphrase '' --quick-gen-key "$1 <$1@test.invalid>" ed25519 sign never 2>/dev/null
	gpg --homedir "$home" --batch --armor --export > "$T/$1.asc"
	gpg --homedir "$home" --with-colons --list-keys | awk -F: '/^fpr/{print $10; exit}' > "$T/$1.fpr"
}
mkkey release
mkkey rogue
sign() { gpg --homedir "$T/gpg-$1" --batch --quiet --yes --detach-sign --output "$3" "$2"; }
sign_armor() { gpg --homedir "$T/gpg-$1" --batch --quiet --yes --armor --detach-sign --output "$3" "$2"; }

# --- a fake Node release laid out like nodejs.org/dist/<v>/
V=v9.9.9
mk_node_release() { # <signing key> -> prints the tarball sha256
	local dist="$T/dist-$1" stage="$T/stage"
	rm -rf "$dist" "$stage"; mkdir -p "$dist/$V" "$stage/node-$V-linux-x64/bin"
	printf '#!/bin/sh\necho fake-node\n' > "$stage/node-$V-linux-x64/bin/node"
	chmod 755 "$stage/node-$V-linux-x64/bin/node"
	tar -cJf "$dist/$V/node-$V-linux-x64.tar.xz" -C "$stage" "node-$V-linux-x64"
	local sum; sum="$(sha256sum "$dist/$V/node-$V-linux-x64.tar.xz" | awk '{print $1}')"
	printf '%s  node-%s-linux-x64.tar.xz\n%s  node-%s-linux-arm64.tar.xz\n' "$sum" "$V" "$(printf 'b%.0s' {1..64})" "$V" > "$dist/$V/SHASUMS256.txt"
	sign "$1" "$dist/$V/SHASUMS256.txt" "$dist/$V/SHASUMS256.txt.sig"
	echo "$sum"
}
SUM="$(mk_node_release release)"
node_run() { SDRR_NODE_DIST="file://$1" bash "$SCRIPT" node "$V" x64 "$2" "$T/release.asc" "$T/release.fpr" "$T/out-node"; }

expect_ok   "node: good release" node_run "$T/dist-release" "$SUM"
[ -x "$T/out-node/bin/node" ] && [ "$("$T/out-node/bin/node")" = fake-node ] && ok || bad "node: tarball not unpacked"

# Signed by a key that's in the keyring but NOT in the pinned fingerprint list.
cat "$T/release.asc" "$T/rogue.asc" > "$T/both.asc"
ROGUE_SUM="$(mk_node_release rogue)"
expect_fail "node: signer not pinned" "is not in the pinned list" \
	env SDRR_NODE_DIST="file://$T/dist-rogue" bash "$SCRIPT" node "$V" x64 "$ROGUE_SUM" "$T/both.asc" "$T/release.fpr" "$T/out-x"

# Signed by a key that isn't in the keyring at all.
expect_fail "node: unknown signer" "BAD or unverifiable signature" node_run "$T/dist-rogue" "$ROGUE_SUM"

# SHASUMS changed after signing.
SUM="$(mk_node_release release)"
sed -i 's/^./0/' "$T/dist-release/$V/SHASUMS256.txt"
expect_fail "node: tampered SHASUMS" "BAD or unverifiable signature" node_run "$T/dist-release" "$SUM"

# Tarball swapped after the (honest) SHASUMS was signed.
SUM="$(mk_node_release release)"
printf 'evil' > "$T/dist-release/$V/node-$V-linux-x64.tar.xz"
expect_fail "node: tarball swapped" "sha256 mismatch" node_run "$T/dist-release" "$SUM"

# The Dockerfile's pin disagrees with the signed list.
SUM="$(mk_node_release release)"
expect_fail "node: pin != signed list" "doesn't match the signed SHASUMS256.txt" node_run "$T/dist-release" "$(printf 'c%.0s' {1..64})"

# Input validation and transport.
expect_fail "node: bad version" "bad Node version" bash "$SCRIPT" node 9.9.9 x64 "$SUM" "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "node: bad arch" "bad arch" bash "$SCRIPT" node "$V" armv7 "$SUM" "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "node: short sha" "64 hex" bash "$SCRIPT" node "$V" x64 abc "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "node: plain http refused" "refusing non-HTTPS" \
	env SDRR_NODE_DIST="http://nodejs.example" bash "$SCRIPT" node "$V" x64 "$SUM" "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "usage" "usage" bash "$SCRIPT" nope

# --- a fake Composer release laid out like getcomposer.org/download/<v>/
CV=9.9.9
mk_composer() { # <signing key>
	local dist="$T/cdist-$1"; rm -rf "$dist"; mkdir -p "$dist/$CV"
	printf '<?php echo "fake composer";\n' > "$dist/$CV/composer.phar"
	sign_armor "$1" "$dist/$CV/composer.phar" "$dist/$CV/composer.phar.asc"
	sha256sum "$dist/$CV/composer.phar" | awk '{print $1}'
}
CSUM="$(mk_composer release)"
comp_run() { SDRR_COMPOSER_DIST="file://$1" bash "$SCRIPT" composer "$CV" "$2" "$3" "$T/release.fpr" "$T/out-composer"; }
expect_ok   "composer: good release" comp_run "$T/cdist-release" "$CSUM" "$T/release.asc"
[ -x "$T/out-composer" ] && ok || bad "composer: not installed executable"
RSUM="$(mk_composer rogue)"
expect_fail "composer: signer not pinned" "is not in the pinned list" comp_run "$T/cdist-rogue" "$RSUM" "$T/both.asc"
CSUM="$(mk_composer release)"
printf 'tampered' >> "$T/cdist-release/$CV/composer.phar"
expect_fail "composer: tampered phar" "BAD or unverifiable signature" comp_run "$T/cdist-release" "$CSUM" "$T/release.asc"
CSUM="$(mk_composer release)"
expect_fail "composer: pin mismatch" "sha256 mismatch" comp_run "$T/cdist-release" "$(printf 'd%.0s' {1..64})" "$T/release.asc"

# --- the committed keyrings: every pinned fingerprint is in its keyring, valid, not expired.
check_keyring() { # <asc> <fingerprint list>
	local home="$T/kr-$(basename "$1")"; mkdir -m 700 "$home"
	gpg --homedir "$home" --batch --quiet --import "$1" 2>/dev/null
	local listed; listed="$(gpg --homedir "$home" --with-colons --list-keys 2>/dev/null | awk -F: '/^pub/{v=$2; p=1; next} /^fpr/ && p {print $10 " " v; p=0}')"
	while read -r f; do
		[ -z "$f" ] && continue
		local v; v="$(printf '%s\n' "$listed" | awk -v f="$f" '$1 == f {print $2}')"
		if [ -z "$v" ]; then bad "keyring $(basename "$1") lacks pinned $f"
		elif [ "$v" = e ] || [ "$v" = r ]; then bad "pinned key $f is expired or revoked ($v)"
		else ok; fi
	done < "$2"
}
check_keyring "$HERE/keys/nodejs-release-keys.asc" "$HERE/keys/nodejs-release-keys.fingerprints"
check_keyring "$HERE/keys/composer-release-key.asc" "$HERE/keys/composer-release-key.fingerprint"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
