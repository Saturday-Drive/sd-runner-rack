/**
 * Tests for wp/workflows/rack-integration.yml (docs/WP-TESTING.md 2.2, 2.5)
 * and the img-wp profile of check-rack-workflow.ts: the committed template
 * passes, a mutated copy breaking each rule that applies here is refused, and
 * the template's own run: bodies (input checks, WordPress setup + tests) are
 * executed with bash against a fake wp-test-setup and a fake /opt/wp, so a
 * failed or unbaked setup is proved to fail the step.
 *
 * Tested against fakes: nothing here runs on GitHub or a rack runner.
 *
 * Run: node --test wp/workflows/rack-integration.test.ts (part of npm test)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callerProblems, EVENT_GUARD, parseYaml, rackWorkflowProblems } from "./check-rack-workflow.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = readFileSync(join(DIR, "rack-integration.yml"), "utf8");
const UNIT = readFileSync(join(DIR, "rack-unit.yml"), "utf8");
const CALLER = readFileSync(join(DIR, "example-caller.yml"), "utf8");

/** Replace exactly one occurrence (a mutation that misses would test nothing). */
function mutate(text: string, from: string, to: string): string {
  const hits = text.split(from).length - 1;
  assert.equal(hits, 1, `mutation target ${JSON.stringify(from)} must occur exactly once (found ${hits})`);
  return text.replace(from, to);
}

function refused(text: string, want: RegExp, why: string): void {
  assert.notEqual(text, TEMPLATE, `${why}: mutation applied`);
  const problems = rackWorkflowProblems(text);
  assert.ok(problems.some((p) => want.test(p)), `${why}: expected ${want} in ${JSON.stringify(problems, null, 1)}`);
}

const RACK_ONLY_IF = `(${EVENT_GUARD}) && needs.pick.outputs.source == 'rack'`;
const LABELS = `labels: '["self-hosted","sd-rack","linux","x64","img-wp"]'`;
const EVAL = `          eval "$(wp-test-setup "\${args[@]}")"\n`;
const XDEBUG = `          XDEBUG_MODE: "off"\n`;
const SETUP_NAME = "      - name: WordPress (baked) and tests (no coverage)\n";
const TESTS_DIR_CHECK = `          [ -f "\${WP_TESTS_DIR:-/nonexistent}/includes/bootstrap.php" ] || { echo "::error::WP_TESTS_DIR has no includes/bootstrap.php"; exit 1; }\n`;
const RUN_TESTS = `          bash -c "$TEST_COMMAND"\n`;
const SAVE_IF = "        if: github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && steps.composer-cache.outputs.cache-hit != 'true' && steps.composer-cache.outputs.cache-primary-key != ''\n";

type Step = Record<string, any>;
const steps = (text: string): Step[] => (parseYaml(text) as Record<string, any>)["jobs"].integration.steps;
const stepNamed = (name: string): Step => steps(TEMPLATE).find((s) => s["name"] === name)!;

test("the committed template passes every rule", () => {
  assert.deepEqual(rackWorkflowProblems(TEMPLATE), []);
});

