#!/usr/bin/env bash
# Offline tests for images/wp-pins.sh (file:// fixtures built here, no
# network). Every refusal path is proven to refuse, and a refused pin leaves
# the pin file unchanged.
# Run: bash images/test-wp-pins.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
S="$HERE/wp-pins.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -q -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }

export SDRR_WP_CORE_DIST="file://$T/core" SDRR_WP_DEVELOP_DIST="file://$T/dev" SDRR_WP_DEVELOP_API="file://$T/api" \
	SDRR_WP_VERSION_API="file://$T/version-check.json" SDRR_WP_STABLE_API="file://$T/stable-check.json"
mkdir -p "$T/core" "$T/dev" "$T/api"
commit_for() { printf '%s' "$1" | sha1sum | cut -d' ' -f1; }   # a stable fake 40-hex commit per version

# A fake release: the core archive with wordpress.org's .sha1/.md5, the
# wordpress-develop tarball of its tag commit, and the API answer for the tag.
mk_release() { # <version> [develop version.php value]
	local v="$1" devv="${2:-$1-src}" c st
	c="$(commit_for "$v")"; st="$T/stage-$v"; rm -rf "$st"
	mkdir -p "$st/wordpress/wp-includes" "$st/wordpress/wp-content"
	printf "<?php\n\$wp_version = '%s';\n\$wp_db_version = 1;\n" "$v" > "$st/wordpress/wp-includes/version.php"
	echo '<?php // index' > "$st/wordpress/index.php"
	tar -czf "$T/core/wordpress-$v.tar.gz" -C "$st" wordpress
	sha1sum "$T/core/wordpress-$v.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-$v.tar.gz.sha1"
	md5sum "$T/core/wordpress-$v.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-$v.tar.gz.md5"
	local d="$st/wordpress-develop-$c"
	mkdir -p "$d/src/wp-includes" "$d/tests/phpunit/includes" "$d/tests/phpunit/data/themedir1" "$d/tests/phpunit/tests"
	printf "<?php\n\$wp_version = '%s';\n" "$devv" > "$d/src/wp-includes/version.php"
	echo '<?php // bootstrap' > "$d/tests/phpunit/includes/bootstrap.php"
	echo 'data' > "$d/tests/phpunit/data/themedir1/style.css"
	echo '<?php // core tests, not baked' > "$d/tests/phpunit/tests/x.php"
	tar -czf "$T/dev/$c" -C "$st" "wordpress-develop-$c"
	printf '{"sha":"%s"}\n' "$c" > "$T/api/$v"
}
row() { # <role> <version> -> the pin row for the current fixtures
	local c; c="$(commit_for "$2")"
	printf '%s %s %s %s %s %s\n' "$1" "$2" "$(sha256sum "$T/core/wordpress-$2.tar.gz" | cut -d' ' -f1)" \
		"$(cat "$T/core/wordpress-$2.tar.gz.sha1")" "$c" "$(sha256sum "$T/dev/$c" | cut -d' ' -f1)"
}
for v in 9.9.9 9.8.1 9.7; do mk_release "$v"; done
mk_pins() { { echo "# test pins"; row latest 9.9.9; row previous 9.8.1; row minimum 9.7; } > "$T/pins.txt"; }
mk_pins

