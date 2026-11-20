#!/usr/bin/env bash
# A real WordPress integration run in the built wp flavor (docs/WP-TESTING.md
# 2.5): for each baked version, `wp-test-setup` then a WP_UnitTestCase suite
# (images/wp/smoke/) against the pre-installed database, run as a job would
# run it: read-only root, all capabilities dropped, no-new-privileges, NO
# network, fresh scratch dirs on the four writable paths.
#
#   bash images/test-wp-smoke.sh [image]     (default sdrr-flavor/wp:dev)
#
# Needs Docker and the built image (skips, exit 0, when either is missing),
# and network on the HOST for two test tools, each checked against the
# SHA-256 pinned below before use (refused on mismatch). They are mounted
# into the job's scratch for this test only, never baked into an image: a
# plugin's own Composer dev dependencies bring them in real jobs.
#   PHPUnit 9.6.39 phar          https://phar.phpunit.de/phpunit-9.6.39.phar
#   Yoast PHPUnit Polyfills 1.1.5 (wordpress-develop requires ^1.1.0), the
#   codeload tarball of tag 1.1.5's commit 41aaac462fbd80feb8dd129e489f4bbc53fe26b0
# Both hashes computed 2026-11-20.
set -uo pipefail
IMG="${1:-sdrr-flavor/wp:dev}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PHPUNIT_URL=https://phar.phpunit.de/phpunit-9.6.39.phar
PHPUNIT_SHA256=4c744cafd21b1a1f85f2a05e764fadba001a7e0758e2369fff71748988aa2187
POLY_COMMIT=41aaac462fbd80feb8dd129e489f4bbc53fe26b0
POLY_URL="https://codeload.github.com/Yoast/PHPUnit-Polyfills/tar.gz/$POLY_COMMIT"
POLY_SHA256=56a1f6bad49137c04855cd33f74618acb16ceecee106b2e81658880d61e6ea49

pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

command -v docker >/dev/null 2>&1 || { echo "docker missing: skipped"; exit 0; }
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "$IMG not built: skipped"; exit 0; }

# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
# Job scratch must be on disk: wp-db refuses tmpfs, as the rack does.
BASE="$(disk_scratch)" || { echo "no writable non-tmpfs directory for job scratch (set SDRR_TEST_SCRATCH)"; exit 1; }
T="$(mktemp -d -p "$BASE")"; trap 'rm -rf "$T"' EXIT
get() { # <url> <sha256> <out>
	curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --retry 3 -o "$3" "$1" || { echo "download failed: $1"; exit 1; }
	local got; got="$(sha256sum "$3" | cut -d' ' -f1)"
	[ "$got" = "$2" ] || { echo "REFUSED: $1 has SHA-256 $got, pinned $2"; exit 1; }
}
get "$PHPUNIT_URL" "$PHPUNIT_SHA256" "$T/phpunit.phar"
get "$POLY_URL" "$POLY_SHA256" "$T/poly.tar.gz"
mkdir -p "$T/tools/polyfills"
tar -xzf "$T/poly.tar.gz" -C "$T/tools/polyfills" --strip-components=1 --no-same-owner
mv "$T/phpunit.phar" "$T/tools/phpunit.phar"

# run_job <shell command>: the job container, with the smoke plugin and the
# tools copied into its _work scratch (as a checkout and a composer install
# would put them there).
run_job() {
	local s; s="$(mktemp -d -p "$T")"
	mkdir -p "$s/work" "$s/diag" "$s/cfg" "$s/tmp"
	cp -R "$HERE/wp/smoke" "$s/work/smoke"; cp -R "$T/tools" "$s/work/tools"
	chmod -R a+rwX "$s"   # non-root dev host: the job is uid 61000
	docker run --rm --pull never --network none --read-only --cap-drop ALL \
		--security-opt no-new-privileges --pids-limit 512 --user 61000:61000 \
		-v "$s/work:/home/runner/_work" -v "$s/diag:/home/runner/_diag" \
		-v "$s/cfg:/home/runner/_cfg" -v "$s/tmp:/tmp" \
		"$IMG" bash -c "$1" 2>&1
	local rc=$?
	docker run --rm --pull never --network none --user 0:0 -v "$s:/s" "$IMG" sh -c 'rm -rf /s/*' >/dev/null 2>&1
	rm -rf "$s"
	return $rc
}

# <role> <php version> [extra wp-test-setup flags]
smoke() {
	local role="$1" php="$2" flags="${3:-}" out
	out="$(run_job "set -e
		export PATH=/opt/php/$php/bin:\$PATH
		eval \"\$(wp-test-setup $role $flags)\"
		cd /home/runner/_work/smoke
		SDRR_POLYFILLS=/home/runner/_work/tools/polyfills php /home/runner/_work/tools/phpunit.phar
		wp-test-setup stop")"
	local rc=$?
	# Labelled without sed: a version name like WordPress/WordPress#x.y.z has a slash.
	local label="$role php$php${flags:+ $flags}" line
	while IFS= read -r line; do printf '  [%s] %s\n' "$label" "$line"; done <<< "$out"
	if [ "$rc" = 0 ] && grep -qE '^OK \(6 tests, [0-9]+ assertions\)$' <<< "$out"; then ok; else bad "$role on PHP $php${flags:+ ($flags)}: exit $rc"; fi
}

smoke latest 8.3
smoke previous 8.5
smoke minimum 8.0
# The golden E2E matrix's pinned versions, one in its own form.
smoke 7.0.4 8.3
smoke WordPress/WordPress#6.9.7 8.2
smoke latest 8.3 --no-native-aio
# Multisite: the bootstrap runs its own installer (offline) for the network.
smoke minimum 8.3 --multisite

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