test("the template: img-wp pick, rack-only job, PHP x WordPress x multisite matrix, no setup-php", () => {
  const doc = parseYaml(TEMPLATE) as Record<string, any>;
  assert.deepEqual(Object.keys(doc["on"]), ["workflow_call"]);
  assert.deepEqual(doc["permissions"], {});
  const inputs = doc["on"].workflow_call.inputs;
  for (const k of ["php-versions", "wp-versions", "multisite", "test-command", "working-directory", "composer-flags"]) assert.ok(inputs[k], k);
  assert.equal(inputs["wp-versions"].default, '["latest"]');
  assert.equal(inputs["multisite"].default, "[false]");
  assert.equal(inputs["hosted-runner"], undefined, "no hosted lane, so no hosted runner input");
  const pick = doc["jobs"].pick;
  assert.deepEqual(pick.permissions, { "id-token": "write" });
  assert.deepEqual(JSON.parse(pick.steps[0].with.labels), ["self-hosted", "sd-rack", "linux", "x64", "img-wp"]);
  const job = doc["jobs"].integration;
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.needs, "pick");
  assert.equal(job.if, RACK_ONLY_IF);
  assert.deepEqual(job.strategy.matrix, {
    php: "${{ fromJSON(inputs.php-versions) }}",
    wp: "${{ fromJSON(inputs.wp-versions) }}",
    multisite: "${{ fromJSON(inputs.multisite) }}",
  });
  assert.ok(!/setup-php/.test(TEMPLATE.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n")), "no setup-php anywhere");
  assert.doesNotMatch(TEMPLATE.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n"), /codecov|install-wp-tests/i);
  const setup = stepNamed("WordPress (baked) and tests (no coverage)");
  assert.equal(setup["env"]["XDEBUG_MODE"], "off");
  assert.match(setup["run"], /^set -euo pipefail\n/);
});

test("negative cases: each rule, as it applies to rack-integration.yml, refuses a mutated copy", () => {
  const cases: Array<[string, string, RegExp]> = [
    // Events and the rack-only lane.
    ["job runs on a hosted pick too (plain event guard)", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, `    if: ${EVENT_GUARD}\n`), /if: must be exactly the event guard \(rack only\)/],
    ["job runs on hosted only (source != rack)", mutate(TEMPLATE, "outputs.source == 'rack'\n    runs-on", "outputs.source != 'rack'\n    runs-on"), /if: must be exactly the event guard \(rack only\)/],
    ["forks allowed", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, "    if: (github.event_name == 'push' || github.event_name == 'pull_request') && needs.pick.outputs.source == 'rack'\n"), /if: must be exactly the event guard/],
    ["always()", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, `    if: always() && ${RACK_ONLY_IF}\n`), /status function/],
    ["no job if:", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, ""), /no job-level if:/],
    ["needs dropped", mutate(TEMPLATE, "    needs: pick\n", ""), /must need the pick job/],
    ["runs-on a literal rack label set", mutate(TEMPLATE, "    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}", "    runs-on: [self-hosted, sd-rack, linux, x64, img-wp]"), /runs-on must be/],
    ["pull_request_target trigger", mutate(TEMPLATE, "on:\n  workflow_call:\n", "on:\n  pull_request_target:\n  workflow_call:\n"), /pull_request_target is forbidden/],
    // Permissions.
    ["top-level permissions not empty", mutate(TEMPLATE, "\npermissions: {}\n", "\npermissions:\n  contents: read\n"), /top-level permissions must be exactly \{\}/],
    ["rack job id-token", mutate(TEMPLATE, "      contents: read\n    timeout", "      contents: read\n      id-token: write\n    timeout"), /id-token on a rack job/],
    ["rack job write scope", mutate(TEMPLATE, "      contents: read\n    timeout", "      contents: write\n    timeout"), /permissions must be exactly contents: read/],
    ["pick job extra scope", mutate(TEMPLATE, "      id-token: write\n", "      id-token: write\n      contents: write\n"), /pick\): permissions must be exactly id-token: write/],
    // Secrets, vars, the token.
    ["secrets.* in the setup step", mutate(TEMPLATE, XDEBUG, XDEBUG + "          LICENSE: ${{ secrets.LICENSE }}\n"), /references the secrets context/],
    ["pick's secrets-json changed", mutate(TEMPLATE, "secrets-json: ${{ toJSON(secrets) }}", "secrets-json: '{}'"), /secrets-json must be exactly/],
    ["workflow_call declares secrets", mutate(TEMPLATE, "  workflow_call:\n", "  workflow_call:\n    secrets:\n      KEY:\n        required: false\n"), /workflow_call declares secrets/],
    ["a credential-looking input", mutate(TEMPLATE, "    inputs:\n", "    inputs:\n      license-key:\n        type: string\n"), /looks like a credential/],
    ["vars.*", mutate(TEMPLATE, "          TEST_COMMAND: ${{ inputs.test-command }}\n", "          TEST_COMMAND: ${{ vars.CMD }}\n"), /references vars/],
    ["the token on the test step", mutate(TEMPLATE, XDEBUG, XDEBUG + "          GH_TOKEN: ${{ github.token }}\n"), /GitHub token outside/],
    ["COMPOSER_AUTH on the test step", mutate(TEMPLATE, XDEBUG, XDEBUG + "          COMPOSER_AUTH: '{\"github-oauth\":{\"github.com\":\"${{ github.token }}\"}}'\n"), /COMPOSER_AUTH only on the composer install --prefer-dist step/],
    ["COMPOSER_AUTH job-wide", mutate(TEMPLATE, "    strategy:\n", "    env:\n      COMPOSER_AUTH: x\n    strategy:\n"), /COMPOSER_AUTH at job level/],
    // Pins and the actions allowlist.
    ["unpinned checkout", mutate(TEMPLATE, "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"), /not pinned to a full 40-char commit SHA/],
    ["pick-runner at another SHA", mutate(TEMPLATE, "pick-runner@84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c", "pick-runner@" + "1".repeat(40)), /pick-runner must be pinned to 84b6c8c/],
    ["setup-php on the rack-only job", mutate(TEMPLATE, "      - name: Show PHP (no coverage)\n", "      - uses: shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962\n        with:\n          php-version: \"8.3\"\n      - name: Show PHP (no coverage)\n"), /uses shivammathur\/setup-php: a rack job may use only actions\/checkout, actions\/cache\/restore, actions\/cache\/save, written exactly \(rack-integration\.yml\)/],
    ["a third-party action", mutate(TEMPLATE, "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9", "someone/cache-restore@" + "a".repeat(40)), /a rack job may use only/],
    // Checkout.
    ["persist-credentials true", mutate(TEMPLATE, "persist-credentials: false", "persist-credentials: true"), /persist-credentials: false/],
    // Composer cache.
    ["save on any event", mutate(TEMPLATE, SAVE_IF, ""), /a cache save must run only on a push to the default branch/],
    ["save on pull_request", mutate(TEMPLATE, SAVE_IF, "        if: github.event_name == 'pull_request'\n"), /never on pull_request/],
    ["restore-keys", mutate(TEMPLATE, "          key: composer-${{ runner.os }}", "          restore-keys: composer-\n          key: composer-${{ runner.os }}"), /restore-keys/],
    ["combined actions/cache", mutate(TEMPLATE, "actions/cache/restore@", "actions/cache@"), /saves in its post step on every event/],
    ["key without the PHP version", mutate(TEMPLATE, "-php${{ matrix.php }}-", "-wp${{ matrix.wp }}-"), /cache key must include runner\.os, matrix\.php/],
    // Labels: exactly the rack labels plus one known flavor.
    ["an unknown flavor", mutate(TEMPLATE, LABELS, LABELS.replace("img-wp", "img-node")), /labels must be exactly/],
    ["an extra label", mutate(TEMPLATE, LABELS, LABELS.replace(`"img-wp"`, `"img-wp","pool-x"`)), /labels must be exactly/],
    ["x64 missing", mutate(TEMPLATE, LABELS, LABELS.replace(`"x64",`, "")), /labels must be exactly/],
    ["labels not JSON", mutate(TEMPLATE, LABELS, "labels: self-hosted"), /labels must be exactly/],
    // img-php profile (hosted fallback lane) with this job: its if: no longer matches.
    ["asks for img-php", mutate(TEMPLATE, LABELS, LABELS.replace("img-wp", "img-php")), /if: must be exactly the event guard: /],
    // Limits and failure handling.
    ["timeout over 60", mutate(TEMPLATE, "    timeout-minutes: 30 #", "    timeout-minutes: 120 #"), /timeout-minutes must be a literal 1-60/],
    ["services on the rack job", mutate(TEMPLATE, "    strategy:\n", "    services:\n      db:\n        image: mariadb\n    strategy:\n"), /container:\/services:/],
    ["job continue-on-error", mutate(TEMPLATE, "    strategy:\n", "    continue-on-error: true\n    strategy:\n"), /continue-on-error hides/],
    ["setup step continue-on-error", mutate(TEMPLATE, SETUP_NAME, SETUP_NAME + "        continue-on-error: true\n"), /step 8: continue-on-error lets a failed step pass/],
    ["setup step shell without -e", mutate(TEMPLATE, SETUP_NAME, SETUP_NAME + "        shell: bash {0}\n"), /step 8: shell: changes how failures stop a step/],
    ["expression in the setup body", mutate(TEMPLATE, RUN_TESTS, "          bash -c \"${{ inputs.test-command }}\"\n"), /expression inside a run: body/],
    // wp-test-setup must fail the step when it fails.
    ["plain call, output dropped", mutate(TEMPLATE, EVAL, `          wp-test-setup "\${args[@]}"\n`), /wp-test-setup only as eval/],
    ["eval || true", mutate(TEMPLATE, EVAL, `          eval "$(wp-test-setup "\${args[@]}")" || true\n`), /swallows failures|wp-test-setup only as eval/],
    ["eval || :", mutate(TEMPLATE, EVAL, `          eval "$(wp-test-setup "\${args[@]}")" || :\n`), /swallows failures|wp-test-setup only as eval/],
    ["a ; after the call", mutate(TEMPLATE, EVAL, `          eval "$(wp-test-setup "\${args[@]}"; true)"\n`), /wp-test-setup only as eval/],
    ["output captured, then ignored", mutate(TEMPLATE, EVAL, `          out="$(wp-test-setup "\${args[@]}" || true)"\n`), /wp-test-setup only as eval|swallows failures/],
    ["set +e before it", mutate(TEMPLATE, EVAL, "          set +e\n" + EVAL), /turns off or swallows failures/],
    ["set +o pipefail", mutate(TEMPLATE, EVAL, "          set +o errexit\n" + EVAL), /turns off or swallows failures/],
    ["a trap", mutate(TEMPLATE, EVAL, "          trap 'exit 0' ERR\n" + EVAL), /turns off or swallows failures/],
    ["no set -euo pipefail", mutate(TEMPLATE, "          set -euo pipefail\n", ""), /must start with set -euo pipefail/],
    ["setup step if:", mutate(TEMPLATE, SETUP_NAME, SETUP_NAME + "        if: needs.pick.outputs.source == 'rack'\n"), /has an if:/],
    ["no WP_TESTS_DIR check", mutate(TEMPLATE, TESTS_DIR_CHECK, ""), /check the exported WP_TESTS_DIR/],
    ["tests before setup", mutate(mutate(TEMPLATE, RUN_TESTS, ""), EVAL, RUN_TESTS + EVAL), /must run in this step, after wp-test-setup/],
    ["tests in another step", mutate(TEMPLATE, RUN_TESTS, `\n      - name: Tests\n        env:\n          TEST_COMMAND: \${{ inputs.test-command }}\n        run: bash -c "$TEST_COMMAND"\n`), /must run in this step, after wp-test-setup/],
    ["wp-test-setup in two steps", mutate(TEMPLATE, "      - name: Show PHP (no coverage)\n", "      - run: wp-test-setup versions\n      - name: Show PHP (no coverage)\n"), /exactly one step must run wp-test-setup/],
    ["no wp-test-setup at all", mutate(TEMPLATE, EVAL, ""), /no eval "\$\(wp-test-setup/],
  ];
  for (const [why, text, want] of cases) refused(text, want, why);
});