# --- check ------------------------------------------------------------------
expect_ok "check: the committed pin file" bash "$S" check "$HERE/wp/versions.txt"
expect_ok "check: fixture pins" bash "$S" check "$T/pins.txt"
mutate() { sed -E "$1" "$T/pins.txt" > "$T/bad.txt"; }
mutate '2s/^latest/newest/';                 expect_fail "check: unknown role" "must be role latest" bash "$S" check "$T/bad.txt"
mutate '3d';                                 expect_fail "check: a role missing" "must be role previous" bash "$S" check "$T/bad.txt"
mutate '$d';                                 expect_fail "check: too few rows" "expected 3 rows" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row minimum 9.7; } > "$T/bad.txt"; expect_fail "check: a fourth role row" "must be a golden row" bash "$S" check "$T/bad.txt"
mutate '2s/ ([0-9a-f]{64}) / \1x /';         expect_fail "check: a 65-hex hash" "core_sha256 must be" bash "$S" check "$T/bad.txt"
mutate '2s/$/ extra/';                       expect_fail "check: trailing column" "too many columns" bash "$S" check "$T/bad.txt"
mutate '2s/ [0-9a-f]{64} / abc /';           expect_fail "check: short core sha256" "core_sha256 must be" bash "$S" check "$T/bad.txt"
mutate '2s/ ([0-9a-f]{40}) / \U\1 /';        expect_fail "check: uppercase sha1" "core_sha1 must be" bash "$S" check "$T/bad.txt"
mutate "2s/ $(commit_for 9.9.9) / $(commit_for 9.9.9 | cut -c1-12) /"; expect_fail "check: short commit" "full 40-hex commit" bash "$S" check "$T/bad.txt"
mutate '2s/ 9\.9\.9 / latest /';             expect_fail "check: bad version" "isn't x.y or x.y.z" bash "$S" check "$T/bad.txt"
mutate '3s/ 9\.8\.1 / 9.9.9 /';              expect_fail "check: a version twice" "pinned twice" bash "$S" check "$T/bad.txt"
expect_fail "check: no file" "no pin file" bash "$S" check "$T/missing.txt"
# Golden rows (versions the golden E2E matrix pins): after the three roles,
# newest first, at most MAX_GOLDEN, never a version pinned elsewhere.
for v in 9.8.0 9.6.3 9.6.2 9.6.1 9.6.0 9.5; do mk_release "$v"; done
{ cat "$T/pins.txt"; row golden 9.8.0; row golden 9.6.3; } > "$T/golden.txt"
expect_ok "check: golden rows" bash "$S" check "$T/golden.txt"
{ cat "$T/pins.txt"; row golden 9.6.3; row golden 9.8.0; } > "$T/bad.txt"; expect_fail "check: golden rows oldest first" "newest first (9.6.3, then 9.8.0)" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row golden 9.8.0; row golden 9.8.0; } > "$T/bad.txt"; expect_fail "check: a golden version twice" "9.8.0 is pinned twice" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row golden 9.7; } > "$T/bad.txt"; expect_fail "check: golden = minimum" "9.7 is pinned twice" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row golden 9.9.9; } > "$T/bad.txt"; expect_fail "check: golden = latest" "9.9.9 is pinned twice" bash "$S" check "$T/bad.txt"
{ echo "# t"; row latest 9.9.9; row previous 9.8.1; row golden 9.8.0; row minimum 9.7; } > "$T/bad.txt"; expect_fail "check: golden before minimum" "must be role minimum, got 'golden'" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row extra 9.8.0; } > "$T/bad.txt"; expect_fail "check: unknown role after the three" "must be a golden row" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; for v in 9.8.0 9.6.3 9.6.2 9.6.1 9.6.0; do row golden "$v"; done; } > "$T/bad.txt"; expect_fail "check: more than MAX_GOLDEN" "more than 4 golden rows" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row golden 9.8.0; } | sed -E '$s/ [0-9a-f]{64}$/ abc/' > "$T/bad.txt"; expect_fail "check: golden row hashes checked too" "golden: develop_sha256" bash "$S" check "$T/bad.txt"
{ cat "$T/pins.txt"; row golden 9.8.0; } | sed -E '$s/ 9\.8\.0 / 9.8.x /' > "$T/bad.txt"; expect_fail "check: golden version form" "isn't x.y or x.y.z" bash "$S" check "$T/bad.txt"

