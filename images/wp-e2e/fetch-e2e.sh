#!/usr/bin/env bash
# Download and verify the browser-test binaries baked into the wp-e2e flavor
# (docs/WP-TESTING.md 2.5). Runs in the `fetch-e2e` stage of
# images/flavors.Dockerfile, which has network but nothing a job ever sees:
# only the verified, unpacked trees are copied out of it.
#
# Neither upstream signs these archives, so OUR SHA-256 (pinned in the
# Dockerfile) is the control, as for WordPress core (images/wp/versions.txt).
# Each is also checked against the digest its own server publishes, which
# catches a corrupt or swapped file at the origin, not a malicious origin:
#
#   cypress  cdn.cypress.io/desktop/<v>/linux-x64/cypress.zip. The CDN sends
#            the SHA-512 of the zip as `x-amz-meta-checksum` (what Cypress's
#            own installer checks); it must equal our pinned SHA-512, and the
#            download must match both that and our pinned SHA-256. The zip's
#            Cypress/resources/app/package.json must say version <v>.
#   chrome   Chrome for Testing, storage.googleapis.com/chrome-for-testing-
#            public/<v>/linux64/chrome-linux64.zip. Google Cloud Storage sends
#            the object's MD5 as `x-goog-hash: md5=<base64>`; the download must
#            match it and our pinned SHA-256. The setuid sandbox helper
#            (chrome_sandbox) is deleted: nothing in a rack image is setuid,
#            and the job container is the sandbox.
#
# Before unpacking, every archive member must be a plain file or directory
# under the one expected top directory: no symlinks, no absolute paths, no
# `.` or `..` components, no control characters.
#
# Usage:
#   fetch-e2e.sh cypress <version> <sha256> <sha512> <dest-cache-dir>
#       unpacks to <dest-cache-dir>/<version>/Cypress (CYPRESS_CACHE_FOLDER layout)
#   fetch-e2e.sh chrome  <version> <sha256> <dest-dir>
#       unpacks to <dest-dir>/chrome-linux64
#
# Download bases can be overridden for tests (file:// URLs; the "published"
# headers then come from <file>.headers, which a test writes):
#   SDRR_CYPRESS_DIST  default https://cdn.cypress.io/desktop
#   SDRR_CFT_DIST      default https://storage.googleapis.com/chrome-for-testing-public
# Tested by images/test-fetch-e2e.sh (offline, a refusal per check).
set -euo pipefail
shopt -s inherit_errexit

CYPRESS_DIST="${SDRR_CYPRESS_DIST:-https://cdn.cypress.io/desktop}"
CFT_DIST="${SDRR_CFT_DIST:-https://storage.googleapis.com/chrome-for-testing-public}"

die() { printf 'fetch-e2e: %s\n' "$*" >&2; exit 1; }

# One temp dir per run, removed on exit (a RETURN trap would outlive its function).
TMPS=()
new_tmp() { tmp="$(mktemp -d)"; TMPS+=("$tmp"); }   # sets the caller's local $tmp
cleanup() { local d; for d in "${TMPS[@]}"; do rm -rf "$d"; done; }
trap cleanup EXIT

# fetch <url> <out> <headers-out>: HTTPS only (redirects too); file:// only
# when a test overrides the base, with the headers read from <file>.headers.
fetch() {
	local url="$1" out="$2" hdr="$3"
	case "$url" in
		https://*) curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 -D "$hdr" -o "$out" "$url" ;;
		file://*)
			curl -fsSL -o "$out" "$url"
			if [ -f "${url#file://}.headers" ]; then cp "${url#file://}.headers" "$hdr"; else : > "$hdr"; fi ;;
		*) die "refusing non-HTTPS URL: $url" ;;
	esac
}

# header <file> <name>: the value(s) of one response header, last response
# only (curl -D writes every redirect hop), lower-cased names, CR stripped.
header() {
	awk -v want="$(printf '%s' "$2" | tr 'A-Z' 'a-z')" '
		/^HTTP\// { n = 0; delete v; next }
		{ sub(/\r$/, ""); i = index($0, ":"); if (!i) next
		  k = tolower(substr($0, 1, i - 1)); val = substr($0, i + 1); sub(/^[ \t]+/, "", val)
		  if (k == want) v[n++] = val }
		END { for (j = 0; j < n; j++) print v[j] }' "$1"
}

check_hex() { # <name> <value> <length>
	[[ "$2" =~ ^[0-9a-f]+$ ]] && [ "${#2}" = "$3" ] || die "$1 must be $3 lower-case hex characters, got '$2'"
}

check_version() { # <name> <value>
	[[ "$2" =~ ^[0-9]+(\.[0-9]+){2,3}$ ]] || die "$1 version '$2' isn't a plain dotted version"
}