// Bypasses the security review found against the line rules alone (each
// passed as "ok" then): the pinned body (WP_SETUP_BODY) refuses them all.
test("negative cases: review bypasses of the WordPress step and dropped post-checks are refused", () => {
  const PINNED = /must be exactly the reviewed body \(WP_SETUP_BODY\)/;
  const line = (needle: string) => {
    const l = TEMPLATE.split("\n").find((x) => x.includes(needle));
    assert.ok(l, needle);
    return l + "\n";
  };
  const cases: Array<[string, string, RegExp]> = [
    ["exit 0 before the tests", mutate(TEMPLATE, RUN_TESTS, "          exit 0\n" + RUN_TESTS), PINNED],
    ["shopt -uo errexit", mutate(TEMPLATE, EVAL, "          shopt -uo errexit\n" + EVAL), PINNED],
    ["a ! continuation before the eval", mutate(TEMPLATE, EVAL, "          ! \\\n" + EVAL), PINNED],
    ["if false around the tests", mutate(TEMPLATE, RUN_TESTS, "          if false; then\n" + RUN_TESTS + "          fi\n"), PINNED],
    ["a WP_TESTS_DIR check that can't fail", mutate(TEMPLATE, TESTS_DIR_CHECK, "          true || { echo WP_TESTS_DIR; exit 1; }\n"), PINNED],
    ["no WP_VERSION check", mutate(TEMPLATE, line("no WP_VERSION exported"), ""), PINNED],
    ["no WP_CORE_DIR check", mutate(TEMPLATE, line("WP_CORE_DIR has no"), ""), PINNED],
    ["no socket check", mutate(TEMPLATE, line("no database socket"), ""), PINNED],
    ["no multisite check", mutate(TEMPLATE, line("multisite asked for"), ""), PINNED],
    ["no unbaked-version check", mutate(TEMPLATE, line("is not baked into this image"), ""), PINNED],
    ["no unset before the eval", mutate(TEMPLATE, line("unset WP_VERSION"), ""), PINNED],
    ["a check weakened to -e", mutate(TEMPLATE, '[ -S "${SDRR_WP_DB_SOCKET', '[ -e "${SDRR_WP_DB_SOCKET'), PINNED],
  ];
  for (const [why, text, want] of cases) refused(text, want, why);
  // Comments and blank lines are not part of the pinned body.
  assert.deepEqual(rackWorkflowProblems(mutate(TEMPLATE, RUN_TESTS, "\n          # run them\n" + RUN_TESTS)), []);
});

