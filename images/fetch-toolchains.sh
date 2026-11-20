#!/usr/bin/env bash
# Download and verify the toolchains baked into the rack image flavors.
#
# Runs in the `fetch` stage of images/flavors.Dockerfile, which has network
# but nothing the jobs will ever see: only verified files are copied out of it.
# Every download is checked twice before it's unpacked (THREAT-MODEL "Supply
# chain"; SECURITY.md):
#
#   Node.js   SHASUMS256.txt must carry a valid detached signature (.sig) from
#             a key in the pinned keyring AND that key's fingerprint must be
#             in the pinned fingerprint list (images/keys/). Then the tarball's
#             SHA-256 must match both the signed SHASUMS line and the value
#             pinned in the Dockerfile.
#   Composer  composer.phar must carry a valid .asc signature from the pinned
#             Composer release key (fingerprint pinned), and its SHA-256 must
#             match the pinned value.
#   wp-cli    wp-cli-<v>.phar must carry a valid .asc signature from the pinned
#             WP-CLI release key (fingerprint pinned), its SHA-512 must match
#             the release's published .sha512, and its SHA-256 must match the
#             pinned value.
#   gh        (GitHub CLI) the release tarball's SHA-256 must match both its
#             one line in the release's gh_<v>_checksums.txt AND the value
#             pinned in the Dockerfile. That checksums file isn't signed, so
#             the pin is the trust anchor. A person checks the release's
#             Sigstore build attestation (`gh attestation verify <tarball>
#             --repo cli/cli`) when the pin moves; the build doesn't. Only
#             bin/gh is installed.
#   apt key   (no download) a committed apt signing key must hold exactly one
#             primary key, with exactly the pinned fingerprint, not expired or
#             revoked; only then is it written out as the apt keyring.
#
# Usage (sourced or executed):
#   fetch-toolchains.sh node     <version> <arch> <sha256> <keyring.asc> <fingerprints> <dest>
#   fetch-toolchains.sh composer <version> <sha256> <keyring.asc> <fingerprint-file> <dest-file>
#   fetch-toolchains.sh wpcli    <version> <sha256> <keyring.asc> <fingerprint-file> <dest-file>
#   fetch-toolchains.sh gh       <version> <amd64|arm64> <sha256> <dest-file>
#   fetch-toolchains.sh aptkey   <key.asc> <fingerprint-file> <dest-keyring.gpg>
#
# Download bases can be overridden for tests (file:// URLs work with curl):
#   SDRR_NODE_DIST      default https://nodejs.org/dist
#   SDRR_COMPOSER_DIST  default https://getcomposer.org/download
#   SDRR_WPCLI_DIST     default https://github.com/wp-cli/wp-cli/releases/download
#   SDRR_GH_DIST        default https://github.com/cli/cli/releases/download

set -euo pipefail
shopt -s inherit_errexit

NODE_DIST="${SDRR_NODE_DIST:-https://nodejs.org/dist}"
COMPOSER_DIST="${SDRR_COMPOSER_DIST:-https://getcomposer.org/download}"
WPCLI_DIST="${SDRR_WPCLI_DIST:-https://github.com/wp-cli/wp-cli/releases/download}"
GH_DIST="${SDRR_GH_DIST:-https://github.com/cli/cli/releases/download}"

die() { printf 'fetch-toolchains: %s\n' "$*" >&2; exit 1; }

# HTTPS only (also on redirects) for real downloads; file:// only when a test
# overrides the base URL.
fetch() {
	local url="$1" out="$2"
	case "$url" in
		https://*) curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 -o "$out" "$url" ;;
		file://*) curl -fsSL -o "$out" "$url" ;;
		*) die "refusing non-HTTPS URL: $url" ;;
	esac
}

# Verify a detached signature and print the PRIMARY key fingerprint that made
# it. gpgv's machine-readable status line is
#   [GNUPG:] VALIDSIG <sig-fpr> <date> <ts> <exp> <ver> <res> <pk-algo> <hash> <class> <primary-fpr>
# Field 11 (the primary key) is what the pinned list holds, since releasers
# often sign with a subkey.
verified_signer() {
	local keyring="$1" sig="$2" data="$3" home status
	home="$(mktemp -d)"
	# gpgv only reads keyrings in binary form.
	gpg --homedir "$home" --batch --quiet --dearmor < "$keyring" > "$home/kr.gpg" 2>/dev/null \
		|| { rm -rf "$home"; die "cannot read keyring $keyring"; }
	if ! status="$(gpgv --homedir "$home" --keyring "$home/kr.gpg" --status-fd 1 "$sig" "$data" 2>/dev/null)"; then
		rm -rf "$home"
		die "BAD or unverifiable signature on $(basename "$data")"
	fi
	rm -rf "$home"
	printf '%s\n' "$status" | awk '$2 == "VALIDSIG" { print $12; exit }'
}