# --- fetch ------------------------------------------------------------------
expect_ok "fetch: good pins" bash "$S" fetch "$T/pins.txt" "$T/fetched"
[ "$(cat "$T/fetched/versions" 2>/dev/null)" = "$(printf 'latest 9.9.9 %s\nprevious 9.8.1 %s\nminimum 9.7 %s' "$(commit_for 9.9.9)" "$(commit_for 9.8.1)" "$(commit_for 9.7)")" ] && ok || bad "fetch: versions file: $(cat "$T/fetched/versions" 2>&1)"
[ -f "$T/fetched/9.9.9/core/wp-includes/version.php" ] && [ -f "$T/fetched/9.9.9/core/index.php" ] && ok || bad "fetch: core not unpacked at <v>/core"
[ -f "$T/fetched/9.7/tests/includes/bootstrap.php" ] && [ -f "$T/fetched/9.7/tests/data/themedir1/style.css" ] && ok || bad "fetch: test library not unpacked at <v>/tests"
[ ! -e "$T/fetched/9.7/tests/tests" ] && [ ! -e "$T/fetched/9.7/tests/src" ] && ok || bad "fetch: took more than includes and data"
expect_fail "fetch: out dir not empty" "must be empty" bash "$S" fetch "$T/pins.txt" "$T/fetched"
expect_ok "fetch: with golden rows" bash "$S" fetch "$T/golden.txt" "$T/fetched-golden"
[ "$(cut -d' ' -f1,2 "$T/fetched-golden/versions" 2>/dev/null)" = "$(printf 'latest 9.9.9\nprevious 9.8.1\nminimum 9.7\ngolden 9.8.0\ngolden 9.6.3')" ] && ok || bad "fetch: golden versions file: $(cat "$T/fetched-golden/versions" 2>&1)"
[ -f "$T/fetched-golden/9.6.3/core/wp-includes/version.php" ] && [ -f "$T/fetched-golden/9.6.3/tests/includes/bootstrap.php" ] && ok || bad "fetch: golden version not unpacked"
cp "$T/core/wordpress-9.6.3.tar.gz" "$T/keep"; printf 'x' >> "$T/core/wordpress-9.6.3.tar.gz"
rm -rf "$T/out2"; expect_fail "fetch: tampered golden archive" "wordpress-9.6.3.tar.gz: SHA-256 .*refusing" bash "$S" fetch "$T/golden.txt" "$T/out2"
cp "$T/keep" "$T/core/wordpress-9.6.3.tar.gz"
# Identical files across versions are stored once (hard links); different ones never.
ino() { stat -c %i "$1"; }
fg="$T/fetched-golden"
[ "$(ino "$fg/9.9.9/core/index.php")" = "$(ino "$fg/9.6.3/core/index.php")" ] && [ "$(ino "$fg/9.7/tests/includes/bootstrap.php")" = "$(ino "$fg/9.8.0/tests/includes/bootstrap.php")" ] && ok || bad "fetch: identical files not linked"
[ "$(ino "$fg/9.9.9/core/wp-includes/version.php")" != "$(ino "$fg/9.6.3/core/wp-includes/version.php")" ] && ok || bad "fetch: different files linked"
grep -qF "'9.6.3'" "$fg/9.6.3/core/wp-includes/version.php" && grep -qF "'9.9.9'" "$fg/9.9.9/core/wp-includes/version.php" && ok || bad "fetch: linking changed a version's content"
bash "$S" fetch "$T/golden.txt" "$T/fg2" 2>&1 | grep -q "^linked [1-9][0-9]* identical files" && ok || bad "fetch: no linking summary"
# link_identical on its own: the same bytes with another mode, a name with a
# tab and a space, and an empty file.
L="$T/link"; mkdir -p "$L/a" "$L/b" "$L/c" "$L/d"
for d in a b c; do printf 'same\n' > "$L/$d/x"; printf 'tab\n' > "$L/$d/n	a me"; : > "$L/$d/empty"; done
printf 'other\n' > "$L/d/x"; chmod 0755 "$L/c/x"
( . "$S"; TMPROOT="$T"; link_identical "$L" ) > "$T/out" 2>&1 && ok || bad "link_identical: $(cat "$T/out")"
[ "$(ino "$L/a/x")" = "$(ino "$L/b/x")" ] && ok || bad "link_identical: same bytes and mode not linked"
[ "$(ino "$L/a/x")" != "$(ino "$L/c/x")" ] && [ "$(stat -c %a "$L/c/x")" = 755 ] && ok || bad "link_identical: linked across modes"
[ "$(ino "$L/a/x")" != "$(ino "$L/d/x")" ] && [ "$(cat "$L/d/x")" = other ] && ok || bad "link_identical: linked different bytes"
[ "$(ino "$L/a/n	a me")" = "$(ino "$L/c/n	a me")" ] && ok || bad "link_identical: odd name not handled"
[ "$(cat "$L/b/x")" = same ] && ok || bad "link_identical: content changed"