# check_members <zip> <top-dir>: every member a plain file or directory under
# <top-dir>/, nothing that could land outside the destination.
check_members() {
	local zip="$1" top="$2" bad
	# Unix mode column: '-' file, 'd' directory; anything else ('l' link, ...) is refused.
	bad="$(zipinfo "$zip" | awk 'NR > 1 && $1 ~ /^[a-z?-][r-][w-]/ && $1 !~ /^[-d]/ { print $NF }' | head -n 3)"
	[ -z "$bad" ] || die "$(basename "$zip"): not a plain file or directory: $bad"
	bad="$(zipinfo -1 "$zip" | awk -v top="$top/" '
		{ if (index($0, top) != 1 && $0 != substr(top, 1, length(top) - 1)) { print "outside " top ": " $0; exit }
		  if ($0 ~ /[[:cntrl:]]/) { print "control character in a name"; exit }
		  n = split($0, part, "/")
		  for (i = 1; i <= n; i++) if (part[i] == "." || part[i] == "..") { print "dot component: " $0; exit } }')"
	[ -z "$bad" ] || die "$(basename "$zip"): $bad"
}

cmd_cypress() {
	[ "$#" = 4 ] || die "usage: cypress <version> <sha256> <sha512> <dest-cache-dir>"
	local v="$1" sha256="$2" sha512="$3" dest="$4" tmp published got
	check_version cypress "$v"; check_hex "cypress sha256" "$sha256" 64; check_hex "cypress sha512" "$sha512" 128
	[ ! -e "$dest/$v" ] || die "$dest/$v already exists"
	new_tmp
	fetch "$CYPRESS_DIST/$v/linux-x64/cypress.zip" "$tmp/cypress.zip" "$tmp/headers"
	published="$(header "$tmp/headers" x-amz-meta-checksum | tr 'A-F' 'a-f')"
	[ -n "$published" ] || die "cypress $v: the server published no x-amz-meta-checksum"
	[ "$published" = "$sha512" ] || die "cypress $v: published SHA-512 $published is not the pinned $sha512"
	got="$(sha512sum "$tmp/cypress.zip" | cut -d' ' -f1)"
	[ "$got" = "$sha512" ] || die "cypress $v: SHA-512 mismatch (got $got)"
	got="$(sha256sum "$tmp/cypress.zip" | cut -d' ' -f1)"
	[ "$got" = "$sha256" ] || die "cypress $v: SHA-256 mismatch (got $got, pinned $sha256)"
	check_members "$tmp/cypress.zip" Cypress
	mkdir -p "$dest/$v"
	unzip -q "$tmp/cypress.zip" -d "$dest/$v"
	# Electron's setuid sandbox helper: never setuid here (see chrome below).
	rm -f "$dest/$v/Cypress/chrome-sandbox"
	got="$(jq -r .version "$dest/$v/Cypress/resources/app/package.json")"
	[ "$got" = "$v" ] || { rm -rf "${dest:?}/$v"; die "cypress zip says version '$got', not $v"; }
	echo "fetch-e2e: cypress $v verified (sha256 $sha256, published sha512 matches)" >&2
}

cmd_chrome() {
	[ "$#" = 3 ] || die "usage: chrome <version> <sha256> <dest-dir>"
	local v="$1" sha256="$2" dest="$3" tmp published got
	check_version chrome "$v"; check_hex "chrome sha256" "$sha256" 64
	[ ! -e "$dest/chrome-linux64" ] || die "$dest/chrome-linux64 already exists"
	new_tmp
	fetch "$CFT_DIST/$v/linux64/chrome-linux64.zip" "$tmp/chrome.zip" "$tmp/headers"
	published="$(header "$tmp/headers" x-goog-hash | sed -n 's/^md5=//p' | head -n 1)"
	[ -n "$published" ] || die "chrome $v: the server published no x-goog-hash md5"
	# GCS sends the raw digest in base64: hex -> bytes -> base64.
	got="$(md5sum "$tmp/chrome.zip" | cut -d' ' -f1)"
	got="$(printf "$(printf '%s' "$got" | sed 's/../\\x&/g')" | base64)"
	[ "$got" = "$published" ] || die "chrome $v: MD5 $got doesn't match the published $published"
	got="$(sha256sum "$tmp/chrome.zip" | cut -d' ' -f1)"
	[ "$got" = "$sha256" ] || die "chrome $v: SHA-256 mismatch (got $got, pinned $sha256)"
	check_members "$tmp/chrome.zip" chrome-linux64
	mkdir -p "$dest"
	unzip -q "$tmp/chrome.zip" -d "$dest"
	[ -f "$dest/chrome-linux64/chrome" ] || die "chrome $v: no chrome-linux64/chrome in the zip"
	rm -f "$dest/chrome-linux64/chrome_sandbox"
	echo "fetch-e2e: chrome for testing $v verified (sha256 $sha256, published md5 matches)" >&2
}

main() {
	local cmd="${1:-}"; shift || true
	case "$cmd" in
		cypress) cmd_cypress "$@" ;;
		chrome) cmd_chrome "$@" ;;
		*) die "usage: fetch-e2e.sh cypress <version> <sha256> <sha512> <dest> | chrome <version> <sha256> <dest>" ;;
	esac
}

# Sourced by the tests for header(); run otherwise.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
