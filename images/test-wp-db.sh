#!/usr/bin/env bash
# Offline tests for images/wp/wp-db (fakes for MariaDB and zstd from
# images/wp/test-fakes.sh; no database, no root, no network). Every refusal
# is proven to refuse. The real server is tested in the built image by
# images/test-flavors-runtime.sh and images/test-wp-smoke.sh.
# Run: bash images/test-wp-db.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W="$HERE/wp/wp-db"
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
# shellcheck source=images/wp/test-fakes.sh
. "$HERE/wp/test-fakes.sh"
BASE="$(disk_scratch)" || { echo "no writable non-tmpfs directory (set SDRR_TEST_SCRATCH)"; exit 1; }
T="$(mktemp -d -p "$BASE")"
cleanup() { for p in "$T"/*/mysqld.pid "$T"/*/*/mysqld.pid; do [ -s "$p" ] && kill "$(cat "$p")" 2>/dev/null; done; rm -rf "$T"; }
trap cleanup EXIT
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }
expect_ok()   { local name="$1"; shift; if "$@" >"$T/out" 2>&1; then ok; else bad "$name (expected success): $(cat "$T/out")"; fi; }
expect_fail() { local name="$1" want="$2"; shift 2
	if "$@" >"$T/out" 2>&1; then bad "$name (expected failure)"
	elif ! grep -q -- "$want" "$T/out"; then bad "$name: wrong error, wanted '$want', got: $(cat "$T/out")"
	else ok; fi; }
make_fakes "$T/fakes"
logged() { grep -qF -- "$1" "$FAKE_LOG"; }

# --- a fresh datadir: installed, started, ready, stopped ----------------------
D="$T/a/db"
expect_ok "start: fresh datadir" bash "$W" start --dir "$D"
logged "mariadb-install-db --no-defaults --datadir=$D/data" && ok || bad "start: mariadb-install-db not run on an empty datadir"
logged "mariadbd --defaults-file=$SDRR_WP_DB_CNF --datadir=$D/data --socket=$D/mysqld.sock --pid-file=$D/mysqld.pid --log-error=$D/mysqld.err" && ok || bad "start: server args: $(grep '^mariadbd' "$FAKE_LOG")"
logged "--innodb-use-native-aio=0" && bad "start: native AIO turned off by default" || ok
[ "$(stat -c %a "$D")" = 700 ] && ok || bad "start: $D mode $(stat -c %a "$D"), want 700"
[ "$(bash "$W" status --dir "$D")" = "running (pid $(cat "$D/mysqld.pid"), socket $D/mysqld.sock)" ] && ok || bad "status: $(bash "$W" status --dir "$D")"
[ "$(bash "$W" socket --dir "$D")" = "$D/mysqld.sock" ] && ok || bad "socket path"
expect_fail "start: already running" "already running" bash "$W" start --dir "$D"
expect_ok "stop" bash "$W" stop --dir "$D"
logged "SET GLOBAL innodb_fast_shutdown = 1; SHUTDOWN" && ok || bad "stop: no fast SHUTDOWN"
if bash "$W" status --dir "$D" >/dev/null; then bad "status: running after stop"; else ok; fi
expect_ok "stop: not running is fine" bash "$W" stop --dir "$D"
: > "$FAKE_LOG"
expect_ok "start: existing datadir, no reinstall" bash "$W" start --dir "$D"
logged "mariadb-install-db" && bad "start: reinstalled over an existing datadir" || ok
expect_ok "stop --clean" bash "$W" stop --dir "$D" --clean
logged "SET GLOBAL innodb_fast_shutdown = 0; SHUTDOWN" && ok || bad "stop --clean: no slow shutdown"

