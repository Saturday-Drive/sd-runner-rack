#!/usr/bin/env bash
# Offline tests for images/wp/wp-test-setup and images/wp/wp-tests-config,
# against a fake /opt/wp tree and the real wp-db with fake MariaDB
# (images/wp/test-fakes.sh). No root, no network. Every refusal is proven to
# refuse. The real thing runs in images/test-wp-smoke.sh (built image).
# Run: bash images/test-wp-test-setup.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETUP="$HERE/wp/wp-test-setup"
CONFIG="$HERE/wp/wp-tests-config"
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
# shellcheck source=images/wp/test-fakes.sh
. "$HERE/wp/test-fakes.sh"
BASE="$(disk_scratch)" || { echo "no writable non-tmpfs directory (set SDRR_TEST_SCRATCH)"; exit 1; }
T="$(mktemp -d -p "$BASE")"
cleanup() { for p in "$T"/*/db/mysqld.pid; do [ -s "$p" ] && kill "$(cat "$p")" 2>/dev/null; done; chmod -R u+w "$T"; rm -rf "$T"; }
trap cleanup EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>"$T/err"; then bad "$name (expected failure)"
	elif ! grep -q -- "$want" "$T/err"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/err")"
	else ok; fi; }
make_fakes "$T/fakes"
export SDRR_WP_DB="$HERE/wp/wp-db" SDRR_WP_ROOT="$T/opt/wp"

# A fake image tree: two versions, laid out like the build makes it.
mkdir -p "$T/seed"; echo seed > "$T/seed/ibdata1"; tar -C "$T/seed" -cf "$T/seed.tar" .
for v in 9.9.9 9.8.1 9.7.5 9.6; do
	r="$T/opt/wp/$v"
	mkdir -p "$r/core/wp-includes" "$r/core/wp-content" "$r/tests/includes" "$r/tests/data"
	printf "<?php\n\$wp_version = '%s';\n" "$v" > "$r/core/wp-includes/version.php"
	echo '<?php' > "$r/tests/includes/bootstrap.php"; echo '<?php' > "$r/tests/wp-tests-config.php"
	cp "$T/seed.tar" "$r/db.tar.zst"
	# Identical files are hard links across versions in the image (wp-pins.sh link_identical).
	# Within a version too (WordPress ships many identical "Silence is golden" index.php files).
	if [ "$v" = 9.9.9 ]; then echo '<?php // Silence is golden.' > "$r/core/wp-content/index.php"
	else ln "$T/opt/wp/9.9.9/core/wp-content/index.php" "$r/core/wp-content/index.php"; fi
	ln "$r/core/wp-content/index.php" "$r/core/wp-includes/index.php"
done
chmod -R a-w "$T"/opt/wp/*/core   # read-only in the image
# Two roles and two golden rows (versions the golden E2E matrix pins).
printf 'latest 9.9.9 %s\nprevious 9.8.1 %s\ngolden 9.7.5 %s\ngolden 9.6 %s\n' "$(printf 'a%.0s' {1..40})" "$(printf 'b%.0s' {1..40})" "$(printf 'c%.0s' {1..40})" "$(printf 'd%.0s' {1..40})" > "$T/opt/wp/versions"

# --- setup by role ---------------------------------------------------------------
W1="$T/w1"; GH="$T/github_env"; : > "$GH"
if SDRR_WP_DIR="$W1" GITHUB_ENV="$GH" bash "$SETUP" latest > "$T/out" 2>"$T/err"; then ok; else bad "setup latest: $(cat "$T/err")"; fi
want="export WP_TESTS_DIR='$T/opt/wp/9.9.9/tests'
export WP_CORE_DIR='$W1/core'
export SDRR_WP_DB_SOCKET='$W1/db/mysqld.sock'
export WP_VERSION='9.9.9'
export WP_TESTS_SKIP_INSTALL='1'"
[ "$(cat "$T/out")" = "$want" ] && ok || bad "setup: exports: $(cat "$T/out")"
[ "$(cat "$GH")" = "$(printf 'WP_TESTS_DIR=%s\nWP_CORE_DIR=%s\nSDRR_WP_DB_SOCKET=%s\nWP_VERSION=9.9.9\nWP_TESTS_SKIP_INSTALL=1' "$T/opt/wp/9.9.9/tests" "$W1/core" "$W1/db/mysqld.sock")" ] && ok || bad "setup: GITHUB_ENV: $(cat "$GH")"
[ -f "$W1/core/wp-includes/version.php" ] && ok || bad "setup: core not copied"
touch "$W1/core/wp-content/upload-test" 2>/dev/null && ok || bad "setup: the core copy isn't writable"
# The copy is the job's own: no hard link back to the image's shared files.
[ "$(stat -c %h "$W1/core/wp-content/index.php")" = 1 ] && [ "$(stat -c %h "$W1/core/wp-includes/index.php")" = 1 ] && ok || bad "setup: the copy keeps the image's hard links"
echo changed > "$W1/core/wp-content/index.php" 2>/dev/null
grep -qF 'Silence is golden' "$T/opt/wp/9.8.1/core/wp-content/index.php" && ok || bad "setup: writing the copy changed another version in the image"
grep -qF 'Silence is golden' "$W1/core/wp-includes/index.php" && ok || bad "setup: writing one copied file changed another"
[ "$(cat "$W1/version")" = 9.9.9 ] && ok || bad "setup: version record"
[ "$(cat "$W1/db/data/ibdata1" 2>/dev/null)" = seed ] && ok || bad "setup: database not restored from the image's archive"
grep -qF "mariadb-install-db" "$FAKE_LOG" && bad "setup: ran the installer instead of restoring" || ok
bash "$HERE/wp/wp-db" status --dir "$W1/db" >/dev/null && ok || bad "setup: database not running"
# eval'd, as a job does.
( eval "$(cat "$T/out")"; [ "$WP_CORE_DIR" = "$W1/core" ] && [ "$WP_TESTS_SKIP_INSTALL" = 1 ] ) && ok || bad "setup: output doesn't eval"
expect_fail "setup: already set up" "already set up (WordPress 9.9.9)" env SDRR_WP_DIR="$W1" bash "$SETUP" previous
SDRR_WP_DIR="$W1" bash "$SETUP" stop >/dev/null 2>&1
bash "$HERE/wp/wp-db" status --dir "$W1/db" >/dev/null && bad "stop: still running" || ok

# --- by exact version, multisite, AIO off ------------------------------------------
: > "$FAKE_LOG"
if SDRR_WP_DIR="$T/w2" bash "$SETUP" 9.8.1 --multisite --no-native-aio > "$T/out" 2>"$T/err"; then ok; else bad "setup 9.8.1: $(cat "$T/err")"; fi
grep -qx "export WP_VERSION='9.8.1'" "$T/out" && ok || bad "setup by version: $(cat "$T/out")"
grep -qx "export WP_MULTISITE='1'" "$T/out" && ok || bad "multisite: no WP_MULTISITE"
grep -q WP_TESTS_SKIP_INSTALL "$T/out" && bad "multisite: still skips the install" || ok
grep -qF -- "--innodb-use-native-aio=0" "$FAKE_LOG" && ok || bad "--no-native-aio not passed to wp-db"
SDRR_WP_DIR="$T/w2" bash "$SETUP" stop >/dev/null 2>&1

# --- versions ------------------------------------------------------------------------
[ "$(bash "$SETUP" versions)" = "$(printf 'latest 9.9.9\nprevious 9.8.1\ngolden 9.7.5\ngolden 9.6')" ] && ok || bad "versions: $(bash "$SETUP" versions)"

# --- the golden E2E matrix's own values, passed unchanged --------------------------
by_name() { # <name> <wanted version>: set up by that name in a fresh dir, then stop
	local d; d="$(mktemp -d -p "$T")/w"
	if SDRR_WP_DIR="$d" bash "$SETUP" "$1" > "$T/out" 2>"$T/err"; then ok; else bad "setup '$1': $(cat "$T/err")"; fi
	grep -qx "export WP_VERSION='$2'" "$T/out" && ok || bad "setup '$1': want WordPress $2, got: $(cat "$T/out")"
	SDRR_WP_DIR="$d" bash "$SETUP" stop >/dev/null 2>&1
}
by_name current 9.9.9
by_name 'WordPress/WordPress#9.7.5' 9.7.5
by_name 'WordPress/WordPress#9.6' 9.6
by_name 'WordPress/WordPress#9.8.1' 9.8.1
by_name 9.7.5 9.7.5

# --- refusals: each one leaves `false` on stdout, so `eval` fails too ----------------
refused() { # <name> <wanted error> <env...> -- setup args
	local name="$1" want="$2"; shift 2
	expect_fail "$name" "$want" env "$@"
	[ "$(tail -n 1 "$T/out")" = false ] && ok || bad "$name: stdout doesn't end with false: $(cat "$T/out")"
}
refused "unknown version" "isn't baked into this image (it has: 9.9.9 (latest), 9.8.1 (previous), 9.7.5 (golden), 9.6 (golden))" SDRR_WP_DIR="$T/w3" bash "$SETUP" 9.0.0
refused "unknown role" "isn't baked" SDRR_WP_DIR="$T/w3" bash "$SETUP" minimum
# Anything not baked still fails, in the matrix's form too; no other form.
refused "golden form, not baked" "WordPress 'WordPress/WordPress#9.5.1' isn't baked" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'WordPress/WordPress#9.5.1'
refused "golden is no role name" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" golden
refused "golden form with a role" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'WordPress/WordPress#latest'
refused "golden form, a branch" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'WordPress/WordPress#master'
refused "golden form, empty" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'WordPress/WordPress#'
refused "another repo" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'Other/WordPress#9.7.5'
refused "shell in the name" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" 'WordPress/WordPress#9.7.5;id'
refused "a path" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" '../9.7.5'
refused "trunk" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" trunk
refused "Current, wrong case" "isn't latest, previous, minimum, current" SDRR_WP_DIR="$T/w3" bash "$SETUP" Current
[ ! -e "$T/w3" ] && ok || bad "unknown version: created the work dir"
( set -e; eval "$(SDRR_WP_DIR="$T/w3" bash "$SETUP" 9.0.0 2>/dev/null)"; echo "carried on" ) > "$T/evalout" 2>&1
grep -q "carried on" "$T/evalout" && bad "eval of a failed setup carried on under set -e" || ok
mv "$T/opt/wp/9.8.1/db.tar.zst" "$T/keep"
refused "incomplete image" "incomplete: no .*db.tar.zst" SDRR_WP_DIR="$T/w4" bash "$SETUP" previous
mv "$T/keep" "$T/opt/wp/9.8.1/db.tar.zst"
refused "root" "refusing to run as root" FAKE_ID_U=0 SDRR_WP_DIR="$T/w5" bash "$SETUP" latest
refused "work dir with a quote" "must be absolute" "SDRR_WP_DIR=$T/it's" bash "$SETUP" latest
refused "relative work dir" "must be absolute" SDRR_WP_DIR=rel/dir bash "$SETUP" latest
refused "not the wp flavor" "this isn't the wp image flavor" SDRR_WP_ROOT="$T/none" SDRR_WP_DIR="$T/w6" bash "$SETUP" latest
refused "unknown option" "unknown option" SDRR_WP_DIR="$T/w6" bash "$SETUP" latest --listen
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ] && [ -w /dev/shm ]; then
	S="$(mktemp -d -p /dev/shm)"
	refused "tmpfs work dir" "on tmpfs (RAM)" SDRR_WP_DIR="$S/wp" bash "$SETUP" latest
	[ ! -e "$S/wp" ] && ok || bad "tmpfs: copied core before refusing"
	rm -rf "$S"
