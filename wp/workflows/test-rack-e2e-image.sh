#!/usr/bin/env bash
# rack-e2e.yml's own run: steps, inside the built wp-e2e image, run as a rack
# job is (read-only root, no capabilities, no-new-privileges, NO network,
# uid 61000, fresh scratch on disk), against wp/workflows/fixtures/e2e-plugin:
# Check inputs, PHP from the image, the JS install (the fixture's private git
# toolkit dependency dropped, nothing downloaded), then the E2E step:
# wp-e2e-setup, the checkout as the plugin, the toolkit's setup for an
# external site, the toolkit's packages linked in, and a real Cypress run of
# the fixture's spec (wp-cli prefix, a relative seed path, the plugin active,
# no token in Cypress's environment). The steps get fake token variables in
# their environment, as a runner might have; the spec proves none arrives.
# Then the refusals that must stop the job before any of that (an unbaked
# WordPress, a bad browser) and a failing spec failing the job.
#
# The steps come from rack-e2e.yml itself through wp/workflows/rack-e2e-steps.ts,
# so what runs is what the template says. Needs Docker and the built image;
# skips (exit 0) when either is missing.
# Run: bash wp/workflows/test-rack-e2e-image.sh [image]   (default sdrr-flavor/wp-e2e:dev)
set -uo pipefail
IMG="${1:-sdrr-flavor/wp-e2e:dev}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
# shellcheck source=images/check-lib.sh
. "$ROOT/images/check-lib.sh"
command -v docker >/dev/null 2>&1 || { echo "docker missing: skipped"; exit 0; }
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "$IMG not built: skipped"; exit 0; }
SCRATCH="$(disk_scratch)" || { echo "no writable non-tmpfs directory for job scratch (set SDRR_TEST_SCRATCH)"; exit 1; }
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# One job: <ctx.json> [spec-edit]. The driver runs in the image; prints its output.
job() {
	local ctx="$1" edit="${2:-}" s rc
	s="$(mktemp -d -p "$SCRATCH")"
	mkdir -p "$s/work" "$s/diag" "$s/cfg" "$s/tmp"; chmod 0777 "$s"/*
	cp -R "$HERE/fixtures/e2e-plugin" "$s/work/repo"
	[ -z "$edit" ] || printf '%s\n' "$edit" >> "$s/work/repo/cypress/e2e/fixture.test.js"
	chmod -R a+rwX "$s/work/repo"
	node "$HERE/rack-e2e-steps.ts" "$ctx" > "$s/work/driver.sh" || { echo "driver not generated"; return 99; }
	docker run --rm --pull never --network none --read-only --cap-drop ALL \
		--security-opt no-new-privileges --pids-limit 1024 --user 61000:61000 \
		-v "$s/work:/home/runner/_work" -v "$s/diag:/home/runner/_diag" \
		-v "$s/cfg:/home/runner/_cfg" -v "$s/tmp:/tmp" \
		-e SDRR_STEPS_DIR=/home/runner/_work/.steps \
		-e GITHUB_TOKEN=ghs_FAKE_RUNNER_TOKEN -e CYPRESS_GITHUB_TOKEN=ghs_FAKE_CYPRESS_TOKEN \
		-e ACTIONS_RUNTIME_TOKEN=FAKE_RUNTIME_TOKEN -e NPM_TOKEN=npm_FAKE \
		"$IMG" bash /home/runner/_work/driver.sh 2>&1
	rc=$?
	# What the steps left in the checkout, for the checks below.
	[ ! -f "$s/work/repo/cypress.config.js" ] || { echo "--- cypress.config.js env:"; grep -E "precli|baseUrl|TOKEN|absolutePath" "$s/work/repo/cypress.config.js"; }
	echo "--- package.json devDependencies: $(node -p 'JSON.stringify(require(process.argv[1]).devDependencies ?? {})' "$s/work/repo/package.json")"
	docker run --rm --pull never --network none --user 0:0 -v "$s:/s" "$IMG" sh -c 'rm -rf /s/*' >/dev/null 2>&1
	rmdir "$s"/* "$s" 2>/dev/null
	return $rc
}

ctx() { # <file> <wpVersion> <php> <theme> <browser> [spec]
	cat > "$1" <<EOF
{
  "workspace": "/home/runner/_work/repo",
  "inputs": { "plugin-slug": "sdrr-e2e-fixture", "working-directory": ".", "spec": "${6:-cypress/e2e/**/*.test.js}",
    "browser": "$5", "max-parallel": 3, "composer": false, "install-js": true, "build-command": "", "test-data": "none",
    "matrix": "" },
  "matrix": { "wpVersion": "$2", "php": $3, "theme": "$4" },
  "strategy": { "job-total": 5 }
}
EOF
}