# --- restore -------------------------------------------------------------------
mkdir -p "$T/seed"; echo seed > "$T/seed/ibdata1"; tar -C "$T/seed" -cf "$T/db.tar.zst" .
: > "$FAKE_LOG"
D="$T/b/db"
expect_ok "start --restore" bash "$W" start --dir "$D" --restore "$T/db.tar.zst"
[ "$(cat "$D/data/ibdata1" 2>/dev/null)" = seed ] && ok || bad "restore: datadir not unpacked"
logged "mariadb-install-db" && bad "restore: ran the installer too" || ok
bash "$W" stop --dir "$D" >/dev/null 2>&1
expect_fail "restore over a datadir" "isn't empty" bash "$W" start --dir "$D" --restore "$T/db.tar.zst"
expect_fail "restore: missing archive" "no database archive" bash "$W" start --dir "$T/c/db" --restore "$T/nope.tar.zst"
expect_fail "--restore outside start" "start only" bash "$W" ready --dir "$D" --restore "$T/db.tar.zst"

# --- native AIO off, two ways ---------------------------------------------------
: > "$FAKE_LOG"
expect_ok "start --no-native-aio" bash "$W" start --dir "$T/d/db" --no-native-aio
logged "--innodb-use-native-aio=0" && ok || bad "--no-native-aio not passed on"
bash "$W" stop --dir "$T/d/db" >/dev/null 2>&1; : > "$FAKE_LOG"
expect_ok "SDRR_WP_DB_NATIVE_AIO=0" env SDRR_WP_DB_NATIVE_AIO=0 bash "$W" start --dir "$T/e/db"
logged "--innodb-use-native-aio=0" && ok || bad "SDRR_WP_DB_NATIVE_AIO=0 not passed on"
bash "$W" stop --dir "$T/e/db" >/dev/null 2>&1

# --- the default dir follows SDRR_WP_DIR ------------------------------------------
expect_ok "start: default dir" env SDRR_WP_DIR="$T/f" bash "$W" start
[ -s "$T/f/db/mysqld.pid" ] && ok || bad "default dir: not under SDRR_WP_DIR/db"
env SDRR_WP_DIR="$T/f" bash "$W" stop >/dev/null 2>&1

# --- refusals ----------------------------------------------------------------------
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ] && [ -w /dev/shm ]; then
	S="$(mktemp -d -p /dev/shm)"
	expect_fail "tmpfs datadir" "on tmpfs (RAM)" bash "$W" start --dir "$S/db"
	[ ! -e "$S/db" ] && ok || bad "tmpfs: created $S/db before refusing"
	ln -s "$S" "$T/link"
	expect_fail "a link into tmpfs" "on tmpfs (RAM)" bash "$W" start --dir "$T/link/db"
	expect_fail "check-dir: tmpfs" "on tmpfs (RAM)" bash "$W" check-dir "$S/x/y"
	rm -rf "$S" "$T/link"
else
	echo "no writable tmpfs /dev/shm here: tmpfs refusals not run"
fi
expect_ok "check-dir: disk" bash "$W" check-dir "$T/new/dir"
expect_fail "check-dir: relative" "absolute path" bash "$W" check-dir rel/dir
expect_fail "--dir relative" "absolute path" bash "$W" start --dir rel/db
expect_fail "root" "refusing to run as root" env FAKE_ID_U=0 bash "$W" start --dir "$T/g/db"
[ ! -e "$T/g" ] && ok || bad "root: created the dir before refusing"
expect_fail "server exits at start" "exited before it was ready" env FAKE_MARIADBD=die bash "$W" start --dir "$T/h/db"
grep -q "fake: can't start" "$T/out" && ok || bad "early exit: the error log isn't shown"
expect_fail "server never answers" "didn't answer" env FAKE_NOT_READY=1 bash "$W" start --dir "$T/i/db" --timeout 1
[ -s "$T/i/db/mysqld.pid" ] && kill "$(cat "$T/i/db/mysqld.pid")" 2>/dev/null
expect_fail "socket path too long" "too long" bash "$W" start --dir "$T/$(printf 'x%.0s' {1..110})/db"
expect_fail "no option file" "no option file" env SDRR_WP_DB_CNF="$T/none.cnf" bash "$W" start --dir "$T/j/db"
expect_fail "bad timeout" "whole seconds" bash "$W" start --dir "$T/k/db" --timeout 0
expect_fail "unknown option" "unknown option" bash "$W" start --dir "$T/k/db" --listen
expect_fail "unknown command" "usage" bash "$W" serve

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
