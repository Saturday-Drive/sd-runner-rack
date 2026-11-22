#!/usr/bin/env bash
# rack-e2e.yml's own run: steps, inside the built wp-e2e image, run as a rack
# job is: in the REAL job container args (images/job-run-args.ts: read-only
# root, no capabilities, uid 61001, the job's limits and env; NO network, the
# engine's default runtime), fresh scratch on disk, against wp/workflows/fixtures/e2e-plugin:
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
command -v node >/dev/null 2>&1 || { echo "node (22.18+) is needed for images/job-run-args.ts and rack-e2e-steps.ts"; exit 1; }
JOBROOT="$(mktemp -d -p "$SCRATCH")"
pass=0 fail=0
ok()  { pass=$((pass + 1)); }
bad() { fail=$((fail + 1)); printf 'FAIL: %s\n' "$*"; }

# One job: <ctx.json> [spec-edit]. The driver runs in the image; prints its output.
# The checkout is fixtures/$FIXTURE (default e2e-plugin); a spec-edit is
# appended to its $EDIT_SPEC (default cypress/e2e/fixture.test.js).
job() {
	local ctx="$1" edit="${2:-}" s rc id a
	# The REAL job container's args (images/job-run-args.ts: jobContainerArgs,
	# checked; offline, the engine's default runtime): uid 61001, the job's
	# memory, pids and /dev/shm, its env (tool cache, HOME), its four scratch
	# mounts. 6g is what `memory: auto` gives one slot on the 8 GB class, and
	# `cpus: auto` gives one slot every core (hostfacts.ts jobLimits).
	jobs_n=$((${jobs_n:-0} + 1)); id="t-$jobs_n-$$"; s="$JOBROOT/$id"
	mapfile -t a < <(SDRR_TEST_MEMORY="${SDRR_TEST_MEMORY:-6g}" SDRR_TEST_CPUS="${SDRR_TEST_CPUS:-$(nproc)}" node "$ROOT/images/job-run-args.ts" args "$JOBROOT" "$id" "$IMG" \
		env SDRR_STEPS_DIR=/home/runner/_work/.steps \
		GITHUB_TOKEN=ghs_FAKE_RUNNER_TOKEN CYPRESS_GITHUB_TOKEN=ghs_FAKE_CYPRESS_TOKEN \
		ACTIONS_RUNTIME_TOKEN=FAKE_RUNTIME_TOKEN NPM_TOKEN=npm_FAKE \
		bash /home/runner/_work/driver.sh)
	[ "${#a[@]}" -gt 20 ] || { echo "no job args from images/job-run-args.ts"; return 99; }
	cp -R "$HERE/fixtures/${FIXTURE:-e2e-plugin}" "$s/work/repo"
	[ -z "$edit" ] || printf '%s\n' "$edit" >> "$s/work/repo/${EDIT_SPEC:-cypress/e2e/fixture.test.js}"
	chmod -R a+rwX "$s/work/repo"
	node "$HERE/rack-e2e-steps.ts" "$ctx" > "$s/work/driver.sh" || { echo "driver not generated"; return 99; }
	# The steps get fake token variables (as a runner might have them in its
	# environment) through `env` in the command: the container's own
	# environment stays exactly the job's.
	docker "${a[@]}" 2>&1
	rc=$?
	# What the steps left in the checkout, for the checks below.
	[ ! -f "$s/work/repo/cypress.config.js" ] || { echo "--- cypress.config.js env:"; grep -E "precli|baseUrl|TOKEN|absolutePath" "$s/work/repo/cypress.config.js"; }
	# The site's debug.log, for the add-on checks (PHP warnings from the update check).
	[ ! -s "$s/tmp/sdrr-wp/core/wp-content/debug.log" ] || { echo "--- debug.log:"; cat "$s/tmp/sdrr-wp/core/wp-content/debug.log"; }
	echo "--- package.json devDependencies: $(node -p 'JSON.stringify(require(process.argv[1]).devDependencies ?? {})' "$s/work/repo/package.json")"
	docker run --rm --pull never --network none --user 0:0 -v "$s:/s" "$IMG" sh -c 'rm -rf /s/* /s/.[!.]*' >/dev/null 2>&1
	rm -rf "$s"
	return $rc
}