test("rack-unit.yml gets the shared rules that came with the profiles", () => {
  const unitRefused = (text: string, want: RegExp, why: string) => {
    assert.notEqual(text, UNIT, why);
    const problems = rackWorkflowProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `${why}: ${JSON.stringify(problems, null, 1)}`);
  };
  const unitLabels = `labels: '["self-hosted","sd-rack","linux","x64","img-php"]'`;
  unitRefused(mutate(UNIT, unitLabels, unitLabels.replace("img-php", "img-android")), /labels must be exactly/, "unknown flavor");
  unitRefused(mutate(UNIT, unitLabels, unitLabels.replace(`"self-hosted",`, "")), /labels must be exactly/, "self-hosted missing");
  // img-wp on rack-unit.yml: the img-wp profile wants the rack-only if: and refuses setup-php.
  const asWp = mutate(UNIT, unitLabels, unitLabels.replace("img-php", "img-wp"));
  unitRefused(asWp, /if: must be exactly the event guard \(rack only\)/, "img-wp profile, unit job if:");
  unitRefused(asWp, /uses shivammathur\/setup-php: a rack job may use only/, "img-wp profile refuses setup-php");
  unitRefused(asWp, /exactly one step must run wp-test-setup/, "img-wp profile wants wp-test-setup");
  const testStep = "      - name: Tests (no coverage)\n";
  unitRefused(mutate(UNIT, testStep, testStep + "        continue-on-error: true\n"), /continue-on-error lets a failed step pass/, "step continue-on-error");
  unitRefused(mutate(UNIT, testStep, testStep + "        shell: bash {0}\n"), /shell: changes how failures stop a step/, "step shell:");
});

