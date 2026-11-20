#!/usr/bin/env bash
# Build time only (images/flavors.Dockerfile, wp target), as the job user:
# make the pre-installed test database for each baked WordPress version, so a
# job restores it (wp-test-setup) instead of running the installer
# (docs/WP-TESTING.md 2.5).
#
#   bake-db.sh <wp root, /opt/wp> <out dir>
#
# For each version in <root>/versions: start a fresh MariaDB with the job's
# own settings (wp-db, mariadb.cnf), create the test database, run the test
# library's OWN installer (tests/includes/install.php, exactly what the
# bootstrap runs when WP_TESTS_SKIP_INSTALL isn't set; `wp core install`
# would write a different site), check the result, check the core version
# with wp-cli, stop the server cleanly (no recovery needed on restore) and
# write <out>/<version>.tar.zst. Any failure fails the build.
set -euo pipefail
shopt -s inherit_errexit

root="$1" out="$2"
die() { printf 'bake-db: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" != 0 ] || die "run as the job user, not root"
work="$(mktemp -d)"; trap 'wp-db stop --dir "$work/db" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

while read -r role v _; do
	src="$root/$v"
	rm -rf "$work/db"
	wp-db start --dir "$work/db" --timeout 120
	sock="$work/db/mysqld.sock"
	mariadb --no-defaults --socket="$sock" -e 'CREATE DATABASE wordpress_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'
	WP_CORE_DIR="$src/core" SDRR_WP_DB_SOCKET="$sock" \
		php "$src/tests/includes/install.php" "$src/tests/wp-tests-config.php" no_ms_tests no_core_tests
	# The installed site is the one the test library expects.
	got="$(mariadb --no-defaults --socket="$sock" -N -B -e "SELECT option_value FROM wordpress_test.wptests_options WHERE option_name = 'siteurl'")"
	[ "$got" = "http://example.org" ] || die "$v: siteurl is '$got', expected http://example.org"
	want_db="$(sed -nE 's/^\$wp_db_version = ([0-9]+);$/\1/p' "$src/core/wp-includes/version.php")"
	got="$(mariadb --no-defaults --socket="$sock" -N -B -e "SELECT option_value FROM wordpress_test.wptests_options WHERE option_name = 'db_version'")"
	[ -n "$want_db" ] && [ "$got" = "$want_db" ] || die "$v: db_version is '$got', core says '$want_db'"
	got="$(wp --path="$src/core" core version 2>/dev/null)"
	[ "$got" = "$v" ] || die "$v: wp-cli reads core version '$got'"
	wp-db stop --dir "$work/db" --clean
	tar -C "$work/db/data" -cf - . | zstd -q -19 -o "$out/$v.tar.zst"
	echo "bake-db: WordPress $v ($role): database baked, $(du -h "$out/$v.tar.zst" | cut -f1) compressed"
done < "$root/versions"