# Every refusal: a tampered or wrong download, then restore the fixture.
fetch_refuses() { # <name> <wanted error>
	rm -rf "$T/out2"; expect_fail "fetch: $1" "$2" bash "$S" fetch "$T/pins.txt" "$T/out2"
}
cp "$T/core/wordpress-9.8.1.tar.gz" "$T/keep"
printf 'x' >> "$T/core/wordpress-9.8.1.tar.gz";  fetch_refuses "tampered core archive" "SHA-256 .*pinned .*refusing"
cp "$T/keep" "$T/core/wordpress-9.8.1.tar.gz"
mutate "3s/ $(cat "$T/core/wordpress-9.8.1.tar.gz.sha1") / $(printf 'b%.0s' {1..40}) /"; cp "$T/pins.txt" "$T/pins.keep"; cp "$T/bad.txt" "$T/pins.txt"
fetch_refuses "core SHA-1 differs from the pin" "SHA-1 .*pinned"
cp "$T/pins.keep" "$T/pins.txt"
c="$(commit_for 9.7)"; cp "$T/dev/$c" "$T/keep"
printf 'x' >> "$T/dev/$c";                         fetch_refuses "tampered develop tarball" "wordpress-develop@$c: SHA-256"
cp "$T/keep" "$T/dev/$c"
rm "$T/core/wordpress-9.9.9.tar.gz.sha1"; mv "$T/core/wordpress-9.9.9.tar.gz" "$T/keep"
fetch_refuses "a missing archive" ""
mv "$T/keep" "$T/core/wordpress-9.9.9.tar.gz"; sha1sum "$T/core/wordpress-9.9.9.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-9.9.9.tar.gz.sha1"
# Archives that match their pins but are wrong inside (pins made from them).
with_archive() { # <name> <wanted error> <stage setup cmd>: core 9.9.9 rebuilt, re-pinned
	local st="$T/evil"; rm -rf "$st"; mkdir -p "$st/wordpress/wp-includes"
	printf "<?php\n\$wp_version = '9.9.9';\n" > "$st/wordpress/wp-includes/version.php"
	( cd "$st" && eval "$3" )
	cp "$T/core/wordpress-9.9.9.tar.gz" "$T/keep"
	tar -czf "$T/core/wordpress-9.9.9.tar.gz" -C "$st" $(ls -A "$st")
	sha1sum "$T/core/wordpress-9.9.9.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-9.9.9.tar.gz.sha1"
	{ echo "# test pins"; row latest 9.9.9; row previous 9.8.1; row minimum 9.7; } > "$T/pins.txt"
	fetch_refuses "$1" "$2"
	cp "$T/keep" "$T/core/wordpress-9.9.9.tar.gz"
	sha1sum "$T/core/wordpress-9.9.9.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-9.9.9.tar.gz.sha1"
	mk_pins
}
with_archive "a symlink member" "isn't a plain file or directory" 'ln -s /etc/passwd wordpress/evil'
with_archive "a member outside the top dir" "outside wordpress/" 'echo x > stray.php'
with_archive "core that isn't the pinned version" "doesn't say it is 9.9.9" "printf '<?php\n\$wp_version = \"9.0\";\n' > wordpress/wp-includes/version.php"
# The '..' case needs a crafted name: GNU tar can write one with --transform.
st="$T/dots"; rm -rf "$st"; mkdir -p "$st/wordpress/wp-includes"; printf "<?php\n\$wp_version = '9.9.9';\n" > "$st/wordpress/wp-includes/version.php"
echo x > "$st/wordpress/x"
cp "$T/core/wordpress-9.9.9.tar.gz" "$T/keep"
tar -czf "$T/core/wordpress-9.9.9.tar.gz" -C "$st" --transform 's,^wordpress/x$,wordpress/../x,' wordpress
sha1sum "$T/core/wordpress-9.9.9.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-9.9.9.tar.gz.sha1"
mk_pins; fetch_refuses "a real '..' member" "'..' component"
cp "$T/keep" "$T/core/wordpress-9.9.9.tar.gz"; sha1sum "$T/core/wordpress-9.9.9.tar.gz" | cut -d' ' -f1 > "$T/core/wordpress-9.9.9.tar.gz.sha1"; mk_pins
# A develop tarball of another version under the pinned commit.
c="$(commit_for 9.8.1)"; cp "$T/dev/$c" "$T/keep"
mk_release 9.8.1 9.0-src; mk_pins
fetch_refuses "develop commit of another version" "is WordPress '9.0-src', not 9.8.1"
mk_release 9.8.1; mk_pins
expect_fail "fetch: non-HTTPS base" "refusing non-HTTPS" env SDRR_WP_CORE_DIST=http://example.invalid bash "$S" fetch "$T/pins.txt" "$T/out3"

