#!/usr/bin/env bash
# Offline tests for images/wp-e2e/plugin-pins.sh (the WordPress.org plugins
# baked into the wp-e2e flavor) and the committed images/wp-e2e/plugins.txt.
# Fake wordpress.org: zips written by images/wp-e2e/test-zip.ts (so every bad
# member kind can be made), per-file checksum JSONs and plugin info answers
# served over file://. No network, no root. Every refusal is proven to refuse
# and to change nothing.
# Run: bash images/test-plugin-pins.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PINS="$HERE/wp-e2e/plugin-pins.sh"
ZIP_TS="$HERE/wp-e2e/test-zip.ts"
for c in unzip jq node sha256sum curl; do command -v "$c" >/dev/null 2>&1 || { echo "needs $c"; exit 1; }; done
T="$(mktemp -d)"; trap 'chmod -R u+w "$T" 2>/dev/null; rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# The real curl, behind a wrapper: a file:// URL's query (the plugin info
# API's ?action=...&slug=...) becomes part of the file name, as curl would
# otherwise drop it.
REAL_CURL="$(command -v curl)"
mkdir -p "$T/bin"
cat > "$T/bin/curl" <<SH
#!/usr/bin/env bash
args=()
for a in "\$@"; do case "\$a" in file://*\?*) a="\${a//\?/_}" ;; esac; args+=("\$a"); done
exec "$REAL_CURL" "\${args[@]}"
SH
chmod +x "$T/bin/curl"
export PATH="$T/bin:$PATH"
export SDRR_WP_PLUGIN_DIST="file://$T/dist" SDRR_WP_PLUGIN_CHECKSUMS="file://$T/sums" SDRR_WP_PLUGIN_API="file://$T/api/info"
mkdir -p "$T/dist" "$T/sums" "$T/api"

H0="$(printf '0%.0s' {1..64})"
# mkzip <slug> <version> <members.json>: the fake release zip.
mkzip() { node "$ZIP_TS" "$T/dist/$1.$2.zip" "$3"; }
# members <slug> <version> [extra JSON members]: a good plugin's members.
members() {
	local s="$1" v="$2" extra="${3:-}"
	printf '[{"name":"%s/","mode":"40755"},{"name":"%s/%s.php","data":"<?php\\n/*\\nPlugin Name: Fake %s\\nVersion: %s\\n*/\\n"},{"name":"%s/includes/","mode":"40755"},{"name":"%s/includes/a.php","data":"<?php // a"},{"name":"%s/readme.txt","data":"Stable tag: %s\\n"}%s]' \
		"$s" "$s" "$s" "$s" "$v" "$s" "$s" "$s" "$v" "${extra:+,$extra}"
}
# release <slug> <version> [extra members]: zip plus checksums matching it; prints the zip's SHA-256.
release() {
	local s="$1" v="$2" d; d="$(mktemp -d -p "$T")"
	members "$s" "$v" "${3:-}" > "$d/m.json"
	mkzip "$s" "$v" "$d/m.json"
	mkdir -p "$d/x" "$T/sums/$s"; unzip -qq "$T/dist/$s.$v.zip" -d "$d/x"
	( cd "$d/x/$s" && find . -type f -printf '%P\0' | xargs -0 sha256sum ) \
		| jq -R -s --arg s "$s" --arg v "$v" '{plugin: $s, version: $v, source: "x", zip: "x", files: (split("\n") | map(select(length > 0) | capture("^(?<h>[0-9a-f]{64})  (?<p>.*)$")) | map({(.p): {md5: "x", sha256: .h}}) | add)}' \
		> "$T/sums/$s/$v.json"
	sha256sum "$T/dist/$s.$v.zip" | cut -d' ' -f1
}
pinfile() { # <file> <rows...>: a pin file with a comment header
	local f="$1"; shift
	{ echo "# test pins"; echo; printf '%s\n' "$@"; } > "$f"
}
expect_refused() { # <name> <wanted error> <cmd...>; stdout+stderr in $T/err
	local name="$1" want="$2"; shift 2
	if "$@" > "$T/err" 2>&1; then bad "$name (expected failure): $(cat "$T/err")"
	elif ! grep -qF -- "$want" "$T/err"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/err")"
	else ok; fi
}

NF_SHA="$(release ninja-forms 9.9.1)"
MP_SHA="$(release mailpoet 5.1.0)"
GOOD="$T/good.txt"; pinfile "$GOOD" "ninja-forms 9.9.1 $NF_SHA" "mailpoet 5.1.0 $MP_SHA"

# --- check ----------------------------------------------------------------------------
[ "$(bash "$PINS" check "$GOOD" 2>&1)" = ok ] && ok || bad "check: good file refused"
[ "$(bash "$PINS" check "$HERE/wp-e2e/plugins.txt" 2>&1)" = ok ] && ok || bad "check: the committed plugins.txt: $(bash "$PINS" check "$HERE/wp-e2e/plugins.txt" 2>&1)"
# The committed pins are the ones reviewed in this PR (2026-11-21, recomputed and cross-checked).
grep -qxE 'ninja-forms +3\.16\.1 +4e3e5ec50f7ed98f34e2bf6238043c48864bcaf971e3c31808d0452fecb23295' "$HERE/wp-e2e/plugins.txt" && ok || bad "plugins.txt: ninja-forms row"
grep -qxE 'mailpoet +5\.17\.2 +7d34dc74f45d5db365ea75772d065ab21ebf4627f99641a7d2853490e2081eb0' "$HERE/wp-e2e/plugins.txt" && ok || bad "plugins.txt: mailpoet row"
c=0
check_refused() { # <name> <want> <rows...>
	local name="$1" want="$2"; shift 2; c=$((c + 1))
	pinfile "$T/c$c.txt" "$@"
	expect_refused "check: $name" "$want" bash "$PINS" check "$T/c$c.txt"
}
check_refused "no ninja-forms row" "no ninja-forms row" "mailpoet 5.1.0 $MP_SHA"
check_refused "slug twice" "ninja-forms is pinned twice" "ninja-forms 9.9.1 $NF_SHA" "ninja-forms 9.9.2 $NF_SHA"
check_refused "short hash" "zip_sha256 must be 64 lowercase hex" "ninja-forms 9.9.1 abc"
check_refused "upper-case hash" "zip_sha256 must be 64 lowercase hex" "ninja-forms 9.9.1 ${NF_SHA^^}"
check_refused "no hash" "zip_sha256 must be 64 lowercase hex" "ninja-forms 9.9.1"
check_refused "bad version" "version 'latest' isn't" "ninja-forms latest $NF_SHA"
check_refused "bad slug" "slug '../x' must be" "ninja-forms 9.9.1 $NF_SHA" "../x 1.0 $NF_SHA"
check_refused "slug with upper case" "slug 'MailPoet' must be" "ninja-forms 9.9.1 $NF_SHA" "MailPoet 1.0 $NF_SHA"
check_refused "extra column" "too many columns" "ninja-forms 9.9.1 $NF_SHA core"
check_refused "too many rows" "more than 4 plugins" "ninja-forms 9.9.1 $NF_SHA" "a 1.0 $H0" "b 1.0 $H0" "c 1.0 $H0" "d 1.0 $H0"
expect_refused "check: no file" "no pin file" bash "$PINS" check "$T/missing.txt"

# --- fetch (build time) -----------------------------------------------------------------
O="$T/out1"
if bash "$PINS" fetch "$GOOD" "$O" > "$T/log" 2>&1; then ok; else bad "fetch: $(cat "$T/log")"; fi
[ "$(cat "$O/versions" 2>/dev/null)" = "$(printf 'ninja-forms 9.9.1\nmailpoet 5.1.0')" ] && ok || bad "fetch: versions file: $(cat "$O/versions" 2>/dev/null)"
[ -f "$O/ninja-forms/includes/a.php" ] && [ -f "$O/mailpoet/mailpoet.php" ] && ok || bad "fetch: not unpacked: $(find "$O" | head)"
grep -qF "verified plugin ninja-forms 9.9.1: zip sha256 $NF_SHA" "$T/log" && ok || bad "fetch: no verified line: $(cat "$T/log")"
expect_refused "fetch: out dir not empty" "must be empty" bash "$PINS" fetch "$GOOD" "$O"
# A zip that isn't the pinned one: refused before anything is unpacked.
pinfile "$T/wrong.txt" "ninja-forms 9.9.1 ${NF_SHA:0:63}0"
expect_refused "fetch: SHA-256 mismatch" "ninja-forms.9.9.1.zip: SHA-256 $NF_SHA, pinned ${NF_SHA:0:63}0: refusing" bash "$PINS" fetch "$T/wrong.txt" "$T/out2"
[ -z "$(ls -A "$T/out2" 2>/dev/null)" ] && ok || bad "fetch: a refused zip was unpacked"
pinfile "$T/nozip.txt" "ninja-forms 1.2.3 $H0"
expect_refused "fetch: zip missing" "Could not open file" bash "$PINS" fetch "$T/nozip.txt" "$T/out3"
# Only https (or a test's file://).
expect_refused "fetch: plain http" "refusing non-HTTPS URL: http://downloads.wordpress.org/plugin/ninja-forms.9.9.1.zip" env SDRR_WP_PLUGIN_DIST=http://downloads.wordpress.org/plugin bash "$PINS" fetch "$GOOD" "$T/out4"

# Every bad member kind, each in an otherwise good zip, pinned by its own hash:
# fetch refuses it and unpacks nothing.
n=0
member_refused() { # <name> <want> <extra members JSON> [slug-dir members replacement]
	local name="$1" want="$2" extra="$3" v sha d
	n=$((n + 1)); v="8.0.$n"; d="$(mktemp -d -p "$T")"
	members ninja-forms "$v" "$extra" > "$d/m.json"
	mkzip ninja-forms "$v" "$d/m.json" || { bad "$name: zip not written"; return; }
	sha="$(sha256sum "$T/dist/ninja-forms.$v.zip" | cut -d' ' -f1)"
	pinfile "$d/pins.txt" "ninja-forms $v $sha"
	expect_refused "fetch: $name" "$want" bash "$PINS" fetch "$d/pins.txt" "$d/out"
	[ -z "$(ls -A "$d/out" 2>/dev/null)" ] && ok || bad "fetch: $name: unpacked anyway"
	[ ! -e "$T/escaped" ] && ok || { bad "fetch: $name: wrote outside the out dir"; rm -rf "$T/escaped"; }
}
member_refused "a symlink" "isn't a plain file or directory (link, device, fifo)" '{"name":"ninja-forms/link","data":"/etc/passwd","mode":"120777"}'
member_refused "a symlinked directory" "isn't a plain file or directory" '{"name":"ninja-forms/up","data":"../..","mode":"120777"}'
member_refused "a fifo" "isn't a plain file or directory" '{"name":"ninja-forms/fifo","mode":"10644"}'
member_refused "a '..' member" "has a '..' or '.' component" '{"name":"ninja-forms/../escaped","data":"x"}'
member_refused "a '.' member" "has a '..' or '.' component" '{"name":"ninja-forms/./a.php","data":"x"}'
member_refused "an absolute member" "has an absolute path" '{"name":"/tmp/escaped","data":"x"}'
member_refused "a member outside the slug dir" "lies outside ninja-forms/" '{"name":"other/a.php","data":"x"}'
member_refused "a member named like the slug" "lies outside ninja-forms/" '{"name":"ninja-forms-evil/a.php","data":"x"}'
member_refused "a backslash" "holds a backslash" '{"name":"ninja-forms\\\\..\\\\escaped","data":"x"}'
member_refused "a tab in a name" "holds a control character" '{"name":"ninja-forms/a\tb","data":"x"}'
member_refused "a newline in a name" "control character" '{"name":"ninja-forms/a\nb","data":"x"}'
member_refused "a duplicate name" "appears twice" '{"name":"ninja-forms/includes/a.php","data":"<?php evil();"}'
member_refused "a setuid file" "set-id or sticky mode" '{"name":"ninja-forms/s","data":"x","mode":"104755"}'
member_refused "a member from a FAT system" "wasn't stored with Unix modes" '{"name":"ninja-forms/dos.php","data":"x","os":"fat"}'
# The version header must name the pinned version.
d="$(mktemp -d -p "$T")"
printf '[{"name":"ninja-forms/ninja-forms.php","data":"<?php\\n/*\\nVersion: 9.9.0\\n*/\\n"}]' > "$d/m.json"; mkzip ninja-forms 7.7.7 "$d/m.json"
pinfile "$d/pins.txt" "ninja-forms 7.7.7 $(sha256sum "$T/dist/ninja-forms.7.7.7.zip" | cut -d' ' -f1)"
expect_refused "fetch: wrong version header" "ninja-forms/ninja-forms.php doesn't say Version: 7.7.7" bash "$PINS" fetch "$d/pins.txt" "$d/out"
printf '[{"name":"ninja-forms/other.php","data":"<?php\\n/*\\nVersion: 7.7.8\\n*/\\n"}]' > "$d/m.json"; mkzip ninja-forms 7.7.8 "$d/m.json"
pinfile "$d/pins2.txt" "ninja-forms 7.7.8 $(sha256sum "$T/dist/ninja-forms.7.7.8.zip" | cut -d' ' -f1)"
expect_refused "fetch: no main file" "no ninja-forms/ninja-forms.php" bash "$PINS" fetch "$d/pins2.txt" "$d/out2"
# A 7.7.9 that says Version: 7.7.90 is not 7.7.9.
printf '[{"name":"ninja-forms/ninja-forms.php","data":"<?php\\n/*\\nVersion: 7.7.90\\n*/\\n"}]' > "$d/m.json"; mkzip ninja-forms 7.7.9 "$d/m.json"
pinfile "$d/pins3.txt" "ninja-forms 7.7.9 $(sha256sum "$T/dist/ninja-forms.7.7.9.zip" | cut -d' ' -f1)"
expect_refused "fetch: version prefix only" "doesn't say Version: 7.7.9" bash "$PINS" fetch "$d/pins3.txt" "$d/out3"
echo "not a zip" > "$T/dist/ninja-forms.6.6.6.zip"
pinfile "$d/pins4.txt" "ninja-forms 6.6.6 $(sha256sum "$T/dist/ninja-forms.6.6.6.zip" | cut -d' ' -f1)"
expect_refused "fetch: not a zip" "not a readable zip" bash "$PINS" fetch "$d/pins4.txt" "$d/out4"

# --- pin (a person, network): SHA-256 computed, every file cross-checked -----------------
P="$T/pins.txt"; pinfile "$P" "ninja-forms 9.9.1 $NF_SHA"
cp "$P" "$T/pins.before"
if bash "$PINS" pin "$P" mailpoet 5.1.0 > "$T/log" 2>&1; then ok; else bad "pin: $(cat "$T/log")"; fi
grep -qF "pinned mailpoet 5.1.0: zip sha256 $MP_SHA (3 files match wordpress.org's per-file checksums)" "$T/log" && ok || bad "pin: message: $(cat "$T/log")"
rows() { grep -vE '^[[:space:]]*(#|$)' "$1"; }
[ "$(rows "$P" | awk '{print $1, $2, $3}')" = "$(printf 'ninja-forms 9.9.1 %s\nmailpoet 5.1.0 %s' "$NF_SHA" "$MP_SHA")" ] && ok || bad "pin: rows: $(cat "$P")"
head -n 1 "$P" | grep -qx "# test pins" && ok || bad "pin: header comment lost"
# Re-pin a row in place (another version).
NF2_SHA="$(release ninja-forms 9.9.2)"
bash "$PINS" pin "$P" ninja-forms 9.9.2 > "$T/log" 2>&1 && ok || bad "re-pin: $(cat "$T/log")"
[ "$(rows "$P" | awk '{print $1, $2, $3}')" = "$(printf 'ninja-forms 9.9.2 %s\nmailpoet 5.1.0 %s' "$NF2_SHA" "$MP_SHA")" ] && ok || bad "re-pin: rows: $(cat "$P")"
cp "$P" "$T/pins.before"
unchanged() { cmp -s "$P" "$T/pins.before" && ok || bad "$1: the pin file changed: $(cat "$P")"; }
# The per-file cross-check: one file's bytes differ from what wordpress.org lists.
release ninja-forms 9.9.3 > /dev/null
jq '.files["includes/a.php"].sha256 = "'"$H0"'"' "$T/sums/ninja-forms/9.9.3.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.3.json"
expect_refused "pin: a file's checksum differs" "the unpacked files don't match wordpress.org's per-file checksums" bash "$PINS" pin "$P" ninja-forms 9.9.3
grep -qF "includes/a.php" "$T/err" && ok || bad "pin: the differing file isn't named: $(cat "$T/err")"
unchanged "a file's checksum differs"
# A file in the zip that wordpress.org doesn't list (something added after the release).
release ninja-forms 9.9.4 > /dev/null
jq 'del(.files["readme.txt"])' "$T/sums/ninja-forms/9.9.4.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.4.json"
expect_refused "pin: an unlisted file" "don't match wordpress.org's per-file checksums" bash "$PINS" pin "$P" ninja-forms 9.9.4
grep -qF "> " "$T/err" && grep -qF "readme.txt" "$T/err" && ok || bad "pin: unlisted file not shown: $(cat "$T/err")"
unchanged "an unlisted file"
# A listed file missing from the zip.
release ninja-forms 9.9.5 > /dev/null
jq '.files["includes/gone.php"] = {md5: "x", sha256: "'"$H0"'"}' "$T/sums/ninja-forms/9.9.5.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.5.json"
expect_refused "pin: a listed file missing" "don't match" bash "$PINS" pin "$P" ninja-forms 9.9.5
grep -qF "< $H0  includes/gone.php" "$T/err" && ok || bad "pin: missing file not shown: $(cat "$T/err")"
unchanged "a listed file missing"
# Checksums for another plugin or version, malformed, or with an odd entry.
release ninja-forms 9.9.6 > /dev/null
jq '.version = "9.9.5"' "$T/sums/ninja-forms/9.9.6.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.6.json"
expect_refused "pin: checksums of another version" "not wordpress.org's per-file checksums for ninja-forms 9.9.6" bash "$PINS" pin "$P" ninja-forms 9.9.6
release ninja-forms 9.9.7 > /dev/null
jq '.plugin = "mailpoet"' "$T/sums/ninja-forms/9.9.7.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.7.json"
expect_refused "pin: checksums of another plugin" "not wordpress.org's per-file checksums" bash "$PINS" pin "$P" ninja-forms 9.9.7
release ninja-forms 9.9.8 > /dev/null
echo '{"plugin":"ninja-forms","version":"9.9.8","files":{}} {}' > "$T/sums/ninja-forms/9.9.8.json"
expect_refused "pin: two JSON documents" "not one JSON document" bash "$PINS" pin "$P" ninja-forms 9.9.8
release ninja-forms 9.9.9 > /dev/null
jq '.files["includes/a.php"].sha256 = ["'"$H0"'"]' "$T/sums/ninja-forms/9.9.9.json" > "$T/j" && mv "$T/j" "$T/sums/ninja-forms/9.9.9.json"
expect_refused "pin: a list where one SHA-256 belongs" "isn't one plain value" bash "$PINS" pin "$P" ninja-forms 9.9.9
release ninja-forms 9.9.10 > /dev/null
rm "$T/sums/ninja-forms/9.9.10.json"
expect_refused "pin: no checksums published" "Could not open file" bash "$PINS" pin "$P" ninja-forms 9.9.10
unchanged "checksum file problems"
# Member checks apply at pin time too (before any checksum is read).
expect_refused "pin: a symlink member" "isn't a plain file or directory" bash "$PINS" pin "$P" ninja-forms 8.0.1
unchanged "a symlink member"
# Arguments and the cap.
expect_refused "pin: bad slug" "slug '../x' must be" bash "$PINS" pin "$P" ../x 1.0
expect_refused "pin: bad version" "version 'trunk' isn't" bash "$PINS" pin "$P" mailpoet trunk
pinfile "$T/full.txt" "ninja-forms 9.9.1 $NF_SHA" "a 1.0 $H0" "b 1.0 $H0" "c 1.0 $H0"
expect_refused "pin: past the cap" "already 4 plugins" bash "$PINS" pin "$T/full.txt" mailpoet 5.1.0
unchanged "argument refusals"

# --- verify (a reviewer) -------------------------------------------------------------------
bash "$PINS" verify "$P" > "$T/log" 2>&1 && ok || bad "verify: $(cat "$T/log")"
[ "$(cat "$T/log")" = "$(printf 'OK ninja-forms 9.9.2 (3 files match wordpress.org'"'"'s per-file checksums)\nOK mailpoet 5.1.0 (3 files match wordpress.org'"'"'s per-file checksums)')" ] && ok || bad "verify: output: $(cat "$T/log")"
cp "$T/sums/mailpoet/5.1.0.json" "$T/mp.json"
jq '.files["mailpoet.php"].sha256 = "'"$H0"'"' "$T/mp.json" > "$T/sums/mailpoet/5.1.0.json"
expect_refused "verify: checksums no longer match" "don't match wordpress.org's per-file checksums" bash "$PINS" verify "$P"
cp "$T/mp.json" "$T/sums/mailpoet/5.1.0.json"
cp "$T/dist/mailpoet.5.1.0.zip" "$T/mp.zip"; printf 'x' >> "$T/dist/mailpoet.5.1.0.zip"
expect_refused "verify: the zip changed upstream" "mailpoet" bash "$PINS" verify "$P"
cp "$T/mp.zip" "$T/dist/mailpoet.5.1.0.zip"

# --- suggest -----------------------------------------------------------------------------------
echo '{"name":"Ninja Forms","slug":"ninja-forms","version":"9.10.0"}' > "$T/api/info_action=plugin_information&slug=ninja-forms"
echo '{"name":"MailPoet","slug":"mailpoet","version":"5.1.0"}' > "$T/api/info_action=plugin_information&slug=mailpoet"
cp "$P" "$T/pins.before"
bash "$PINS" suggest "$P" > "$T/out" 2> "$T/err" && ok || bad "suggest: $(cat "$T/err")"
[ "$(cat "$T/out")" = "$(printf 'ninja-forms 9.10.0\nmailpoet 5.1.0')" ] && ok || bad "suggest: stdout: $(cat "$T/out")"
grep -qF "bash images/wp-e2e/plugin-pins.sh pin $P ninja-forms 9.10.0" "$T/err" && ok || bad "suggest: no pin command: $(cat "$T/err")"
grep -qF "pin $P mailpoet" "$T/err" && bad "suggest: a pin command for an up-to-date plugin" || ok
unchanged "suggest"
echo '{"error":"Plugin not found."}' > "$T/api/info_action=plugin_information&slug=mailpoet"
expect_refused "suggest: no version in the answer" "no release version for mailpoet" bash "$PINS" suggest "$P"
echo '{"version":"5.1.0; id"}' > "$T/api/info_action=plugin_information&slug=mailpoet"
expect_refused "suggest: a version that isn't one" "no release version for mailpoet" bash "$PINS" suggest "$P"

expect_refused "usage" "usage: plugin-pins.sh" bash "$PINS" frobnicate
# The second line of defence: with the member checks bypassed, unpack still
# refuses a zip whose unpacked files aren't the listed ones (unzip drops a
# tab from a name, so a-tab-b lands as ab).
expect_refused "unpack: unpacked files differ from the listing" "the unpacked files aren't exactly the listed members" \
	bash -c 'set -euo pipefail; . "$1"; zip_members_ok() { :; }; TMPROOT="$(mktemp -d)"; unpack "$2" ninja-forms 8.0.10 "$TMPROOT/x"' _ "$PINS" "$T/dist/ninja-forms.8.0.10.zip"
# No temp dir is left behind on a refusal (everything lives under one TMPROOT).
before="$(find "${TMPDIR:-/tmp}" -maxdepth 1 -newer "$GOOD" -name 'tmp.*' 2>/dev/null | wc -l)"
bash "$PINS" fetch "$T/wrong.txt" "$T/out9" > /dev/null 2>&1
after="$(find "${TMPDIR:-/tmp}" -maxdepth 1 -newer "$GOOD" -name 'tmp.*' 2>/dev/null | wc -l)"
[ "$before" = "$after" ] && ok || bad "a refused fetch left a temp dir behind"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
