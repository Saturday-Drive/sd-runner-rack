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
	SDRR_WP_VERSION_API="file://$T/version-check.json"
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
{ cat "$T/pins.txt"; row minimum 9.7; } > "$T/bad.txt"; expect_fail "check: a fourth row" "only 3 rows" bash "$S" check "$T/bad.txt"
mutate '2s/ ([0-9a-f]{64}) / \1x /';         expect_fail "check: a 65-hex hash" "core_sha256 must be" bash "$S" check "$T/bad.txt"
mutate '2s/$/ extra/';                       expect_fail "check: trailing column" "too many columns" bash "$S" check "$T/bad.txt"
mutate '2s/ [0-9a-f]{64} / abc /';           expect_fail "check: short core sha256" "core_sha256 must be" bash "$S" check "$T/bad.txt"
mutate '2s/ ([0-9a-f]{40}) / \U\1 /';        expect_fail "check: uppercase sha1" "core_sha1 must be" bash "$S" check "$T/bad.txt"
mutate "2s/ $(commit_for 9.9.9) / $(commit_for 9.9.9 | cut -c1-12) /"; expect_fail "check: short commit" "full 40-hex commit" bash "$S" check "$T/bad.txt"
mutate '2s/ 9\.9\.9 / latest /';             expect_fail "check: bad version" "isn't x.y or x.y.z" bash "$S" check "$T/bad.txt"
mutate '3s/ 9\.8\.1 / 9.9.9 /';              expect_fail "check: a version twice" "pinned twice" bash "$S" check "$T/bad.txt"
expect_fail "check: no file" "no pin file" bash "$S" check "$T/missing.txt"

# --- fetch ------------------------------------------------------------------
expect_ok "fetch: good pins" bash "$S" fetch "$T/pins.txt" "$T/fetched"
[ "$(cat "$T/fetched/versions" 2>/dev/null)" = "$(printf 'latest 9.9.9 %s\nprevious 9.8.1 %s\nminimum 9.7 %s' "$(commit_for 9.9.9)" "$(commit_for 9.8.1)" "$(commit_for 9.7)")" ] && ok || bad "fetch: versions file: $(cat "$T/fetched/versions" 2>&1)"
[ -f "$T/fetched/9.9.9/core/wp-includes/version.php" ] && [ -f "$T/fetched/9.9.9/core/index.php" ] && ok || bad "fetch: core not unpacked at <v>/core"
[ -f "$T/fetched/9.7/tests/includes/bootstrap.php" ] && [ -f "$T/fetched/9.7/tests/data/themedir1/style.css" ] && ok || bad "fetch: test library not unpacked at <v>/tests"
[ ! -e "$T/fetched/9.7/tests/tests" ] && [ ! -e "$T/fetched/9.7/tests/src" ] && ok || bad "fetch: took more than includes and data"
expect_fail "fetch: out dir not empty" "must be empty" bash "$S" fetch "$T/pins.txt" "$T/fetched"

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

# --- suggest --------------------------------------------------------------------
printf '{"offers":[{"version":"9.9.10"},{"version":"9.9.10"},{"version":"9.8.1"},{"version":"9.8.0"},{"version":"9.10.2"},{"version":"9.7"}]}\n' > "$T/version-check.json"
[ "$(bash "$S" suggest 2>&1)" = "$(printf 'latest 9.10.2\nprevious 9.9.10')" ] && ok || bad "suggest: numeric branch order: $(bash "$S" suggest 2>&1)"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