ctx() { # <file> <wpVersion> <php> <theme> <browser> [spec]; $SLUG, $EXCLUDE, $EXTRA set those inputs
	cat > "$1" <<EOF
{
  "workspace": "/home/runner/_work/repo",
  "inputs": { "plugin-slug": "${SLUG:-sdrr-e2e-fixture}", "working-directory": ".", "spec": "${6:-cypress/e2e/**/*.test.js}",
    "browser": "$5", "max-parallel": 3, "composer": false, "install-js": true, "build-command": "", "test-data": "none",
    "exclude-spec": "${EXCLUDE:-}", "extra-plugins": "${EXTRA:-}", "matrix": "" },
  "matrix": { "wpVersion": "$2", "php": $3, "theme": "$4" },
  "strategy": { "job-total": 5 }
}
EOF
}

T="$(mktemp -d)"; trap 'rm -rf "$T"; rmdir "$JOBROOT" 2>/dev/null' EXIT
# The baked plugin versions (images/wp-e2e/plugins.txt).
NF_VERSION="$(awk '$1 == "ninja-forms" { print $2 }' "$ROOT/images/wp-e2e/plugins.txt")"
MP_VERSION="$(awk '$1 == "mailpoet" { print $2 }' "$ROOT/images/wp-e2e/plugins.txt")"

check_job() { # <name> <spec files that must run> <ctx args...>
	local name="$1" nspecs="$2"; shift 2
	ctx "$T/ctx.json" "$@"
	local out t0; t0="$(date +%s)"
	out="$(job "$T/ctx.json" "${EDIT:-}")"; local rc=$?
	printf '%s\n' "$out" | sed "s/^/[$name] /"
	echo "[$name] took $(( $(date +%s) - t0 )) s"
	# Which baked plugins wp-e2e-setup put in the site ($BAKED; default: core, for any plugin but core).
	out_contains "$out" "wp-e2e-setup: baked plugins active: ${BAKED:-ninja-forms $NF_VERSION}" && ok || bad "$name: not 'baked plugins active: ${BAKED:-ninja-forms $NF_VERSION}'"
	[ "$rc" = 0 ] && ok || bad "$name: the job failed (rc $rc)"
	local step
	for step in "Check inputs: ok" "PHP from the image: ok" "composer install (no dev): skipped" \
		"JS dependencies (public registry, no install scripts): ok" "Build: skipped" \
		"WordPress (baked), test data and Cypress: ok" "Upload Cypress screenshots and the site's logs: would upload"; do
		out_contains "$out" "$step" && ok || bad "$name: no '$step'"
	done
	out_contains "$out" "All specs passed!" && ok || bad "$name: the fixture specs didn't pass"
	# First time: the toolkit's config retries a failed test twice (runMode 2),
	# which once hid a fixture test that failed every first attempt.
	# Any retry here is a failure of this check, never a pass.
	if out_contains "$out" "(Attempt 1 of"; then bad "$name: a test passed only on a Cypress retry"; else ok; fi
	if out_contains "$out" "Renderer process just crashed"; then bad "$name: the Electron renderer crashed"; else ok; fi
	out_contains "$out" "($nspecs of $nspecs)" && ok || bad "$name: not $nspecs spec file(s) run"
	out_contains "$out" "precli: 'env -C /tmp/sdrr-wp/core '" && ok || bad "$name: cypress.config.js precli"
	out_contains "$out" "baseUrl: 'http://127.0.0.1:8888'" && ok || bad "$name: cypress.config.js baseUrl"
	out_contains "$out" "GITHUB_TOKEN: ''," && ok || bad "$name: cypress.config.js GITHUB_TOKEN not empty"
	if out_contains "$out" "FAKE_"; then bad "$name: a fake token value appears in the output"; else ok; fi
	out_contains "$out" "package.json devDependencies: {}" && ok || bad "$name: the toolkit dependency was not dropped"
}