# --- pin ----------------------------------------------------------------------
mk_release 9.9.10
cp "$T/pins.txt" "$T/before.txt"
expect_ok "pin: latest -> 9.9.10" bash "$S" pin "$T/pins.txt" latest 9.9.10
[ "$(grep -E '^latest ' "$T/pins.txt" | tr -s ' ')" = "$(row latest 9.9.10)" ] && ok || bad "pin: latest row not rewritten: $(grep '^latest' "$T/pins.txt")"
[ "$(grep -vE '^latest ' "$T/pins.txt")" = "$(grep -vE '^latest ' "$T/before.txt")" ] && ok || bad "pin: changed more than the latest row"
expect_ok "pin: result checks" bash "$S" check "$T/pins.txt"
expect_ok "pin: result fetches" bash "$S" fetch "$T/pins.txt" "$T/out4"
expect_ok "pin: explicit commit" bash "$S" pin "$T/pins.txt" latest 9.9.10 "$(commit_for 9.9.10)"
cp "$T/pins.txt" "$T/before.txt"
pin_refuses() { # <name> <wanted error> <args...>: refused, file untouched
	local name="$1" want="$2"; shift 2
	expect_fail "pin: $name" "$want" bash "$S" pin "$T/pins.txt" "$@"
	cmp -s "$T/before.txt" "$T/pins.txt" && ok || bad "pin: $name changed the pin file"
}
mk_release 9.9.11
echo 0000000000000000000000000000000000000000 > "$T/core/wordpress-9.9.11.tar.gz.sha1"
pin_refuses "published SHA-1 disagrees" "wordpress.org publishes" latest 9.9.11
mk_release 9.9.11; echo 00000000000000000000000000000000 > "$T/core/wordpress-9.9.11.tar.gz.md5"
pin_refuses "published MD5 disagrees" "MD5 .*wordpress.org publishes" latest 9.9.11
mk_release 9.9.11
pin_refuses "short commit" "full 40-hex SHA" latest 9.9.11 abc123
printf '{"message":"Not Found"}\n' > "$T/api/9.9.11"
pin_refuses "tag not found" "full 40-hex SHA" latest 9.9.11
mk_release 9.9.11 9.9.0-src
pin_refuses "develop tag of another version" "is WordPress '9.9.0-src', not 9.9.11" latest 9.9.11
mk_release 9.9.11
pin_refuses "commit of another release" "not 9.9.11" latest 9.9.11 "$(commit_for 9.7)"
pin_refuses "unknown role" "role must be one of" newest 9.9.11
pin_refuses "version already pinned elsewhere" "already pinned under another role" latest 9.7
pin_refuses "bad version" "isn't x.y or x.y.z" latest 9.9.x
pin_refuses "no such release" "" latest 9.9.99