T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT

check_job() { # <name> <spec files that must run> <ctx args...>
	local name="$1" nspecs="$2"; shift 2
	ctx "$T/ctx.json" "$@"
	local out t0; t0="$(date +%s)"
	out="$(job "$T/ctx.json")"; local rc=$?
	printf '%s\n' "$out" | sed "s/^/[$name] /"
	echo "[$name] took $(( $(date +%s) - t0 )) s"
	[ "$rc" = 0 ] && ok || bad "$name: the job failed (rc $rc)"
	local step
	for step in "Check inputs: ok" "PHP from the image: ok" "composer install (no dev): skipped" \
		"JS dependencies (public registry, no install scripts): ok" "Build: skipped" \
		"WordPress (baked), test data and Cypress: ok" "Upload Cypress screenshots and the site's logs: would upload"; do
		out_contains "$out" "$step" && ok || bad "$name: no '$step'"
	done
	out_contains "$out" "All specs passed!" && ok || bad "$name: the fixture specs didn't pass"
	out_contains "$out" "($nspecs of $nspecs)" && ok || bad "$name: not $nspecs spec file(s) run"
	out_contains "$out" "precli: 'env -C /tmp/sdrr-wp/core '" && ok || bad "$name: cypress.config.js precli"
	out_contains "$out" "baseUrl: 'http://127.0.0.1:8888'" && ok || bad "$name: cypress.config.js baseUrl"
	out_contains "$out" "GITHUB_TOKEN: ''," && ok || bad "$name: cypress.config.js GITHUB_TOKEN not empty"
	if out_contains "$out" "FAKE_"; then bad "$name: a fake token value appears in the output"; else ok; fi
	out_contains "$out" "package.json devDependencies: {}" && ok || bad "$name: the toolkit dependency was not dropped"
}

# A golden E2E matrix row (nf-workflows e2e-matrix.json id 3), its values
# unchanged (php as the JSON number), both spec files in Electron (the
# default); then a current row in Chrome for Testing on one spec file (Chrome
# for Testing 158 with Cypress 14.5.4 stops at a run's second spec file:
# "* is not a valid URL", dev box 2026-11-21).
check_job "golden 6.9.7 php8.2 electron" 2 "WordPress/WordPress#6.9.7" 8.2 twentytwentythree electron
check_job "current php8.4 chrome, one spec" 1 current 8.4 twentytwentyfive chrome-for-testing cypress/e2e/fixture.test.js

# Refusals before anything is set up, and a failing spec failing the job.
refused() { # <name> <want> <ctx args...>
	local name="$1" want="$2"; shift 2
	ctx "$T/ctx.json" "$@"
	local out; out="$(job "$T/ctx.json")"; local rc=$?
	printf '%s\n' "$out" | grep -E '^==|::error::' | sed "s/^/[$name] /"
	[ "$rc" != 0 ] && ok || bad "$name: the job passed"
	out_contains "$out" "$want" && ok || bad "$name: no '$want'"
	out_contains "$out" "WordPress (baked), test data and Cypress: not run" && ok || bad "$name: the E2E step ran"
}
refused "unbaked WordPress" "::error::WordPress WordPress/WordPress#6.8.3 is not baked into this image" "WordPress/WordPress#6.8.3" 8.2 twentytwentythree chrome-for-testing
refused "chrome (not in the image)" "::error::browser must be chrome-for-testing or electron, got 'chrome'" current 8.3 twentytwentyfive chrome
refused "PHP 7.4" "::error::bad PHP version '7.4'" current 7.4 twentytwentyfive electron

ctx "$T/ctx.json" current 8.3 twentytwentyfive electron cypress/e2e/fixture.test.js
out="$(job "$T/ctx.json" 'describe( "a failing spec", () => { it( "fails", () => { expect( 1 ).to.equal( 2 ); } ); } );')"; rc=$?
printf '%s\n' "$out" | grep -E '^==|failing|passing' | sed "s/^/[failing spec] /"
[ "$rc" != 0 ] && ok || bad "failing spec: the job passed"
out_contains "$out" "WordPress (baked), test data and Cypress: failed" && ok || bad "failing spec: the E2E step didn't fail"
out_contains "$out" "Upload Cypress screenshots and the site's logs: would upload" && ok || bad "failing spec: no upload after a failed test"

echo "passed $pass, failed $fail"
[ "$fail" = 0 ]
