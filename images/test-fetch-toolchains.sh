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

# --- a fake wp-cli release laid out like github.com/wp-cli/wp-cli/releases/download/v<v>/
WV=9.9.9
mk_wpcli() { # <signing key> -> prints the phar's sha256
	local dist="$T/wdist-$1" f="wp-cli-$WV.phar"; rm -rf "$dist"; mkdir -p "$dist/v$WV"
	printf '<?php echo "fake wp-cli";\n' > "$dist/v$WV/$f"
	sign_armor "$1" "$dist/v$WV/$f" "$dist/v$WV/$f.asc"
	sha512sum "$dist/v$WV/$f" | awk '{print $1}' > "$dist/v$WV/$f.sha512"
	sha256sum "$dist/v$WV/$f" | awk '{print $1}'
}
wp_run() { SDRR_WPCLI_DIST="file://$1" bash "$SCRIPT" wpcli "$WV" "$2" "$3" "$T/release.fpr" "$T/out-wp"; }
WSUM="$(mk_wpcli release)"
expect_ok   "wpcli: good release" wp_run "$T/wdist-release" "$WSUM" "$T/release.asc"
[ -x "$T/out-wp" ] && grep -q 'fake wp-cli' "$T/out-wp" && ok || bad "wpcli: not installed executable"
RWSUM="$(mk_wpcli rogue)"
expect_fail "wpcli: signer not pinned" "is not in the pinned list" wp_run "$T/wdist-rogue" "$RWSUM" "$T/both.asc"
expect_fail "wpcli: unknown signer" "BAD or unverifiable signature" wp_run "$T/wdist-rogue" "$RWSUM" "$T/release.asc"
WSUM="$(mk_wpcli release)"
printf 'tampered' >> "$T/wdist-release/v$WV/wp-cli-$WV.phar"
expect_fail "wpcli: tampered phar" "BAD or unverifiable signature" wp_run "$T/wdist-release" "$WSUM" "$T/release.asc"
# The signature is fine but the published .sha512 disagrees (or isn't a digest).
WSUM="$(mk_wpcli release)"
printf '%s\n' "$(printf 'e%.0s' {1..128})" > "$T/wdist-release/v$WV/wp-cli-$WV.phar.sha512"
expect_fail "wpcli: published sha512 mismatch" "sha512 mismatch" wp_run "$T/wdist-release" "$WSUM" "$T/release.asc"
printf 'not-a-digest\n' > "$T/wdist-release/v$WV/wp-cli-$WV.phar.sha512"
expect_fail "wpcli: published sha512 malformed" "not a SHA-512 digest" wp_run "$T/wdist-release" "$WSUM" "$T/release.asc"
rm "$T/wdist-release/v$WV/wp-cli-$WV.phar.sha512"
expect_fail "wpcli: no published sha512" "" wp_run "$T/wdist-release" "$WSUM" "$T/release.asc"
WSUM="$(mk_wpcli release)"
expect_fail "wpcli: pin mismatch" "sha256 mismatch" wp_run "$T/wdist-release" "$(printf 'f%.0s' {1..64})" "$T/release.asc"
expect_fail "wpcli: bad version" "bad wp-cli version" bash "$SCRIPT" wpcli v2.12.0 "$WSUM" "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "wpcli: short sha" "64 hex" bash "$SCRIPT" wpcli "$WV" abc "$T/release.asc" "$T/release.fpr" "$T/o"
expect_fail "wpcli: plain http refused" "refusing non-HTTPS" \
	env SDRR_WPCLI_DIST="http://wp.example" bash "$SCRIPT" wpcli "$WV" "$WSUM" "$T/release.asc" "$T/release.fpr" "$T/o"