# A golden E2E matrix row (nf-workflows e2e-matrix.json id 3), its values
# unchanged (php as the JSON number), and a current row, each running both
# spec files: Electron (the default) and Chrome for Testing (held at 157:
# Chrome 158 with Cypress 14.5.4 stops at a run's second spec file,
# cypress-io/cypress#35195; images/flavors.Dockerfile).
check_job "golden 6.9.7 php8.2 electron" 2 "WordPress/WordPress#6.9.7" 8.2 twentytwentythree electron
check_job "current php8.4 chrome" 2 current 8.4 twentytwentyfive chrome-for-testing

# Ninja Forms add-ons (fixtures/e2e-addon: `Requires Plugins: ninja-forms`,
# core's EDD update client, a helper named util-*.js and a licence spec that
# can't pass): the image's pinned core installed and activated first; the
# google-sheets style spec glob (cypress/e2e/**/*.js) with the toolkit's own
# excludes kept and exclude-spec keeping the licence spec out, so exactly
# addon.test.js runs; its update check to ninjaforms.com leaves no PHP
# warning in debug.log (the spec checks).
export FIXTURE=e2e-addon SLUG=sdrr-e2e-addon EXCLUDE='cypress/**/*verify-licenses*'
check_job "add-on golden 7.0.4 php8.3 electron" 1 "WordPress/WordPress#7.0.4" 8.3 twentytwentyfour electron 'cypress/e2e/**/*.js'
check_job "add-on current php8.5 chrome" 1 current 8.5 twentytwentyfive chrome-for-testing 'cypress/e2e/**/*.js'
# The mailpoet add-on's shape: extra-plugins mailpoet, MailPoet after core, before the add-on.
EXTRA=mailpoet BAKED="ninja-forms $NF_VERSION, mailpoet $MP_VERSION" EDIT_SPEC=cypress/e2e/addon.test.js \
	EDIT='describe( "extra-plugins: mailpoet", () => { it( "has MailPoet active too", () => { cy.exec( `${ Cypress.env( "precli" ) }wp plugin is-active mailpoet` ).its( "code" ).should( "eq", 0 ); } ); } );' \
	check_job "add-on + mailpoet golden 6.9.7 php8.2 electron" 1 "WordPress/WordPress#6.9.7" 8.2 twentytwentythree electron 'cypress/e2e/**/*.js'
# Without exclude-spec the licence spec runs, and fails the job (2 spec files: util-addon.js stays excluded).
ctx "$T/ctx.json" current 8.3 twentytwentyfive electron 'cypress/e2e/**/*.js'
sed -i 's/"exclude-spec": "[^"]*"/"exclude-spec": ""/' "$T/ctx.json"
out="$(job "$T/ctx.json")"; rc=$?
printf '%s\n' "$out" | grep -E '^==|verify-licenses|addon.test|of 2 failed|baked plugins|Renderer process|[0-9]+\) |Error:' | sed "s/^/[add-on, no exclude-spec] /"
[ "$rc" != 0 ] && ok || bad "add-on without exclude-spec: the job passed (the licence spec didn't run?)"
out_contains "$out" "1 of 2 failed" && ok || bad "add-on without exclude-spec: not '1 of 2 failed' (util-addon.js run as a spec, or the licence spec skipped)"
unset FIXTURE SLUG EXCLUDE
# ninja-forms core's own repo: the checkout IS ninja-forms, nothing baked in beside it.
SLUG=ninja-forms BAKED=none check_job "core's own repo (plugin-slug ninja-forms)" 2 current 8.3 twentytwentyfive electron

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