# --- pin golden / unpin --------------------------------------------------------------
roles_of() { rows_only "$1" | grep -vE '^golden '; }
rows_only() { grep -vE '^[[:space:]]*(#|$)' "$1"; }
cp "$T/pins.txt" "$T/before.txt"
expect_ok "pin golden: a new version" bash "$S" pin "$T/pins.txt" golden 9.6.3
[ "$(rows_only "$T/pins.txt" | tail -n 1 | tr -s ' ')" = "$(row golden 9.6.3)" ] && ok || bad "pin golden: row: $(tail -n 1 "$T/pins.txt")"
[ "$(roles_of "$T/pins.txt")" = "$(roles_of "$T/before.txt")" ] && ok || bad "pin golden: changed a role row"
[ "$(grep -c '^#' "$T/pins.txt")" = "$(grep -c '^#' "$T/before.txt")" ] && ok || bad "pin golden: lost a comment"
expect_ok "pin golden: a newer one" bash "$S" pin "$T/pins.txt" golden 9.8.0
expect_ok "pin golden: an older one" bash "$S" pin "$T/pins.txt" golden 9.5
[ "$(rows_only "$T/pins.txt" | awk '$1 == "golden" { print $2 }' | tr '\n' ' ')" = "9.8.0 9.6.3 9.5 " ] && ok || bad "pin golden: not kept newest first: $(grep '^golden' "$T/pins.txt")"
expect_ok "pin golden: result checks" bash "$S" check "$T/pins.txt"
expect_ok "pin golden: re-pin an existing golden row" bash "$S" pin "$T/pins.txt" golden 9.6.3 "$(commit_for 9.6.3)"
[ "$(grep -c '^golden ' "$T/pins.txt")" = 3 ] && ok || bad "pin golden: re-pin added a row: $(grep '^golden' "$T/pins.txt")"
expect_ok "pin golden: result fetches" bash "$S" fetch "$T/pins.txt" "$T/out5"
[ -f "$T/out5/9.5/core/wp-includes/version.php" ] && ok || bad "pin golden: golden 9.5 not fetched"
cp "$T/pins.txt" "$T/before.txt"
pin_refuses "golden = minimum" "already pinned under another role" golden 9.7
pin_refuses "golden = latest" "already pinned under another role" golden 9.9.10
pin_refuses "a role onto a golden version" "already pinned under another role" previous 9.8.0
pin_refuses "golden, bad version" "isn't x.y or x.y.z" golden 'WordPress/WordPress#9.6.2'
mk_release 9.6.2; echo 0000000000000000000000000000000000000000 > "$T/core/wordpress-9.6.2.tar.gz.sha1"
pin_refuses "golden, published SHA-1 disagrees" "wordpress.org publishes" golden 9.6.2
mk_release 9.6.2
expect_ok "pin golden: a fourth" bash "$S" pin "$T/pins.txt" golden 9.6.2
cp "$T/pins.txt" "$T/before.txt"
pin_refuses "golden past MAX_GOLDEN" "already 4 golden rows" golden 9.6.1
expect_ok "pin golden: re-pin at the cap" bash "$S" pin "$T/pins.txt" golden 9.6.2
unpin_refuses() { # <name> <wanted error> <version>
	expect_fail "unpin: $1" "$2" bash "$S" unpin "$T/pins.txt" "$3"
	cmp -s "$T/before.txt" "$T/pins.txt" && ok || bad "unpin: $1 changed the pin file"
}
cp "$T/pins.txt" "$T/before.txt"
unpin_refuses "a role row" "is the minimum pin, not a golden one" 9.7
unpin_refuses "latest" "is the latest pin, not a golden one" 9.9.10
unpin_refuses "not pinned" "isn't pinned" 9.1.1
unpin_refuses "bad version" "isn't x.y or x.y.z" '9.6.2;x'
expect_fail "unpin: usage" "usage: unpin" bash "$S" unpin "$T/pins.txt"
expect_ok "unpin: a golden row" bash "$S" unpin "$T/pins.txt" 9.6.3
[ "$(grep -vE "^golden +9\.6\.3 " "$T/before.txt")" = "$(cat "$T/pins.txt")" ] && ok || bad "unpin: changed more than that row"
expect_ok "unpin: result checks" bash "$S" check "$T/pins.txt"