# --- a fake GitHub CLI release laid out like github.com/cli/cli/releases/download/v<v>/
GV=9.9.9
mk_gh() { # [extra member] -> prints the amd64 tarball's sha256
	local dist="$T/ghdist" stage="$T/ghstage" top="gh_${GV}_linux_amd64"
	rm -rf "$dist" "$stage"; mkdir -p "$dist/v$GV" "$stage/$top/bin" "$stage/$top/share"
	printf '#!/bin/sh\necho "gh version %s (fake)"\n' "$GV" > "$stage/$top/bin/gh"; chmod 755 "$stage/$top/bin/gh"
	printf 'not installed\n' > "$stage/$top/share/extra"
	tar -czf "$dist/v$GV/$top.tar.gz" -C "$stage" "$top"
	local sum; sum="$(sha256sum "$dist/v$GV/$top.tar.gz" | awk '{print $1}')"
	printf '%s  gh_%s_linux_386.tar.gz\n%s  %s.tar.gz\n%s  gh_%s_linux_arm64.tar.gz\n' \
		"$(printf 'a%.0s' {1..64})" "$GV" "$sum" "$top" "$(printf 'b%.0s' {1..64})" "$GV" > "$dist/v$GV/gh_${GV}_checksums.txt"
	echo "$sum"
}
gh_run() { SDRR_GH_DIST="file://$T/ghdist" bash "$SCRIPT" gh "$GV" amd64 "$1" "$T/out-gh/gh"; }
GSUM="$(mk_gh)"
rm -rf "$T/out-gh"
expect_ok   "gh: good release" gh_run "$GSUM"
[ -x "$T/out-gh/gh" ] && [ "$("$T/out-gh/gh")" = "gh version $GV (fake)" ] && ok || bad "gh: binary not installed executable"
[ "$(ls "$T/out-gh")" = gh ] && ok || bad "gh: installed more than bin/gh: $(ls "$T/out-gh")"
# Tarball swapped after the checksums file was published.
GSUM="$(mk_gh)"
printf 'evil' > "$T/ghdist/v$GV/gh_${GV}_linux_amd64.tar.gz"
expect_fail "gh: tarball swapped" "sha256 mismatch" gh_run "$GSUM"
# The Dockerfile pin disagrees with the published list (and with the tarball).
GSUM="$(mk_gh)"
expect_fail "gh: pin != published list" "doesn't match the published" gh_run "$(printf 'c%.0s' {1..64})"
# The published list names the file twice, or not at all.
GSUM="$(mk_gh)"
grep "linux_amd64" "$T/ghdist/v$GV/gh_${GV}_checksums.txt" > "$T/gh-dup"
cat "$T/gh-dup" >> "$T/ghdist/v$GV/gh_${GV}_checksums.txt"
expect_fail "gh: listed twice" "not listed exactly once" gh_run "$GSUM"
GSUM="$(mk_gh)"
sed -i '/linux_amd64/d' "$T/ghdist/v$GV/gh_${GV}_checksums.txt"
expect_fail "gh: not listed" "not listed exactly once" gh_run "$GSUM"
rm "$T/ghdist/v$GV/gh_${GV}_checksums.txt"
expect_fail "gh: no checksums file" "" gh_run "$GSUM"
# A tarball (honestly pinned) without bin/gh, or with bin/gh as a symlink.
rm -rf "$T/ghdist" "$T/ghstage"; mkdir -p "$T/ghdist/v$GV" "$T/ghstage/gh_${GV}_linux_amd64/bin"
ln -s /bin/sh "$T/ghstage/gh_${GV}_linux_amd64/bin/gh"
tar -czf "$T/ghdist/v$GV/gh_${GV}_linux_amd64.tar.gz" -C "$T/ghstage" "gh_${GV}_linux_amd64"
LSUM="$(sha256sum "$T/ghdist/v$GV/gh_${GV}_linux_amd64.tar.gz" | awk '{print $1}')"
printf '%s  gh_%s_linux_amd64.tar.gz\n' "$LSUM" "$GV" > "$T/ghdist/v$GV/gh_${GV}_checksums.txt"
expect_fail "gh: bin/gh is a symlink" "not a regular file" gh_run "$LSUM"
rm -rf "$T/ghstage"; mkdir -p "$T/ghstage/gh_${GV}_linux_amd64/share"; : > "$T/ghstage/gh_${GV}_linux_amd64/share/x"
tar -czf "$T/ghdist/v$GV/gh_${GV}_linux_amd64.tar.gz" -C "$T/ghstage" "gh_${GV}_linux_amd64"
LSUM="$(sha256sum "$T/ghdist/v$GV/gh_${GV}_linux_amd64.tar.gz" | awk '{print $1}')"
printf '%s  gh_%s_linux_amd64.tar.gz\n' "$LSUM" "$GV" > "$T/ghdist/v$GV/gh_${GV}_checksums.txt"
expect_fail "gh: no bin/gh in the tarball" "has no gh_${GV}_linux_amd64/bin/gh" gh_run "$LSUM"
# Input validation and transport.
expect_fail "gh: bad version" "bad gh version" bash "$SCRIPT" gh "v$GV" amd64 "$GSUM" "$T/o"
expect_fail "gh: bad arch" "bad gh arch" bash "$SCRIPT" gh "$GV" x64 "$GSUM" "$T/o"
expect_fail "gh: short sha" "64 hex" bash "$SCRIPT" gh "$GV" amd64 abc "$T/o"
expect_fail "gh: plain http refused" "refusing non-HTTPS" \
	env SDRR_GH_DIST="http://gh.example" bash "$SCRIPT" gh "$GV" amd64 "$GSUM" "$T/o"