test("caller check: rack-integration.yml at @main is accepted, any other ref refused", () => {
  assert.deepEqual(callerProblems(CALLER), []);
  const doc = parseYaml(CALLER) as Record<string, any>;
  assert.equal(doc["jobs"]["rack-integration"].uses, "Saturday-Drive/nf-workflows/.github/workflows/rack-integration.yml@main");
  const cases: Array<[string, string, RegExp]> = [
    ["another ref", mutate(CALLER, "rack-integration.yml@main", "rack-integration.yml@develop"), /use exactly one of/],
    ["another repo", mutate(CALLER, "uses: Saturday-Drive/nf-workflows/.github/workflows/rack-integration.yml", "uses: someone/nf-workflows/.github/workflows/rack-integration.yml"), /use exactly one of/],
    ["another case", mutate(CALLER, "rack-integration.yml@main", "Rack-Integration.yml@main"), /use exactly one of/],
    ["secrets: inherit", mutate(CALLER, "      # secrets: never here either\n", "    secrets: inherit\n"), /passes secrets to the rack workflow/],
    ["vars in with:", mutate(CALLER, `      wp-versions: '["latest","previous","minimum"]'\n`, "      wp-versions: ${{ vars.WP }}\n"), /references vars/],
    ["extra permission", mutate(CALLER, "      id-token: write\n      # (the rack integration job", "      id-token: write\n      pull-requests: write\n      # (the rack integration job"), /permissions must be only/],
  ];
  for (const [why, text, want] of cases) {
    const problems = callerProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `${why}: ${JSON.stringify(problems)}`);
  }
});

// ------------------------------------------------- the run: bodies, executed

