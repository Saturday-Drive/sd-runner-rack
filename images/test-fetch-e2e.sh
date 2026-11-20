#!/usr/bin/env bash
# Offline tests for images/wp-e2e/fetch-e2e.sh (no network: file:// URLs,
# fixture zips made here, the "published" response headers written next to
# them). Each refusal path is proven to refuse.
# Run: bash images/test-fetch-e2e.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/wp-e2e/fetch-e2e.sh"
command -v zip >/dev/null 2>&1 || { echo "zip missing: can't make the fixtures"; exit 1; }
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
BASE="$(disk_scratch)" || BASE="${TMPDIR:-/tmp}"
T="$(mktemp -d -p "$BASE")"
trap 'chmod -R u+w "$T"; rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -qF -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }
sha256() { sha256sum "$1" | cut -d' ' -f1; }
sha512() { sha512sum "$1" | cut -d' ' -f1; }
md5b64() { local h; h="$(md5sum "$1" | cut -d' ' -f1)"; printf "$(printf '%s' "$h" | sed 's/../\\x&/g')" | base64; }

# --- a fake Cypress release: cdn.cypress.io/desktop/<v>/linux-x64/cypress.zip
V=9.9.9
mk_cypress() { # <dist dir> <version inside the zip> [extra setup...]
	local dist="$1" inner="$2" st="$T/st-cy"; rm -rf "$st" "$dist"; mkdir -p "$st/Cypress/resources/app" "$dist/$V/linux-x64"
	printf '{"name":"cypress","version":"%s"}\n' "$inner" > "$st/Cypress/resources/app/package.json"
	printf '#!/bin/sh\necho fake-cypress\n' > "$st/Cypress/Cypress"; chmod 755 "$st/Cypress/Cypress"
	echo setuid-helper > "$st/Cypress/chrome-sandbox"
	(cd "$st" && zip -qr "$dist/$V/linux-x64/cypress.zip" Cypress)
}
headers_cy() { # <zip> <sha512 to publish>: two hops (a redirect), CRLF, odd case
	printf 'HTTP/2 302\r\nlocation: https://cdn.example/x\r\nx-amz-meta-checksum: %s\r\n\r\nHTTP/2 200\r\nX-Amz-Meta-Checksum: %s\r\n\r\n' "$(printf '0%.0s' {1..128})" "$2" > "$1.headers"
}
CY="$T/dist-cy"; mk_cypress "$CY" "$V"; Z="$CY/$V/linux-x64/cypress.zip"; headers_cy "$Z" "$(sha512 "$Z")"
S256="$(sha256 "$Z")" S512="$(sha512 "$Z")"
cy() { SDRR_CYPRESS_DIST="file://$CY" bash "$SCRIPT" cypress "$@"; }

expect_ok "cypress: good release" cy "$V" "$S256" "$S512" "$T/cache1"
[ -x "$T/cache1/$V/Cypress/Cypress" ] && ok || bad "cypress: not unpacked into <cache>/<version>/Cypress"
[ ! -e "$T/cache1/$V/Cypress/chrome-sandbox" ] && ok || bad "cypress: the setuid sandbox helper was kept"
expect_fail "cypress: dest exists" "already exists" cy "$V" "$S256" "$S512" "$T/cache1"
expect_fail "cypress: wrong sha256 pin" "SHA-256 mismatch" cy "$V" "$(printf 'a%.0s' {1..64})" "$S512" "$T/c2"
expect_fail "cypress: sha512 pin isn't what the server publishes" "is not the pinned" cy "$V" "$S256" "$(printf 'b%.0s' {1..128})" "$T/c2"
[ ! -e "$T/c2" ] && ok || bad "cypress: refused, but unpacked something"
# Swapped file, headers say the pin: the download itself must match.
headers_cy "$Z" "$(printf 'c%.0s' {1..128})"
expect_fail "cypress: download doesn't match the published sha512" "SHA-512 mismatch" cy "$V" "$S256" "$(printf 'c%.0s' {1..128})" "$T/c2"
rm -f "$Z.headers"
expect_fail "cypress: no published checksum" "published no x-amz-meta-checksum" cy "$V" "$S256" "$S512" "$T/c2"
# Version inside the zip differs from the one asked for.
mk_cypress "$CY" 9.9.8; headers_cy "$Z" "$(sha512 "$Z")"
expect_fail "cypress: zip says another version" "says version '9.9.8', not $V" cy "$V" "$(sha256 "$Z")" "$(sha512 "$Z")" "$T/c3"
[ ! -e "$T/c3/$V" ] && ok || bad "cypress: wrong version left unpacked"
# A symlink member is refused before anything is unpacked.
mk_cypress "$CY" "$V"; (cd "$T/st-cy" && ln -s /etc/passwd Cypress/link && rm -f "$Z" && zip -qry "$Z" Cypress); headers_cy "$Z" "$(sha512 "$Z")"
expect_fail "cypress: symlink member" "not a plain file or directory" cy "$V" "$(sha256 "$Z")" "$(sha512 "$Z")" "$T/c4"
[ ! -e "$T/c4" ] && ok || bad "cypress: symlink zip unpacked"
# A member outside the top directory.
mk_cypress "$CY" "$V"; mkdir -p "$T/st-cy/Other"; echo x > "$T/st-cy/Other/x"; (cd "$T/st-cy" && zip -qr "$Z" Other); headers_cy "$Z" "$(sha512 "$Z")"
expect_fail "cypress: member outside Cypress/" "outside Cypress/" cy "$V" "$(sha256 "$Z")" "$(sha512 "$Z")" "$T/c5"
expect_fail "cypress: malformed version" "isn't a plain dotted version" cy "9.9.9;id" "$S256" "$S512" "$T/c6"
expect_fail "cypress: short sha256" "must be 64 lower-case hex" cy "$V" abc "$S512" "$T/c6"
expect_fail "cypress: upper-case sha512" "must be 128 lower-case hex" cy "$V" "$S256" "$(printf 'A%.0s' {1..128})" "$T/c6"
expect_fail "cypress: plain http refused" "refusing non-HTTPS URL" env SDRR_CYPRESS_DIST=http://cdn.example bash "$SCRIPT" cypress "$V" "$S256" "$S512" "$T/c6"