expect_fail "gh: usage" "usage" bash "$SCRIPT" gh "$GV" amd64

# --- apt keys: only the exact pinned key becomes a keyring.
akey() { bash "$SCRIPT" aptkey "$1" "$2" "$T/apt/out.gpg"; }
rm -rf "$T/apt"
expect_ok   "aptkey: pinned key" akey "$T/release.asc" "$T/release.fpr"
# The keyring written is binary, holds the pinned key and nothing else.
if [ -s "$T/apt/out.gpg" ] && ! grep -q 'BEGIN PGP' "$T/apt/out.gpg" \
	&& [ "$(gpg --show-keys --with-colons "$T/apt/out.gpg" 2>/dev/null | awk -F: '/^pub:/{p=1;next} /^fpr:/&&p{print $10;p=0}')" = "$(cat "$T/release.fpr")" ]; then ok
else bad "aptkey: keyring isn't exactly the pinned key"; fi
rm -rf "$T/apt"
expect_fail "aptkey: other key" "is not the pinned" akey "$T/rogue.asc" "$T/release.fpr"
[ ! -e "$T/apt/out.gpg" ] && ok || bad "aptkey: wrote a keyring for the wrong key"
expect_fail "aptkey: extra key in the file" "exactly one primary key, found 2" akey "$T/both.asc" "$T/release.fpr"
printf 'not a key\n' > "$T/junk.asc"
expect_fail "aptkey: not a key" "apt key" akey "$T/junk.asc" "$T/release.fpr"
expect_fail "aptkey: missing key file" "missing" akey "$T/nope.asc" "$T/release.fpr"
printf 'abc\n' > "$T/short.fpr"
expect_fail "aptkey: malformed pin" "40 upper-case hex" akey "$T/release.asc" "$T/short.fpr"
# An expired key with the right fingerprint is still refused.
EXP_HOME="$T/gpg-expired"; mkdir -m 700 "$EXP_HOME"
gpg --homedir "$EXP_HOME" --batch --quiet --passphrase '' --faked-system-time 20200101T000000 \
	--quick-gen-key "expired <expired@test.invalid>" ed25519 sign 2020-01-02 2>/dev/null
gpg --homedir "$EXP_HOME" --batch --armor --export > "$T/expired.asc"
gpg --homedir "$EXP_HOME" --with-colons --list-keys 2>/dev/null | awk -F: '/^fpr/{print $10; exit}' > "$T/expired.fpr"
expect_fail "aptkey: expired key" "expired or revoked" akey "$T/expired.asc" "$T/expired.fpr"
expect_fail "aptkey: usage" "usage" bash "$SCRIPT" aptkey "$T/release.asc"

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
check_keyring "$HERE/keys/wp-cli-release-key.asc" "$HERE/keys/wp-cli-release-key.fingerprint"
check_keyring "$HERE/keys/ondrej-php-ppa-key.asc" "$HERE/keys/ondrej-php-ppa-key.fingerprint"
# The committed PPA key passes the same check the build runs.
rm -rf "$T/apt"
expect_ok "aptkey: committed PPA key" akey "$HERE/keys/ondrej-php-ppa-key.asc" "$HERE/keys/ondrej-php-ppa-key.fingerprint"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