# --- suggest --------------------------------------------------------------------
printf '{"offers":[{"version":"9.9.10"},{"version":"9.9.10"},{"version":"9.8.1"},{"version":"9.8.0"},{"version":"9.10.2"},{"version":"9.7"}]}\n' > "$T/version-check.json"
printf '{"9.10.2":"latest","9.9.10":"outdated","9.9.9":"insecure","9.8.0":"insecure","9.7":"insecure","9.6.3":"insecure"}\n' > "$T/stable-check.json"
[ "$(bash "$S" suggest 2>/dev/null)" = "$(printf 'latest 9.10.2\nprevious 9.9.10')" ] && ok || bad "suggest: numeric branch order: $(bash "$S" suggest 2>&1)"
bash "$S" suggest 2>"$T/err" >/dev/null
[ "$(cat "$T/err")" = "$(printf 'wordpress.org: 9.10.2 is latest\nwordpress.org: 9.9.10 is outdated')" ] && ok || bad "suggest: statuses: $(cat "$T/err")"
# A golden matrix shaped like nf-workflows templates/golden/e2e-matrix.json.
matrix() { # <wpVersion JSON values...>
	local first=1 v
	printf '{"version":"1.5.0","matrix":{"description":"x","include":['
	for v in "$@"; do [ "$first" = 1 ] || printf ','; first=0; printf '{"id":1,"wpVersion":%s,"php":8.2,"theme":"twentytwentythree"}' "$v"; done
	printf ']}}\n'
}
matrix '"current"' '"current"' '"WordPress/WordPress#9.6.3"' '"WordPress/WordPress#9.8.0"' '"current"' '"WordPress/WordPress#9.6.3"' '"WordPress/WordPress#9.7"' '"WordPress/WordPress#9.9.10"' > "$T/matrix.json"
{ echo "# t"; row latest 9.9.9; row previous 9.8.1; row minimum 9.7; row golden 9.5; } > "$T/sg-pins.txt"
cp "$T/sg-pins.txt" "$T/sg-before.txt"
if bash "$S" suggest "$T/sg-pins.txt" --golden "$T/matrix.json" > "$T/out" 2> "$T/err"; then ok; else bad "suggest --golden: $(cat "$T/err")"; fi
# The union, each version once: current = latest; 9.7 is minimum and 9.9.10 is
# previous already; 9.6.3 twice in the matrix gives one line; newest first.
[ "$(cat "$T/out")" = "$(printf 'latest 9.10.2\nprevious 9.9.10\nminimum 9.7\ngolden 9.8.0\ngolden 9.6.3')" ] && ok || bad "suggest --golden: union: $(cat "$T/out")"
grep -qxF "wordpress.org: 9.6.3 is insecure" "$T/err" && ok || bad "suggest --golden: no status for 9.6.3: $(cat "$T/err")"
want_plan="to get there:
  bash images/wp-pins.sh unpin $T/sg-pins.txt 9.5
  bash images/wp-pins.sh pin $T/sg-pins.txt latest 9.10.2
  bash images/wp-pins.sh pin $T/sg-pins.txt previous 9.9.10
  bash images/wp-pins.sh pin $T/sg-pins.txt golden 9.8.0
  bash images/wp-pins.sh pin $T/sg-pins.txt golden 9.6.3"