# --- check_members on listings a zip tool won't write (. and .. components, control characters)
fake_members() { # <listing> -> runs check_members against a zipinfo that prints it
	( . "$SCRIPT"; zipinfo() { if [ "$1" = -1 ]; then printf '%s\n' "$LISTING"; else printf 'Archive:  x\n'; fi; }; LISTING="$1" check_members /x.zip Top ) 2>&1
}
out="$(fake_members $'Top/\nTop/a\nTop/../etc/passwd')"; [[ "$out" == *"dot component"* ]] && ok || bad "check_members: .. not refused: $out"
out="$(fake_members $'Top/\nTop/./a')"; [[ "$out" == *"dot component"* ]] && ok || bad "check_members: . not refused: $out"
out="$(fake_members $'Top/\n/etc/x')"; [[ "$out" == *"outside Top/"* ]] && ok || bad "check_members: absolute path not refused: $out"
out="$(fake_members $'Top/\nTopper/x')"; [[ "$out" == *"outside Top/"* ]] && ok || bad "check_members: a sibling prefix passed: $out"
out="$(fake_members "Top/a$(printf '\033')b")"; [[ "$out" == *"control character"* ]] && ok || bad "check_members: control character not refused: $out"
out="$(fake_members $'Top/\nTop/a/b.txt')"; [ -z "$out" ] && ok || bad "check_members: a clean listing refused: $out"

# --- header(): last response only, case-insensitive, CR stripped
printf 'HTTP/1.1 301\r\nX-Goog-Hash: md5=old\r\n\r\nHTTP/2 200\r\nx-goog-hash: crc32c=abc\r\nX-GOOG-HASH: md5=new==\r\n' > "$T/h"
[ "$( . "$SCRIPT"; header "$T/h" x-goog-hash | tr '\n' '|')" = "crc32c=abc|md5=new==|" ] && ok || bad "header(): $( . "$SCRIPT"; header "$T/h" x-goog-hash)"

# --- a fake Chrome for Testing release: <base>/<v>/linux64/chrome-linux64.zip
CV=1.2.3.4
mk_chrome() { # <dist dir> [no-binary]
	local dist="$1" st="$T/st-ch"; rm -rf "$st" "$dist"; mkdir -p "$st/chrome-linux64" "$dist/$CV/linux64"
	[ "${2:-}" = no-binary ] || { printf '#!/bin/sh\necho fake-chrome\n' > "$st/chrome-linux64/chrome"; chmod 755 "$st/chrome-linux64/chrome"; }
	echo setuid-helper > "$st/chrome-linux64/chrome_sandbox"; echo dep > "$st/chrome-linux64/deb.deps"
	(cd "$st" && zip -qr "$dist/$CV/linux64/chrome-linux64.zip" chrome-linux64)
}
headers_ch() { printf 'HTTP/2 200\r\nx-goog-hash: crc32c=AAAA==\r\nx-goog-hash: md5=%s\r\n\r\n' "$2" > "$1.headers"; }
CH="$T/dist-ch"; mk_chrome "$CH"; ZC="$CH/$CV/linux64/chrome-linux64.zip"; headers_ch "$ZC" "$(md5b64 "$ZC")"
ch() { SDRR_CFT_DIST="file://$CH" bash "$SCRIPT" chrome "$@"; }
expect_ok "chrome: good release" ch "$CV" "$(sha256 "$ZC")" "$T/ch1"
[ -x "$T/ch1/chrome-linux64/chrome" ] && ok || bad "chrome: not unpacked"
[ ! -e "$T/ch1/chrome-linux64/chrome_sandbox" ] && ok || bad "chrome: the setuid sandbox helper was kept"
expect_fail "chrome: dest exists" "already exists" ch "$CV" "$(sha256 "$ZC")" "$T/ch1"
expect_fail "chrome: wrong sha256 pin" "SHA-256 mismatch" ch "$CV" "$(printf 'd%.0s' {1..64})" "$T/ch2"
headers_ch "$ZC" "xmTYpjL3Of9XM+V8v3+UHw=="
expect_fail "chrome: download doesn't match the published md5" "doesn't match the published" ch "$CV" "$(sha256 "$ZC")" "$T/ch2"
printf 'HTTP/2 200\r\nx-goog-hash: crc32c=AAAA==\r\n' > "$ZC.headers"
expect_fail "chrome: no published md5" "published no x-goog-hash md5" ch "$CV" "$(sha256 "$ZC")" "$T/ch2"
[ ! -e "$T/ch2" ] && ok || bad "chrome: refused, but unpacked something"
mk_chrome "$CH" no-binary; headers_ch "$ZC" "$(md5b64 "$ZC")"
expect_fail "chrome: zip without chrome" "no chrome-linux64/chrome" ch "$CV" "$(sha256 "$ZC")" "$T/ch3"
expect_fail "chrome: plain http refused" "refusing non-HTTPS URL" env SDRR_CFT_DIST=http://storage.example bash "$SCRIPT" chrome "$CV" "$(sha256 "$ZC")" "$T/ch4"
expect_fail "unknown command" "usage:" bash "$SCRIPT" firefox

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