/** A scratch dir for one test (a few small files). */
function scratch(): string {
  return mkdtempSync(join(tmpdir(), "rack-int-"));
}

/** Run a step body the way GitHub's default shell does (bash -e), with a fake root for /opt/wp. */
function runBody(body: string, opts: { cwd: string; env: Record<string, string>; wpRoot?: string; path?: string }) {
  const script = join(opts.cwd, ".step.sh");
  let b = body;
  if (opts.wpRoot) b = b.replaceAll("/opt/wp/", `${opts.wpRoot}/`);
  writeFileSync(script, b);
  return spawnSync("bash", ["-e", script], {
    cwd: opts.cwd,
    encoding: "utf8",
    env: { PATH: opts.path ?? process.env["PATH"]!, HOME: opts.cwd, ...opts.env },
  });
}

test("the Check inputs step refuses a bad WordPress version or multisite value", () => {
  const body = stepNamed("Check inputs")["run"] as string;
  const d = scratch();
  try {
    writeFileSync(join(d, "composer.json"), "{}");
    const run = (wp: string, ms = "false") => runBody(body, { cwd: d, env: { PHP_VERSION: "8.3", WP_WANT: wp, WP_MULTISITE_ON: ms, WORKDIR: ".", COMPOSER_FLAGS: "" } });
    for (const ok of ["latest", "previous", "minimum", "7.1.5", "6.9"]) assert.equal(run(ok).status, 0, `${ok}: ${run(ok).stdout}`);
    assert.equal(run("latest", "true").status, 0);
    for (const bad of ["trunk", "nightly", "7", "7.1.5; rm -rf /", "$(id)", "../7.1.5", ""]) {
      const r = run(bad);
      assert.notEqual(r.status, 0, `bad WordPress version ${JSON.stringify(bad)} accepted`);
      assert.match(r.stdout, /::error::bad WordPress version/);
    }
    for (const bad of ["yes", "1", "True", ""]) {
      const r = run("latest", bad);
      assert.notEqual(r.status, 0, `bad multisite ${JSON.stringify(bad)} accepted`);
      assert.match(r.stdout, /::error::multisite must be true or false/);
    }
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

/**
 * A fake wp-test-setup with the real one's output contract (export lines; on
 * failure `false` and exit 1). FAKE_MODE: ok | fail | silent | nosock | noms.
 */
const FAKE_SETUP = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
case "$FAKE_MODE" in
  fail) echo "wp-test-setup: boom" >&2; echo false; exit 1 ;;
  silent) exit 1 ;;
esac
ms=0; [ "\${2:-}" = --multisite ] && ms=1
[ "$FAKE_MODE" = noms ] && ms=0
v="$1"; case "$v" in latest) v=7.1.5 ;; previous) v=7.0.9 ;; minimum) v=6.9.12 ;; esac
sock="$FAKE_SOCK"; [ "$FAKE_MODE" = nosock ] && sock="$FAKE_ROOT/none.sock"
echo "export WP_TESTS_DIR='$FAKE_ROOT/wp/$v/tests'"
echo "export WP_CORE_DIR='$FAKE_ROOT/core'"
echo "export SDRR_WP_DB_SOCKET='$sock'"
echo "export WP_VERSION='$v'"
if [ "$ms" = 1 ]; then echo "export WP_MULTISITE='1'"; else echo "export WP_TESTS_SKIP_INSTALL='1'"; fi
`;

test("the WordPress step: a failed, missing, silent or unbaked setup fails the step; a good one runs the tests with its environment", async () => {
  const body = stepNamed("WordPress (baked) and tests (no coverage)")["run"] as string;
  const d = scratch();
  let server: Server | null = null;
  try {
    // Fake image: /opt/wp/versions and the trees the checks look at.
    const wp = join(d, "wp");
    mkdirSync(wp);
    writeFileSync(join(wp, "versions"), "latest 7.1.5 x\nprevious 7.0.9 x\nminimum 6.9.12 x\n");
    for (const v of ["7.1.5", "7.0.9", "6.9.12"]) {
      mkdirSync(join(wp, v, "tests", "includes"), { recursive: true });
      writeFileSync(join(wp, v, "tests", "includes", "bootstrap.php"), "<?php\n");
    }
    mkdirSync(join(d, "core", "wp-includes"), { recursive: true });
    writeFileSync(join(d, "core", "wp-includes", "version.php"), "<?php\n");
    const sock = join(d, "db.sock");
    server = createServer();
    await new Promise<void>((ok) => server!.listen(sock, ok));
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "wp-test-setup"), FAKE_SETUP);
    chmodSync(join(bin, "wp-test-setup"), 0o755);
    const work = join(d, "work");
    mkdirSync(work);
    const log = join(d, "calls.log");
    const out = join(d, "tests.out");
    const run = (want: string, ms: string, mode: string, extra: { path?: string; cmd?: string } = {}) => {
      writeFileSync(log, "");
      rmSync(out, { force: true });
      return runBody(body, {
        cwd: work,
        wpRoot: wp,
        path: extra.path ?? `${bin}:${process.env["PATH"]}`,
        env: {
          WP_WANT: want, WP_MULTISITE_ON: ms, XDEBUG_MODE: "off",
          TEST_COMMAND: extra.cmd ?? `echo "$WP_VERSION|$WP_TESTS_DIR|\${WP_MULTISITE:-}|\${WP_TESTS_SKIP_INSTALL:-}|$XDEBUG_MODE" > "${out}"`,
          FAKE_MODE: mode, FAKE_LOG: log, FAKE_ROOT: d, FAKE_SOCK: sock,
          // A stale value from an earlier step must not satisfy the checks.
          WP_TESTS_DIR: join(wp, "7.1.5", "tests"), WP_VERSION: "7.1.5",
        },
      });
    };

    // Good: single site, then multisite, then an exact baked version.
    let r = run("latest", "false", "ok");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(out, "utf8").trim(), `7.1.5|${join(wp, "7.1.5", "tests")}||1|off`);
    assert.equal(readFileSync(log, "utf8").trim(), "latest");
    r = run("minimum", "true", "ok");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(out, "utf8").trim(), `6.9.12|${join(wp, "6.9.12", "tests")}|1||off`);
    assert.equal(readFileSync(log, "utf8").trim(), "minimum --multisite");
    r = run("7.0.9", "false", "ok");
    assert.equal(r.status, 0, r.stdout + r.stderr);

    // A failing test command fails the step.
    r = run("latest", "false", "ok", { cmd: "exit 3" });
    assert.equal(r.status, 3);

    const failsBeforeTests = (r: ReturnType<typeof run>, msg: RegExp, why: string) => {
      assert.notEqual(r.status, 0, `${why}: step passed\n${r.stdout}${r.stderr}`);
      assert.ok(!existsSync(out), `${why}: the tests ran`);
      assert.match(r.stdout + r.stderr, msg, why);
    };
    // Unbaked version: refused before wp-test-setup is called (no download).
    failsBeforeTests(run("6.1", "false", "ok"), /::error::WordPress 6\.1 is not baked into this image \(it has: 7\.1\.5 \(latest\) 7\.0\.9 \(previous\) 6\.9\.12 \(minimum\)/, "unbaked");
    assert.equal(readFileSync(log, "utf8"), "", "wp-test-setup not called for an unbaked version");
    // wp-test-setup fails the way the real one does: `false` on stdout.
    failsBeforeTests(run("latest", "false", "fail"), /wp-test-setup: boom/, "setup failed");
    // It dies without printing anything (the eval alone would pass).
    failsBeforeTests(run("latest", "false", "silent"), /::error::no WP_VERSION exported/, "setup died silently");
    // It "succeeds" but the database socket isn't there.
    failsBeforeTests(run("latest", "false", "nosock"), /::error::no database socket/, "no socket");
    // Multisite asked for, single site set up.
    failsBeforeTests(run("latest", "true", "noms"), /::error::multisite asked for/, "multisite ignored");
    // Not the wp flavor: no wp-test-setup on PATH.
    failsBeforeTests(run("latest", "false", "ok", { path: process.env["PATH"]! }), /::error::wp-test-setup missing/, "no wp-test-setup");
    // Not the wp flavor: no /opt/wp/versions.
    rmSync(join(wp, "versions"));
    failsBeforeTests(run("latest", "false", "ok"), /::error::\S*\/versions missing: not the wp flavor/, "no versions file");
  } finally {
    await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
    rmSync(d, { recursive: true, force: true });
  }
});