else
	echo "no writable tmpfs /dev/shm here: tmpfs refusal not run"
fi

# --- wp-tests-config -----------------------------------------------------------------
bash "$CONFIG" > "$T/cfg.php" && ok || bad "wp-tests-config: defaults"
grep -qF "define( 'DB_HOST', 'localhost:' . \$sdrr_env( 'SDRR_WP_DB_SOCKET', '/tmp/sdrr-wp/db/mysqld.sock' ) );" "$T/cfg.php" && ok || bad "wp-tests-config: default socket"
grep -qF "\$table_prefix = 'wptests_';" "$T/cfg.php" && ok || bad "wp-tests-config: table prefix"
grep -qiE "DB_HOST', '[0-9]|127\.0\.0\.1|:3306" "$T/cfg.php" && bad "wp-tests-config: a TCP host" || ok
bash "$CONFIG" --core-dir /srv/wp --socket /run/x.sock --db other_db > "$T/cfg2.php" && ok || bad "wp-tests-config: options"
grep -qF "'WP_CORE_DIR', '/srv/wp'" "$T/cfg2.php" && grep -qF "'/run/x.sock'" "$T/cfg2.php" && grep -qF "'DB_NAME', 'other_db'" "$T/cfg2.php" && ok || bad "wp-tests-config: options not used"
expect_fail "config: quote in a path" "must be absolute" bash "$CONFIG" --core-dir "/srv/w'p"
expect_fail "config: relative socket" "must be absolute" bash "$CONFIG" --socket run/x.sock
expect_fail "config: bad db name" "database name" bash "$CONFIG" --db "x;drop"
if command -v php >/dev/null 2>&1; then
	php -l "$T/cfg.php" >/dev/null 2>&1 && ok || bad "wp-tests-config: not valid PHP"
	got="$(WP_CORE_DIR=/x/core SDRR_WP_DB_SOCKET=/x/s.sock php -r "require '$T/cfg.php'; echo ABSPATH, '|', DB_HOST, '|', DB_NAME;")"
	[ "$got" = "/x/core/|localhost:/x/s.sock|wordpress_test" ] && ok || bad "wp-tests-config: env not read: $got"
	got="$(env -u WP_CORE_DIR -u SDRR_WP_DB_SOCKET php -r "require '$T/cfg.php'; echo ABSPATH, '|', DB_HOST;")"
	[ "$got" = "/tmp/sdrr-wp/core/|localhost:/tmp/sdrr-wp/db/mysqld.sock" ] && ok || bad "wp-tests-config: defaults: $got"
else
	echo "php missing: wp-tests-config PHP checks not run"
fi

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