# The signer must be in the pinned list (one fingerprint per line).
require_pinned() {
	local fpr="$1" list="$2"
	[ -n "$fpr" ] || die "signature carried no key fingerprint"
	grep -qxF "$fpr" "$list" || die "signer $fpr is not in the pinned list $list"
}

sha256_of() { sha256sum "$1" | awk '{print $1}'; }

fetch_node() {
	local version="$1" arch="$2" want="$3" keyring="$4" fprs="$5" dest="$6"
	local work file line listed signer
	[[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad Node version '$version'"
	[[ "$arch" =~ ^(x64|arm64)$ ]] || die "bad arch '$arch'"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "pinned sha256 must be 64 hex chars"
	work="$(mktemp -d)"
	file="node-${version}-linux-${arch}.tar.xz"
	fetch "$NODE_DIST/$version/SHASUMS256.txt" "$work/SHASUMS256.txt"
	fetch "$NODE_DIST/$version/SHASUMS256.txt.sig" "$work/SHASUMS256.txt.sig"
	signer="$(verified_signer "$keyring" "$work/SHASUMS256.txt.sig" "$work/SHASUMS256.txt")"
	require_pinned "$signer" "$fprs"
	# Exactly one line for this file in the signed list.
	line="$(awk -v f="$file" '$2 == f' "$work/SHASUMS256.txt")"
	[ "$(printf '%s\n' "$line" | grep -c .)" = 1 ] || die "$file not listed exactly once in SHASUMS256.txt"
	listed="${line%% *}"
	[ "$listed" = "$want" ] || die "pinned sha256 for $file doesn't match the signed SHASUMS256.txt"
	fetch "$NODE_DIST/$version/$file" "$work/$file"
	[ "$(sha256_of "$work/$file")" = "$want" ] || die "sha256 mismatch for $file"
	mkdir -p "$dest"
	tar -xJf "$work/$file" -C "$dest" --strip-components=1 --no-same-owner
	rm -rf "$work"
	echo "node $version verified (signed by $signer) -> $dest"
}

fetch_composer() {
	local version="$1" want="$2" keyring="$3" fprfile="$4" dest="$5"
	local work signer
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad Composer version '$version'"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "pinned sha256 must be 64 hex chars"
	work="$(mktemp -d)"
	fetch "$COMPOSER_DIST/$version/composer.phar" "$work/composer.phar"
	fetch "$COMPOSER_DIST/$version/composer.phar.asc" "$work/composer.phar.asc"
	signer="$(verified_signer "$keyring" "$work/composer.phar.asc" "$work/composer.phar")"
	require_pinned "$signer" "$fprfile"
	[ "$(sha256_of "$work/composer.phar")" = "$want" ] || die "sha256 mismatch for composer.phar $version"
	install -D -m 0755 "$work/composer.phar" "$dest"
	rm -rf "$work"
	echo "composer $version verified (signed by $signer) -> $dest"
}

# wp-cli from its GitHub release: <v>/wp-cli-<v>.phar plus .asc and .sha512.
fetch_wpcli() {
	local version="$1" want="$2" keyring="$3" fprfile="$4" dest="$5"
	local work signer file published
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad wp-cli version '$version'"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "pinned sha256 must be 64 hex chars"
	work="$(mktemp -d)"
	file="wp-cli-$version.phar"
	fetch "$WPCLI_DIST/v$version/$file" "$work/$file"
	fetch "$WPCLI_DIST/v$version/$file.asc" "$work/$file.asc"
	fetch "$WPCLI_DIST/v$version/$file.sha512" "$work/$file.sha512"
	signer="$(verified_signer "$keyring" "$work/$file.asc" "$work/$file")"
	require_pinned "$signer" "$fprfile"
	# The .sha512 file holds just the hex digest (optionally followed by a name).
	published="$(awk 'NR == 1 { print $1 }' "$work/$file.sha512")"
	[[ "$published" =~ ^[0-9a-f]{128}$ ]] || die "published $file.sha512 is not a SHA-512 digest"
	[ "$(sha512sum "$work/$file" | awk '{print $1}')" = "$published" ] || die "sha512 mismatch for $file (published .sha512)"
	[ "$(sha256_of "$work/$file")" = "$want" ] || die "sha256 mismatch for $file"
	install -D -m 0755 "$work/$file" "$dest"
	rm -rf "$work"
	echo "wp-cli $version verified (signed by $signer) -> $dest"
}

# GitHub CLI from its GitHub release: v<v>/gh_<v>_linux_<arch>.tar.gz plus
# v<v>/gh_<v>_checksums.txt. A static Go binary: only bin/gh is installed.
fetch_gh() {
	local version="$1" arch="$2" want="$3" dest="$4"
	local work file top line listed
	[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "bad gh version '$version'"
	[[ "$arch" =~ ^(amd64|arm64)$ ]] || die "bad gh arch '$arch' (amd64 or arm64)"
	[[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "pinned sha256 must be 64 hex chars"
	work="$(mktemp -d)"
	top="gh_${version}_linux_${arch}"
	file="$top.tar.gz"
	fetch "$GH_DIST/v$version/gh_${version}_checksums.txt" "$work/checksums.txt"
	# Exactly one line for this file in the published list, agreeing with the pin.
	line="$(awk -v f="$file" '$2 == f' "$work/checksums.txt")"
	[ "$(printf '%s\n' "$line" | grep -c .)" = 1 ] || die "$file not listed exactly once in gh_${version}_checksums.txt"
	listed="${line%% *}"
	[ "$listed" = "$want" ] || die "pinned sha256 for $file doesn't match the published gh_${version}_checksums.txt"
	fetch "$GH_DIST/v$version/$file" "$work/$file"
	[ "$(sha256_of "$work/$file")" = "$want" ] || die "sha256 mismatch for $file"
	# Only the one member we need is unpacked; the rest of the archive is ignored.
	tar -xzf "$work/$file" -C "$work" --no-same-owner "$top/bin/gh" 2>/dev/null || die "$file has no $top/bin/gh"
	{ [ -f "$work/$top/bin/gh" ] && [ ! -L "$work/$top/bin/gh" ]; } || die "$top/bin/gh is not a regular file"
	install -D -m 0755 "$work/$top/bin/gh" "$dest"
	rm -rf "$work"
	echo "gh $version verified (pinned sha256 = published checksum) -> $dest"
}

# A committed apt signing key -> a binary keyring for `Signed-By:`, only if it
# is exactly the pinned key. Nothing is downloaded: the key file is in the repo.
apt_key() {
	local asc="$1" fprfile="$2" dest="$3" want home listing pubs fpr validity
	[ -r "$asc" ] || die "apt key $asc missing"
	[ -r "$fprfile" ] || die "fingerprint file $fprfile missing"
	want="$(tr -d ' \n' < "$fprfile")"
	[[ "$want" =~ ^[0-9A-F]{40}$ ]] || die "pinned fingerprint in $fprfile must be 40 upper-case hex chars"
	home="$(mktemp -d)"
	gpg --homedir "$home" --batch --quiet --import "$asc" 2>/dev/null || { rm -rf "$home"; die "cannot read apt key $asc"; }
	listing="$(gpg --homedir "$home" --batch --with-colons --list-keys 2>/dev/null)"
	pubs="$(printf '%s\n' "$listing" | grep -c '^pub:' || true)"
	[ "$pubs" = 1 ] || { rm -rf "$home"; die "apt key $asc must hold exactly one primary key, found $pubs"; }
	# The fpr line right after pub is the primary key's.
	fpr="$(printf '%s\n' "$listing" | awk -F: '/^pub:/ { p = 1; next } /^fpr:/ && p { print $10; exit }')"
	validity="$(printf '%s\n' "$listing" | awk -F: '/^pub:/ { print $2; exit }')"
	[ "$fpr" = "$want" ] || { rm -rf "$home"; die "apt key fingerprint $fpr is not the pinned $want"; }
	case "$validity" in e|r) rm -rf "$home"; die "apt key $want is expired or revoked ($validity)" ;; esac
	mkdir -p "$(dirname "$dest")"
	gpg --homedir "$home" --batch --export "$want" > "$dest"
	rm -rf "$home"
	[ -s "$dest" ] || die "could not write keyring $dest"
	chmod 0644 "$dest"
	echo "apt key $want verified -> $dest"
}

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		node) [ "$#" = 6 ] || die "usage: node <version> <arch> <sha256> <keyring> <fingerprints> <dest>"; fetch_node "$@" ;;
		composer) [ "$#" = 5 ] || die "usage: composer <version> <sha256> <keyring> <fingerprint-file> <dest-file>"; fetch_composer "$@" ;;
		wpcli) [ "$#" = 5 ] || die "usage: wpcli <version> <sha256> <keyring> <fingerprint-file> <dest-file>"; fetch_wpcli "$@" ;;
		gh) [ "$#" = 4 ] || die "usage: gh <version> <amd64|arm64> <sha256> <dest-file>"; fetch_gh "$@" ;;
		aptkey) [ "$#" = 3 ] || die "usage: aptkey <key.asc> <fingerprint-file> <dest-keyring.gpg>"; apt_key "$@" ;;
		*) die "usage: fetch-toolchains.sh node|composer|wpcli|gh|aptkey ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
