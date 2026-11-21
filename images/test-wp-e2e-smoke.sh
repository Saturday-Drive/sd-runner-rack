#!/usr/bin/env bash
# The wp-e2e flavor's real end-to-end check: inside the built image, run as a
# rack job is (read-only root, no capabilities, no-new-privileges, NO network,
# uid 61000, fresh scratch on disk), wp-e2e-setup serves a baked WordPress on
# 127.0.0.1 and the baked Cypress runs images/wp-e2e/smoke/ against it in
# the baked browsers: front page with the chosen theme, a wp-admin login, a
# REST and a pretty-permalink route, and a second spec file in the same run
# (each run must get past the switch to its second spec file: Chrome 158 with
# Cypress < 16.3.0 stops there). Nothing is downloaded: the smoke project
# uses the toolkit's locked node_modules from the image.
# Needs Docker and the built image; skips (exit 0) when either is missing.
# Run: bash images/test-wp-e2e-smoke.sh [image]   (default sdrr-flavor/wp-e2e:dev)
set -uo pipefail
IMG="${1:-sdrr-flavor/wp-e2e:dev}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=images/check-lib.sh
. "$HERE/check-lib.sh"
command -v docker >/dev/null 2>&1 || { echo "docker missing: skipped"; exit 0; }
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "$IMG not built: skipped"; exit 0; }
SCRATCH="$(disk_scratch)" || { echo "no writable non-tmpfs directory for job scratch (set SDRR_TEST_SCRATCH)"; exit 1; }
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# One run: <wp> <php> <theme> <browser...>. Prints the job's output.
smoke() {
	local wp="$1" php="$2" theme="$3"; shift 3
	local s rc; s="$(mktemp -d -p "$SCRATCH")"
	mkdir -p "$s/work" "$s/diag" "$s/cfg" "$s/tmp"; chmod 0777 "$s"/*
	docker run --rm --pull never --network none --read-only --cap-drop ALL \
		--security-opt no-new-privileges --pids-limit 1024 --user 61000:61000 \
		-v "$s/work:/home/runner/_work" -v "$s/diag:/home/runner/_diag" \
		-v "$s/cfg:/home/runner/_cfg" -v "$s/tmp:/tmp" \
		-v "$HERE/wp-e2e/smoke:/sdrr-smoke:ro" \
		-e WP="$wp" -e PHPV="$php" -e THEME="$theme" -e BROWSERS="$*" \
		"$IMG" bash -c '
			set -euo pipefail
			eval "$(wp-e2e-setup "$WP" "$PHPV" --theme "$THEME")"
			# What the toolkit gets as --wp-cli-prefix runs wp-cli on the chosen PHP.
			${SDRR_WP_CLI_PREFIX}wp eval "echo \"php=\", PHP_MAJOR_VERSION, \".\", PHP_MINOR_VERSION, \" theme=\", get_stylesheet(), PHP_EOL;"
			cp -R /sdrr-smoke /home/runner/_work/smoke && cd /home/runner/_work/smoke
			ln -s "$SDRR_WP_E2E_TOOLKIT/node_modules" node_modules
			for b in $BROWSERS; do
				echo "== cypress run --browser $b"
				npx --no-install cypress run --browser "$b" --env THEME="$THEME" 2>&1
				echo "rc=${PIPESTATUS[0]}"
			done
			wp-e2e-setup stop' 2>&1
	rc=$?
	docker run --rm --pull never --network none --user 0:0 -v "$s:/s" "$IMG" sh -c 'rm -rf /s/*' >/dev/null 2>&1
	rmdir "$s"/* "$s" 2>/dev/null
	return $rc
}

check_run() { # <name> <wp> <php> <theme> <browser...>
	local name="$1"; shift
	local out t0; t0="$(date +%s)"
	out="$(smoke "$@")"; local rc=$?
	printf '%s\n' "$out" | sed "s/^/[$name] /"
	echo "[$name] took $(( $(date +%s) - t0 )) s"
	[ "$rc" = 0 ] && ok || bad "$name: the job failed (rc $rc)"
	out_contains "$out" "php=$2 theme=$3" && ok || bad "$name: wp-cli via the prefix didn't run on PHP $2 with theme $3"
	local b n=0
	shift 3
	for b in "$@"; do
		n=$((n + 1))
		out_contains "$out" "== cypress run --browser $b" && ok || bad "$name: $b never ran"
	done
	# Every browser run started both spec files, passed all four tests in them
	# and exited 0. The pass count is what catches Chrome 158 + Cypress < 16.3.0:
	# that run prints the second "Running:" line, then dies with "* is not a
	# valid URL" (checked against a 158 image, 2026-11-21).
	[ "$(printf '%s\n' "$out" | grep -cE 'Running: +[a-z]+\.cy\.js +\(2 of 2\)')" = "$n" ] && ok || bad "$name: not every run started two spec files"
	[ "$(printf '%s\n' "$out" | grep -c '^rc=0$')" = "$n" ] && ok || bad "$name: a cypress run failed"
	[ "$(printf '%s\n' "$out" | grep -cE 'All specs passed! +[^ ]+ +4 +4 ')" = "$n" ] && ok || bad "$name: not every run passed 4 tests in 2 spec files"
}

check_run "latest php8.3" latest 8.3 twentytwentyfive chrome-for-testing electron
check_run "minimum php8.1" minimum 8.1 twentytwentythree chrome-for-testing
# A golden E2E matrix row, its values unchanged (nf-workflows e2e-matrix.json id 3).
check_run "golden 6.9.7 php8.2" "WordPress/WordPress#6.9.7" 8.2 twentytwentythree chrome-for-testing

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
