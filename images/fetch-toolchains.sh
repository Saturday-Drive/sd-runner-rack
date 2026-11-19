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
#
# Usage (sourced or executed):
#   fetch-toolchains.sh node     <version> <arch> <sha256> <keyring.asc> <fingerprints> <dest>
#   fetch-toolchains.sh composer <version> <sha256> <keyring.asc> <fingerprint-file> <dest-file>
#
# Download bases can be overridden for tests (file:// URLs work with curl):
#   SDRR_NODE_DIST      default https://nodejs.org/dist
#   SDRR_COMPOSER_DIST  default https://getcomposer.org/download

set -euo pipefail
shopt -s inherit_errexit

NODE_DIST="${SDRR_NODE_DIST:-https://nodejs.org/dist}"
COMPOSER_DIST="${SDRR_COMPOSER_DIST:-https://getcomposer.org/download}"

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

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		node) [ "$#" = 6 ] || die "usage: node <version> <arch> <sha256> <keyring> <fingerprints> <dest>"; fetch_node "$@" ;;
		composer) [ "$#" = 5 ] || die "usage: composer <version> <sha256> <keyring> <fingerprint-file> <dest-file>"; fetch_composer "$@" ;;
		*) die "usage: fetch-toolchains.sh node|composer ..." ;;
	esac
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