[ "$(sed -n '/^to get there:/,$p' "$T/err")" = "$want_plan" ] && ok || bad "suggest --golden: plan: $(cat "$T/err")"
cmp -s "$T/sg-pins.txt" "$T/sg-before.txt" && ok || bad "suggest changed the pin file"
# Without the pin file: no minimum, and golden deduped against latest/previous only.
[ "$(bash "$S" suggest --golden "$T/matrix.json" 2>/dev/null)" = "$(printf 'latest 9.10.2\nprevious 9.9.10\ngolden 9.8.0\ngolden 9.7\ngolden 9.6.3')" ] && ok || bad "suggest --golden without pins: $(bash "$S" suggest --golden "$T/matrix.json" 2>&1)"
matrix '"current"' > "$T/m-current.json"
[ "$(bash "$S" suggest --golden "$T/m-current.json" 2>/dev/null)" = "$(printf 'latest 9.10.2\nprevious 9.9.10')" ] && ok || bad "suggest: only current: $(bash "$S" suggest --golden "$T/m-current.json" 2>&1)"
# Refusals: before any download (the version API points nowhere), nothing on stdout.
suggest_refuses() { # <name> <wanted error> <matrix file>
	expect_fail "suggest: $1" "$2" env SDRR_WP_VERSION_API="file://$T/nowhere.json" bash "$S" suggest "$T/sg-pins.txt" --golden "$3"
	[ ! -s "$T/out" ] || [ "$(grep -c '^wp-pins:' "$T/out")" = "$(wc -l < "$T/out")" ] && ok || bad "suggest: $1 printed a suggestion: $(cat "$T/out")"
}
printf '{"matrix": {"include": [' > "$T/m.json";                                  suggest_refuses "malformed JSON" "not valid JSON" "$T/m.json"
printf 'wpVersion: current\n' > "$T/m.json";                                       suggest_refuses "not JSON at all" "not valid JSON" "$T/m.json"
: > "$T/m.json";                                                                    suggest_refuses "an empty file" "not valid JSON" "$T/m.json"
{ matrix '"WordPress/WordPress#9.1.1"'; matrix '"current"'; } > "$T/m.json";        suggest_refuses "two JSON documents" "exactly one JSON document" "$T/m.json"
printf '{"include":[{"wpVersion":"current"}]}\n' > "$T/m.json";                    suggest_refuses "no matrix key" "no non-empty .matrix.include" "$T/m.json"
printf '{"matrix":{"include":[]}}\n' > "$T/m.json";                                 suggest_refuses "empty include" "no non-empty .matrix.include" "$T/m.json"
printf '{"matrix":{"include":{"wpVersion":"current"}}}\n' > "$T/m.json";           suggest_refuses "include not a list" "no non-empty .matrix.include" "$T/m.json"
printf '[1,2]\n' > "$T/m.json";                                                     suggest_refuses "a JSON array" "no non-empty .matrix.include" "$T/m.json"
matrix '"current"' '"trunk"' > "$T/m.json";                                         suggest_refuses "unknown form: trunk" 'unknown wpVersion form "trunk"' "$T/m.json"
matrix '"9.6.3"' > "$T/m.json";                                                     suggest_refuses "unknown form: bare version" 'unknown wpVersion form "9.6.3"' "$T/m.json"
matrix '"latest"' > "$T/m.json";                                                    suggest_refuses "unknown form: latest" 'unknown wpVersion form "latest"' "$T/m.json"
matrix '9.6' > "$T/m.json";                                                         suggest_refuses "unknown form: a number" 'unknown wpVersion form 9.6' "$T/m.json"
matrix 'null' > "$T/m.json";                                                        suggest_refuses "unknown form: null" 'unknown wpVersion form null' "$T/m.json"
printf '{"matrix":{"include":[{"id":1,"php":8.2}]}}\n' > "$T/m.json";               suggest_refuses "wpVersion missing" 'unknown wpVersion form null' "$T/m.json"
matrix '"WordPress/WordPress#master"' > "$T/m.json";                                suggest_refuses "a branch, not a release" "isn't WordPress/WordPress#x.y" "$T/m.json"
matrix '"WordPress/WordPress#9.6.3; rm -rf /"' > "$T/m.json";                       suggest_refuses "shell in the version" "isn't WordPress/WordPress#x.y" "$T/m.json"
matrix '"WordPress/WordPress#9.6.3\"x"' > "$T/m.json";                              suggest_refuses "an escaped quote" "isn't WordPress/WordPress#x.y" "$T/m.json"
matrix '"WordPress/WordPress#9.6.3\nx"' > "$T/m.json";                              suggest_refuses "a newline" "isn't WordPress/WordPress#x.y" "$T/m.json"
matrix '"Other/WordPress#9.6.3"' > "$T/m.json";                                     suggest_refuses "another repo" 'unknown wpVersion form "Other/WordPress#9.6.3"' "$T/m.json"
matrix '"https://wordpress.org/wordpress-9.6.3.zip"' > "$T/m.json";                 suggest_refuses "a URL" "unknown wpVersion form" "$T/m.json"
suggest_refuses "no such file" "no matrix file" "$T/none.json"
expect_fail "suggest: --golden without a file" "--golden needs a file" bash "$S" suggest --golden
expect_fail "suggest: unknown option" "unknown option --fetch" bash "$S" suggest --fetch
mutate '2s/^latest/newest/'; expect_fail "suggest: a broken pin file" "must be role latest" bash "$S" suggest "$T/bad.txt"
printf 'not json\n' > "$T/stable-check.json"; expect_fail "suggest: stable-check not JSON" "not a JSON object" bash "$S" suggest

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
