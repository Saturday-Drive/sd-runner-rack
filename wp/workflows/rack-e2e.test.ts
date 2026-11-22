/**
 * Tests for wp/workflows/rack-e2e.yml (docs/WP-TESTING.md 2.2, 2.5) and the
 * img-wp-e2e profile of check-rack-workflow.ts: the committed template
 * passes, a mutated copy breaking each rule that applies here is refused,
 * the caller check takes example-caller-e2e.yml and refuses bad matrices, and
 * the template's own run: bodies (input checks, the JS install, the E2E step)
 * are executed with bash against fakes (a fake wp-e2e-setup, wp, yarn, npm,
 * toolkit and Cypress), so a refused input, a private package, a failed setup
 * or a token in the toolkit's config is proved to fail the step, and no token
 * variable reaches the toolkit or Cypress. The real run of these steps in the
 * built image is wp/workflows/test-rack-e2e-image.sh.
 *
 * Tested against fakes: nothing here runs on GitHub or a rack runner.
 *
 * Run: node --test wp/workflows/rack-e2e.test.ts (part of npm test)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callerProblems, CHECK_BODY, E2E_BODY, E2E_EXTRA_PLUGINS, E2E_STRATEGY, E2E_UPLOAD, EVENT_GUARD, JS_INSTALL_BODY, parseYaml, rackWorkflowProblems, TOOLKIT_EXCLUDES } from "./check-rack-workflow.ts";
import { type Ctx, driver, jobSteps } from "./rack-e2e-steps.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = readFileSync(join(DIR, "rack-e2e.yml"), "utf8");
const CALLER = readFileSync(join(DIR, "example-caller-e2e.yml"), "utf8");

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

/** The template line containing `needle` (exactly one), with its newline. */
function line(needle: string): string {
  const hits = TEMPLATE.split("\n").filter((x) => x.includes(needle));
  assert.equal(hits.length, 1, `line with ${JSON.stringify(needle)}: ${hits.length} matches`);
  return hits[0]! + "\n";
}

const RACK_ONLY_IF = `(${EVENT_GUARD}) && needs.pick.outputs.source == 'rack'`;
const LABELS = `labels: '["self-hosted","sd-rack","linux","x64","img-wp-e2e"]'`;
const E2E_NAME = "      - name: WordPress (baked), test data and Cypress\n";
const JS_NAME = "      - name: JS dependencies (public registry, no install scripts)\n";
const UPLOAD_NAME = "      - name: Upload Cypress screenshots and the site's logs\n";
const EVAL = line('eval "$(wp-e2e-setup');
const CYPRESS = line('node_modules/.bin/cypress" run');
const YARN = line("yarn install --frozen-lockfile");
const UNSET_LOOP = line("then unset \"$v\"; fi");
const TOKEN_CHECK = line("holds a token value");
const BROWSER_ENV = "          BROWSER: ${{ inputs.browser }}\n          TEST_DATA: ${{ inputs.test-data }}\n        run: |\n          set -euo pipefail\n          shopt -s nullglob\n";

type Step = Record<string, any>;
const doc = () => parseYaml(TEMPLATE) as Record<string, any>;

test("the committed template passes every rule", () => {
  assert.deepEqual(rackWorkflowProblems(TEMPLATE), []);
});

test("the template: img-wp-e2e pick, rack-only job, the caller's matrix, Electron by default, no caches", () => {
  const d = doc();
  assert.deepEqual(Object.keys(d["on"]), ["workflow_call"]);
  assert.deepEqual(d["permissions"], {});
  const inputs = d["on"].workflow_call.inputs;
  for (const k of ["matrix", "plugin-slug", "working-directory", "spec", "exclude-spec", "extra-plugins", "browser", "max-parallel", "composer", "install-js", "build-command", "test-data"]) assert.ok(inputs[k], k);
  // The add-on inputs are opt-in: nothing excluded, no extra plugin, by default.
  assert.equal(inputs["exclude-spec"].default, "");
  assert.equal(inputs["extra-plugins"].default, "");
  assert.equal(inputs["matrix"].required, "true");
  assert.equal(inputs["browser"].default, "electron");
  assert.equal(inputs["max-parallel"].default, "3");
  assert.equal(d["on"].workflow_call.secrets, undefined);
  const pick = d["jobs"].pick;
  assert.deepEqual(pick.permissions, { "id-token": "write" });
  assert.deepEqual(JSON.parse(pick.steps[0].with.labels), ["self-hosted", "sd-rack", "linux", "x64", "img-wp-e2e"]);
  const job = d["jobs"].e2e;
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.needs, "pick");
  assert.equal(job.if, RACK_ONLY_IF);
  assert.deepEqual(job.strategy, E2E_STRATEGY);
  const steps = job.steps as Step[];
  assert.deepEqual(steps.filter((s) => s["uses"]).map((s) => s["uses"].split("@")[0]), ["actions/checkout", "actions/upload-artifact"]);
  const code = TEMPLATE.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");
  assert.doesNotMatch(code, /actions\/cache|setup-php|setup-node|codecov|wp-env run|npx wp-env|NPM_TOKEN|npm\.pkg\.github/i);
  assert.match(code, /--skip-wp-env/, "the toolkit is told there is no wp-env");
  assert.doesNotMatch(code, /secrets\.|vars\./);
  // The upload: the pinned action, step, paths.
  const up = steps.find((s) => /upload-artifact/.test(s["uses"] ?? ""))!;
  assert.equal(up["uses"], E2E_UPLOAD.uses);
  assert.deepEqual(up["with"], E2E_UPLOAD.with);
  // The bodies the checker pins are the template's.
  const lines = (run: string) => run.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(lines(steps.find((s) => /wp-e2e-setup/.test(s["run"] ?? ""))!["run"]), [...E2E_BODY]);
  assert.deepEqual(lines(steps.find((s) => /yarn install/.test(s["run"] ?? ""))!["run"]), [...JS_INSTALL_BODY]);
});

test("negative cases: each rule, as it applies to rack-e2e.yml, refuses a mutated copy", () => {
  const cases: Array<[string, string, RegExp]> = [
    // Events and the rack-only lane.
    ["job runs on a hosted pick too", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, `    if: ${EVENT_GUARD}\n`), /if: must be exactly the event guard \(rack only\)/],
    ["always()", mutate(TEMPLATE, `    if: ${RACK_ONLY_IF}\n`, `    if: always() && ${RACK_ONLY_IF}\n`), /status function/],
    ["needs dropped", mutate(TEMPLATE, "    needs: pick\n", ""), /must need the pick job/],
    ["pull_request_target", mutate(TEMPLATE, "on:\n  workflow_call:\n", "on:\n  pull_request_target:\n  workflow_call:\n"), /pull_request_target is forbidden/],
    // Permissions.
    ["top-level permissions", mutate(TEMPLATE, "\npermissions: {}\n", "\npermissions:\n  contents: read\n"), /top-level permissions must be exactly \{\}/],
    ["rack job id-token", mutate(TEMPLATE, "      contents: read\n    timeout", "      contents: read\n      id-token: write\n    timeout"), /id-token on a rack job/],
    ["rack job write scope", mutate(TEMPLATE, "      contents: read\n    timeout", "      contents: write\n    timeout"), /permissions must be exactly contents: read/],
    // Secrets, vars, tokens, private npm.
    ["secrets.* on the E2E step", mutate(TEMPLATE, BROWSER_ENV, "          LICENSE_KEY_X: ${{ secrets.licenseKey }}\n" + BROWSER_ENV), /references the secrets context/],
    ["a licence key input", mutate(TEMPLATE, "    inputs:\n      matrix:\n", "    inputs:\n      license-key:\n        type: string\n      matrix:\n"), /looks like a credential/],
    ["workflow_call secrets", mutate(TEMPLATE, "  workflow_call:\n", "  workflow_call:\n    secrets:\n      licenseKey:\n        required: false\n"), /workflow_call declares secrets/],
    ["vars.*", mutate(TEMPLATE, "          SPEC: ${{ inputs.spec }}\n          EXCLUDE_SPEC: ${{ inputs.exclude-spec }}\n          EXTRA_PLUGINS: ${{ inputs.extra-plugins }}\n          BROWSER: ${{ inputs.browser }}\n          TEST_DATA: ${{ inputs.test-data }}\n        run: |\n          [[", "          SPEC: ${{ vars.SPEC }}\n          EXCLUDE_SPEC: ${{ inputs.exclude-spec }}\n          EXTRA_PLUGINS: ${{ inputs.extra-plugins }}\n          BROWSER: ${{ inputs.browser }}\n          TEST_DATA: ${{ inputs.test-data }}\n        run: |\n          [["), /references vars/],
    ["vars.* in extra-plugins", mutate(TEMPLATE, "          EXTRA_PLUGINS: ${{ inputs.extra-plugins }}\n          BROWSER: ${{ inputs.browser }}\n          TEST_DATA: ${{ inputs.test-data }}\n        run: |\n          [[", "          EXTRA_PLUGINS: ${{ vars.PLUGINS }}\n          BROWSER: ${{ inputs.browser }}\n          TEST_DATA: ${{ inputs.test-data }}\n        run: |\n          [["), /references vars/],
    ["the job token on the E2E step", mutate(TEMPLATE, BROWSER_ENV, "          GH_TOKEN: ${{ github.token }}\n" + BROWSER_ENV), /GitHub token outside/],
    ["a literal CYPRESS_GITHUB_TOKEN env", mutate(TEMPLATE, BROWSER_ENV, "          CYPRESS_GITHUB_TOKEN: x\n" + BROWSER_ENV), /env variable named like a credential \(CYPRESS_GITHUB_TOKEN\)/],
    ["a literal GITHUB_TOKEN env", mutate(TEMPLATE, BROWSER_ENV, "          GITHUB_TOKEN: x\n" + BROWSER_ENV), /env variable named like a credential \(GITHUB_TOKEN\)/],
    ["CYPRESS_licenseKey env", mutate(TEMPLATE, BROWSER_ENV, "          CYPRESS_licenseKey: x\n" + BROWSER_ENV), /env variable named like a credential \(CYPRESS_licenseKey\)/],
    ["a job-level credential env", mutate(TEMPLATE, "    strategy:\n", "    env:\n      CYPRESS_apiKey: x\n    strategy:\n"), /env variable named like a credential \(CYPRESS_apiKey\)/],
    ["NPM_TOKEN on the JS step", mutate(TEMPLATE, "          COREPACK_ENABLE_NETWORK: \"0\"\n", "          COREPACK_ENABLE_NETWORK: \"0\"\n          NPM_TOKEN: x\n"), /private npm registry or its token/],
    ["npm.pkg.github.com in a body", mutate(TEMPLATE, YARN, "            echo \"@saturday-drive:registry=https://npm.pkg.github.com\" >> .npmrc\n" + YARN), /private npm registry or its token/],
    ["COMPOSER_AUTH on the JS step", mutate(TEMPLATE, "          COREPACK_ENABLE_NETWORK: \"0\"\n", "          COREPACK_ENABLE_NETWORK: \"0\"\n          COMPOSER_AUTH: '{\"github-oauth\":{\"github.com\":\"${{ github.token }}\"}}'\n"), /COMPOSER_AUTH only on the composer install --prefer-dist step/],
    // Pins and the actions allowlist.
    ["unpinned checkout", mutate(TEMPLATE, "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"), /not pinned to a full 40-char commit SHA/],
    ["unpinned upload", mutate(TEMPLATE, "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9", "actions/upload-artifact@v7"), /not pinned to a full 40-char commit SHA/],
    ["upload at another SHA", mutate(TEMPLATE, "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9", "actions/upload-artifact@" + "b".repeat(40)), /the upload must use exactly actions\/upload-artifact@cf430e0/],
    ["pick-runner at another SHA", mutate(TEMPLATE, "pick-runner@84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c", "pick-runner@" + "1".repeat(40)), /pick-runner must be pinned to 84b6c8c/],
    ["a cache on the E2E job", mutate(TEMPLATE, JS_NAME, "      - uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9\n        with:\n          path: /tmp/sdrr-yarn-cache\n          key: yarn-${{ runner.os }}-${{ matrix.php }}-${{ hashFiles('yarn.lock') }}\n" + JS_NAME), /a rack job may use only actions\/checkout, actions\/upload-artifact, written exactly \(rack-e2e\.yml\)/],
    ["setup-node on the E2E job", mutate(TEMPLATE, JS_NAME, "      - uses: actions/setup-node@" + "c".repeat(40) + "\n" + JS_NAME), /a rack job may use only actions\/checkout, actions\/upload-artifact/],
    ["persist-credentials true", mutate(TEMPLATE, "persist-credentials: false", "persist-credentials: true"), /persist-credentials: false/],
    // The artifact upload: exactly one, exactly E2E_UPLOAD.
    ["upload before the inputs are checked", mutate(TEMPLATE, "        if: always() && steps.check.outcome == 'success'\n", "        if: always()\n"), /the upload's if: must be exactly/],
    ["upload the home dir too", mutate(TEMPLATE, "            /tmp/sdrr-wp/server.log\n", "            /tmp/sdrr-wp/server.log\n            /tmp/home\n"), /the upload's with: must be exactly E2E_UPLOAD/],
    ["upload hidden files", mutate(TEMPLATE, "          retention-days: 7\n", "          retention-days: 7\n          include-hidden-files: true\n"), /the upload's with: must be exactly E2E_UPLOAD/],
    ["upload the whole workspace", mutate(TEMPLATE, "            ${{ inputs.working-directory }}/cypress/screenshots\n", "            ${{ inputs.working-directory }}\n"), /the upload's with: must be exactly E2E_UPLOAD/],
    ["upload env", mutate(TEMPLATE, UPLOAD_NAME, UPLOAD_NAME + "        env:\n          X: y\n"), /no env: on the upload step/],
    ["no upload", mutate(TEMPLATE, TEMPLATE.slice(TEMPLATE.indexOf("      # Screenshots of failed tests")), ""), /exactly one actions\/upload-artifact step \(found 0\)/],
    // Strategy.
    ["max-parallel unbounded", mutate(TEMPLATE, "max-parallel: ${{ (inputs.max-parallel >= 1 && inputs.max-parallel <= 5) && inputs.max-parallel || 3 }}", "max-parallel: ${{ inputs.max-parallel }}"), /strategy must be exactly E2E_STRATEGY/],
    ["matrix from elsewhere", mutate(TEMPLATE, "        include: ${{ fromJSON(inputs.matrix) }}\n", "        include: [{wpVersion: current, php: '8.3', theme: twentytwentyfive}]\n"), /strategy must be exactly E2E_STRATEGY/],
    ["fail-fast on", mutate(TEMPLATE, "      fail-fast: false\n", "      fail-fast: true\n"), /strategy must be exactly E2E_STRATEGY/],
    // Limits and failure handling.
    ["timeout over 60", mutate(TEMPLATE, "    timeout-minutes: 60 #", "    timeout-minutes: 90 #"), /timeout-minutes must be a literal 1-60/],
    ["services", mutate(TEMPLATE, "    strategy:\n", "    services:\n      db:\n        image: mariadb\n    strategy:\n"), /container:\/services:/],
    ["E2E step continue-on-error", mutate(TEMPLATE, E2E_NAME, E2E_NAME + "        continue-on-error: true\n"), /continue-on-error lets a failed step pass/],
    ["E2E step shell", mutate(TEMPLATE, E2E_NAME, E2E_NAME + "        shell: bash {0}\n"), /shell: changes how failures stop a step/],
    ["expression in the E2E body", mutate(TEMPLATE, CYPRESS, "          npx cypress run --spec \"${{ inputs.spec }}\"\n"), /expression inside a run: body/],
    // wp-e2e-setup must fail the step when it fails.
    ["plain call, output dropped", mutate(TEMPLATE, EVAL, `          wp-e2e-setup "$WP_WANT" "$PHP_VERSION" --theme "$THEME"\n`), /wp-e2e-setup only as eval/],
    ["eval || true", mutate(TEMPLATE, EVAL, EVAL.replace("\n", " || true\n")), /swallows failures|wp-e2e-setup only as eval/],
    ["set +e", mutate(TEMPLATE, EVAL, "          set +e\n" + EVAL), /turns off or swallows failures/],
    ["a trap", mutate(TEMPLATE, EVAL, "          trap 'exit 0' ERR\n" + EVAL), /turns off or swallows failures/],
    ["E2E step if:", mutate(TEMPLATE, E2E_NAME, E2E_NAME + "        if: inputs.composer\n"), /the wp-e2e-setup step has an if:/],
    // (a later line still names SDRR_WP_E2E_URL with exit 1, so the pinned body is what catches this one)
    ["no URL check after the eval", mutate(TEMPLATE, line('[ "${SDRR_WP_E2E_URL:-}" = "http://127.0.0.1:8888" ]'), ""), /exactly the reviewed body \(E2E_BODY\)/],
    ["no URL check at all", TEMPLATE.split("\n").filter((l) => !(l.includes("SDRR_WP_E2E_URL") && l.includes("exit 1"))).join("\n"), /check the exported SDRR_WP_E2E_URL/],
    ["Cypress in another step", mutate(TEMPLATE, CYPRESS, "\n      - name: Cypress\n        run: npx cypress run\n"), /the test command \(.*\) must run in this step, after wp-e2e-setup/],
    ["wp-e2e-setup in two steps", mutate(TEMPLATE, JS_NAME, "      - run: wp-e2e-setup stop\n" + JS_NAME), /exactly one step must run wp-e2e-setup/],
    // The pinned E2E body: each check that keeps a token out, or the run honest.
    ["the token unset loop dropped", mutate(TEMPLATE, UNSET_LOOP, ""), /exactly the reviewed body \(E2E_BODY\)/],
    ["the config token check dropped", mutate(TEMPLATE, TOKEN_CHECK, ""), /exactly the reviewed body \(E2E_BODY\)/],
    ["the toolkit given the token back", mutate(TEMPLATE, line('node "$SDRR_WP_E2E_TOOLKIT/bin/cli.js" setup'), line('node "$SDRR_WP_E2E_TOOLKIT/bin/cli.js" setup').replace("node ", "GITHUB_TOKEN=\"$T\" node ")), /exactly the reviewed body \(E2E_BODY\)|names GITHUB_TOKEN/],
    ["a sync_config download", mutate(TEMPLATE, line('wp nf-e2e generate "$collection"'), "            wp nf-e2e sync_config --force\n" + line('wp nf-e2e generate "$collection"')), /exactly the reviewed body \(E2E_BODY\)/],
    ["Cypress failures swallowed", mutate(TEMPLATE, CYPRESS, CYPRESS.replace("\n", " || echo failed\n")), /exactly the reviewed body \(E2E_BODY\)|must run in this step/],
    ["exit 0 before Cypress", mutate(TEMPLATE, CYPRESS, "          exit 0\n" + CYPRESS), /exactly the reviewed body \(E2E_BODY\)/],
    // The pinned JS install body.
    ["unfrozen install", mutate(TEMPLATE, YARN, YARN.replace("--frozen-lockfile ", "")), /exactly the reviewed body \(JS_INSTALL_BODY\)/],
    ["install scripts on", mutate(TEMPLATE, YARN, YARN.replace("--ignore-scripts ", "")), /exactly the reviewed body \(JS_INSTALL_BODY\)/],
    ["registry check dropped", mutate(TEMPLATE, line("yarn.lock resolves the packages above"), ""), /exactly the reviewed body \(JS_INSTALL_BODY\)/],
    ["a repo .npmrc allowed", mutate(TEMPLATE, line('for f in .npmrc .yarnrc .yarnrc.yml; do'), "          for f in .yarnrc.yml; do\n"), /exactly the reviewed body \(JS_INSTALL_BODY\)/],
    ["a second install step", mutate(TEMPLATE, "      - name: Build\n", "      - name: More deps\n        run: npm install left-pad\n      - name: Build\n"), /exactly one step may run yarn, npm, npx or pnpm \(the JS install\) \(found 2\)/],
    // Review bypasses (security review, 2026-11-21): the input check pinned, ordering enforced.
    ["the input check replaced", mutate(TEMPLATE, line('[[ "$BROWSER" =~ ^(chrome-for-testing|electron)$ ]]'), ""), /exactly the reviewed body \(CHECK_BODY\)/],
    // The add-on inputs (2026-11-21): baked core, extra plugins, exclude-spec.
    ["the extra-plugins allowlist widened", mutate(TEMPLATE, "              mailpoet) ;;\n", "              mailpoet|akismet) ;;\n"), /exactly the reviewed body \(CHECK_BODY\)/],
    ["the extra-plugins allowlist dropped", mutate(TEMPLATE, "              *) echo \"::error::extra-plugins: '$p' is not a plugin this lane installs (allowed: mailpoet)\"; exit 1 ;;\n", "              *) ;;\n"), /exactly the reviewed body \(CHECK_BODY\)/],
    ["the extra-plugins duplicate check dropped", mutate(TEMPLATE, line("::error::extra-plugins names a plugin twice"), ""), /exactly the reviewed body \(CHECK_BODY\)/],
    ["the extra-plugins form check dropped", mutate(TEMPLATE, line("::error::extra-plugins must be plugin names"), ""), /exactly the reviewed body \(CHECK_BODY\)/],
    ["the exclude-spec character check dropped", mutate(TEMPLATE, line("::error::exclude-spec has unexpected characters"), ""), /exactly the reviewed body \(CHECK_BODY\)/],
    ["the exclude-spec .. check dropped", mutate(TEMPLATE, line("::error::exclude-spec must be relative"), ""), /exactly the reviewed body \(CHECK_BODY\)/],
    ["baked core always installed (core's own repo too)", mutate(TEMPLATE, line('if [ "$PLUGIN_SLUG" != ninja-forms ]; then args+=(--plugin ninja-forms); fi'), "          args+=(--plugin ninja-forms)\n"), /exactly the reviewed body \(E2E_BODY\)/],
    ["baked core never installed", mutate(TEMPLATE, line('if [ "$PLUGIN_SLUG" != ninja-forms ]; then args+=(--plugin ninja-forms); fi'), ""), /exactly the reviewed body \(E2E_BODY\)/],
    ["extra plugins unchecked into wp-e2e-setup", mutate(TEMPLATE, line('for p in "${extra[@]}"; do args+=(--plugin "$p"); done'), "          args+=($EXTRA_PLUGINS)\n"), /exactly the reviewed body \(E2E_BODY\)/],
    ["exclude-spec without the toolkit's excludes", mutate(TEMPLATE, '\\"cypress/**/util-*.js\\",\\"cypress/**/*-config.js\\",\\"cypress/support/**\\",', ""), /exactly the reviewed body \(E2E_BODY\)|must run in this step/],
    ["the config unquoted", mutate(TEMPLATE, '--config "$config"', "--config $config"), /exactly the reviewed body \(E2E_BODY\)|must run in this step/],
    ["the input check gone", mutate(TEMPLATE, "        id: check\n", ""), /no step with id: check/],
    ["the input check skippable", mutate(TEMPLATE, "        id: check\n", "        id: check\n        if: inputs.composer\n"), /the Check inputs step has no if:/],
    ["a working-directory step before the check", mutate(TEMPLATE, "      - name: Check inputs\n", "      - name: Early\n        working-directory: ${{ inputs.working-directory }}\n        run: ls\n      - name: Check inputs\n"), /uses inputs\.working-directory before the Check inputs step validated it/],
    ["a bare yarn step (installs, with scripts)", mutate(TEMPLATE, "      - name: Build\n", "      - name: More deps\n        run: yarn --ignore-engines\n      - name: Build\n"), /exactly one step may run yarn, npm, npx or pnpm \(the JS install\) \(found 2\)/],
    ["an npx step", mutate(TEMPLATE, "      - name: Build\n", "      - name: Tool\n        run: npx --yes some-pkg@latest\n      - name: Build\n"), /exactly one step may run yarn, npm, npx or pnpm/],
    ["the upload before the E2E step", mutate(mutate(TEMPLATE, TEMPLATE.slice(TEMPLATE.indexOf("      # Screenshots of failed tests")), ""), E2E_NAME, TEMPLATE.slice(TEMPLATE.indexOf("      # Screenshots of failed tests")) + "\n" + E2E_NAME), /the upload must be the job's last step/],
    ["credential unset moved after the site starts", mutate(mutate(TEMPLATE, UNSET_LOOP, ""), CYPRESS, UNSET_LOOP + CYPRESS), /exactly the reviewed body \(E2E_BODY\)/],
    // Labels: another flavor's profile doesn't fit this job.
    ["asks for img-wp", mutate(TEMPLATE, LABELS, LABELS.replace("img-wp-e2e", "img-wp")), /exactly one step must run wp-test-setup|a rack job may use only actions\/checkout, actions\/cache/],
    ["sd-rack-small", mutate(TEMPLATE, LABELS, LABELS.replace(`"sd-rack"`, `"sd-rack-small"`)), /labels must be exactly/],
  ];
  for (const [why, text, want] of cases) refused(text, want, why);
  // Comments and blank lines are not part of a pinned body.
  assert.deepEqual(rackWorkflowProblems(mutate(TEMPLATE, CYPRESS, "\n          # run them\n" + CYPRESS)), []);
});

test("the add-on inputs agree with the image and the toolkit: allowlist ⊆ baked plugins, core baked, the toolkit's excludes kept", () => {
  const root = join(DIR, "..", "..");
  const baked = readFileSync(join(root, "images", "wp-e2e", "plugins.txt"), "utf8").split("\n").filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#")).map((l) => l.trim().split(/\s+/)[0]);
  assert.ok(baked.includes("ninja-forms"), "Ninja Forms core is baked (the lane installs it for every add-on)");
  for (const p of E2E_EXTRA_PLUGINS) assert.ok(baked.includes(p), `extra plugin ${p} is pinned in images/wp-e2e/plugins.txt`);
  assert.ok(!E2E_EXTRA_PLUGINS.includes("ninja-forms"), "core is not an extra plugin");
  // CHECK_BODY's allowlist is exactly E2E_EXTRA_PLUGINS, and the input's description names them.
  assert.ok(CHECK_BODY.includes(`${E2E_EXTRA_PLUGINS.join("|")}) ;;`), "CHECK_BODY's case line is the allowlist");
  assert.ok(CHECK_BODY.some((l) => l.includes(`(allowed: ${E2E_EXTRA_PLUGINS.join(", ")})`)));
  const inputs = doc()["on"].workflow_call.inputs;
  for (const p of E2E_EXTRA_PLUGINS) assert.match(inputs["extra-plugins"].description, new RegExp(`\\b${p}\\b`));
  // The toolkit's own excludeSpecPattern, read from the snapshot's config.
  const cfg = readFileSync(join(root, "wp", "e2e", "toolkit", "config", "cypress.config.js"), "utf8");
  const m = /excludeSpecPattern:\s*\[([^\]]*)\]/.exec(cfg);
  assert.ok(m, "the toolkit config has an excludeSpecPattern");
  assert.deepEqual([...m[1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]), [...TOOLKIT_EXCLUDES]);
  const exLine = E2E_BODY.find((l) => l.includes("excludeSpecPattern"))!;
  assert.ok(exLine.includes(TOOLKIT_EXCLUDES.map((p) => `\\"${p}\\",`).join("") + `\\"$EXCLUDE_SPEC\\"`), exLine);
});

test("the shared rules new with this profile hold for rack-unit.yml and rack-integration.yml too", () => {
  for (const f of ["rack-unit.yml", "rack-integration.yml"]) {
    const t = readFileSync(join(DIR, f), "utf8");
    assert.deepEqual(rackWorkflowProblems(t), [], f);
    const step = "        run: |\n";
    const at = t.indexOf("        env:\n");
    assert.ok(at > 0, f);
    const withEnv = t.slice(0, at) + "        env:\n          NODE_AUTH_TOKEN: x\n" + t.slice(at + "        env:\n".length);
    const p = rackWorkflowProblems(withEnv);
    assert.ok(p.some((x) => /private npm registry or its token/.test(x)) && p.some((x) => /env variable named like a credential \(NODE_AUTH_TOKEN\)/.test(x)), `${f}: ${JSON.stringify(p)}`);
    assert.ok(t.includes(step));
    // An upload-artifact step is not in their allowlists.
    const up = t.replace("      - name: Check inputs\n", "      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9\n        with:\n          path: .\n      - name: Check inputs\n");
    assert.notEqual(up, t, f);
    assert.ok(rackWorkflowProblems(up).some((x) => /uses actions\/upload-artifact: a rack job may use only/.test(x)), f);
  }
});

test("example-caller-e2e-addon.yml (an add-on: zapier) passes the caller check and uses only the template's inputs, with valid add-on values", () => {
  const addon = readFileSync(join(DIR, "example-caller-e2e-addon.yml"), "utf8");
  assert.deepEqual(callerProblems(addon), []);
  const w = (parseYaml(addon) as Record<string, any>)["jobs"]["rack-e2e"]["with"] as Record<string, string>;
  const inputs = doc()["on"].workflow_call.inputs;
  for (const k of Object.keys(w)) assert.ok(inputs[k], `the caller passes ${k}, which rack-e2e.yml doesn't take`);
  assert.equal(w["exclude-spec"], "cypress/**/*verify-licenses*");
  assert.match(w["exclude-spec"]!, /^[A-Za-z0-9._/*{},-]*$/);
  assert.notEqual(w["plugin-slug"], "ninja-forms", "an add-on, so the lane bakes core in");
  assert.equal(w["install-js"], "false");
  // The hosted lane keeps the licence key; the rack call never gets secrets.
  assert.match(addon, /licenseKey: \$\{\{ secrets\.LICENSEKEY \}\}/);
  assert.ok(callerProblems(mutate(addon, "      # secrets: never here\n", "    secrets: inherit\n")).some((p) => /passes secrets to the rack workflow/.test(p)));
});

test("caller check: example-caller-e2e.yml passes; refs, secrets and matrices are checked", () => {
  assert.deepEqual(callerProblems(CALLER), []);
  const MATRIX_START = `        [{"wpVersion":"current","php":"8.1","theme":"twentytwentyfive"},\n`;
  const cases: Array<[string, string, RegExp]> = [
    ["another ref", mutate(CALLER, "rack-e2e.yml@main", "rack-e2e.yml@develop"), /use exactly one of/],
    ["another repo", mutate(CALLER, "uses: Saturday-Drive/nf-workflows/.github/workflows/rack-e2e.yml", "uses: someone/nf-workflows/.github/workflows/rack-e2e.yml"), /use exactly one of/],
    ["secrets: inherit", mutate(CALLER, "      # secrets: never here\n", "    secrets: inherit\n"), /passes secrets to the rack workflow/],
    ["the hosted lane's matrix output", mutate(CALLER, "      matrix: >-\n" + MATRIX_START, "      matrix: ${{ needs.load-matrix.outputs.include }}\n      x: >-\n" + MATRIX_START), /references the needs context/],
    ["vars in with:", mutate(CALLER, "      plugin-slug: ninja-forms\n", "      plugin-slug: ${{ vars.SLUG }}\n"), /references vars/],
    ["a token in with:", mutate(CALLER, "      build-command: yarn build:all\n", "      build-command: GITHUB_TOKEN=x yarn build\n"), /names GITHUB_TOKEN/],
    ["extra permission", mutate(CALLER, "      id-token: write\n    with:\n      matrix", "      id-token: write\n      pull-requests: write\n    with:\n      matrix"), /permissions must be only/],
    ["PHP 7.4 row", mutate(CALLER, MATRIX_START, MATRIX_START.replace('"8.1"', '"7.4"')), /row 1 php "7\.4" is not 8\.x/],
    ["trunk", mutate(CALLER, MATRIX_START, MATRIX_START.replace('"current"', '"trunk"')), /row 1 wpVersion "trunk" is not/],
    ["a theme no baked version bundles", mutate(CALLER, MATRIX_START, MATRIX_START.replace("twentytwentyfive", "twentytwentyone")), /row 1 theme "twentytwentyone" is not/],
    ["not JSON", mutate(CALLER, MATRIX_START, MATRIX_START.replace("[{", "[{,")), /matrix is not JSON/],
    ["11 rows", mutate(CALLER, MATRIX_START, MATRIX_START + MATRIX_START.replace("[{", "{").repeat(6)), /matrix must be a JSON array of 1-10 rows/],
    ["no matrix", mutate(CALLER, "      matrix: >-\n", "      not-matrix: >-\n"), /rack-e2e\.yml needs a matrix: input/],
    ["no hosted lane", mutate(mutate(CALLER, "    uses: Saturday-Drive/nf-workflows/.github/workflows/cypress.yml@main\n", "    uses: Saturday-Drive/nf-workflows/.github/workflows/rack-e2e.yml@develop\n"), "    runs-on: ubuntu-latest\n", "    runs-on: [self-hosted, sd-rack]\n"), /no hosted-only job/],
  ];
  for (const [why, text, want] of cases) {
    const problems = callerProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `${why}: ${JSON.stringify(problems)}`);
  }
  // A golden matrix row with php as a JSON number (as the file has it) is fine.
  assert.deepEqual(callerProblems(mutate(CALLER, MATRIX_START, MATRIX_START.replace('"8.1"', "8.1"))), []);
});

// ------------------------------------------------- the run: bodies, executed

const CTX = (over: Partial<Ctx["inputs"]> = {}, matrix: Ctx["matrix"] = { wpVersion: "WordPress/WordPress#6.9.7", php: 8.2, theme: "twentytwentythree" }, workspace = "/w"): Ctx => ({
  workspace,
  inputs: { "plugin-slug": "ninja-forms", "working-directory": ".", spec: "cypress/e2e/**/*.test.js", browser: "electron", "max-parallel": 3, composer: true, "install-js": true, "build-command": "yarn build:all", "test-data": "auto", "exclude-spec": "", "extra-plugins": "", matrix: "", ...over },
  matrix,
  strategy: { "job-total": 5 },
});
const stepOf = (ctx: Ctx, name: RegExp) => jobSteps(TEMPLATE, ctx).find((s) => name.test(s.name))!;

/** Run a step body as GitHub's default shell does, /opt/ replaced by a fake root. */
function runBody(body: string, o: { cwd: string; env: Record<string, string>; fakeOpt?: string; path?: string }) {
  const script = join(o.cwd, "..", `.step-${Math.random().toString(36).slice(2)}.sh`);
  writeFileSync(script, o.fakeOpt ? body.replaceAll("/opt/", `${o.fakeOpt}/`) : body);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
    cwd: o.cwd,
    encoding: "utf8",
    env: { PATH: o.path ?? process.env["PATH"]!, HOME: o.cwd, ...o.env },
  });
  rmSync(script, { force: true });
  return r;
}
const scratch = () => mkdtempSync(join(tmpdir(), "rack-e2e-"));
const exe = (p: string, body: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, body); chmodSync(p, 0o755); };

test("the Check inputs step: only baked versions, PHP and themes, safe paths and known browsers pass; outputs are normalised", () => {
  const d = scratch();
  try {
    const opt = join(d, "opt");
    mkdirSync(join(opt, "php"), { recursive: true });
    mkdirSync(join(opt, "wp"), { recursive: true });
    writeFileSync(join(opt, "php", "versions"), "8.0\n8.1\n8.2\n8.3\n8.4\n8.5\n");
    writeFileSync(join(opt, "wp", "versions"), "latest 7.1.5 x\nprevious 7.0.9 x\nminimum 6.9.12 x\ngolden 7.0.4 x\ngolden 6.9.7 x\n");
    const repo = join(d, "repo");
    mkdirSync(repo);
    const run = (over: Partial<Ctx["inputs"]>, matrix: Ctx["matrix"], total = 5) => {
      const ctx = CTX(over, matrix, repo);
      ctx.strategy = { "job-total": total };
      const s = stepOf(ctx, /^Check inputs/);
      const out = join(d, "out");
      writeFileSync(out, "");
      const r = runBody(s.run!, { cwd: repo, env: { ...s.env, GITHUB_OUTPUT: out }, fakeOpt: opt });
      return { ...r, outputs: readFileSync(out, "utf8") };
    };
    const golden = [
      { wpVersion: "current", php: 8.1, theme: "twentytwentyfive" },
      { wpVersion: "current", php: 8.4, theme: "twentytwentyfive" },
      { wpVersion: "WordPress/WordPress#6.9.7", php: 8.2, theme: "twentytwentythree" },
      { wpVersion: "WordPress/WordPress#7.0.4", php: 8.3, theme: "twentytwentyfour" },
      { wpVersion: "current", php: 8.5, theme: "twentytwentyfive" },
    ];
    for (const row of golden) {
      const r = run({}, row);
      assert.equal(r.status, 0, `${JSON.stringify(row)}: ${r.stdout}${r.stderr}`);
    }
    let r = run({ browser: "chrome-for-testing" }, golden[2]!);
    assert.equal(r.outputs, "php=8.2\nartifact=cypress-php8.2-wp6.9.7-twentytwentythree-chrome-for-testing\n");
    // fromJSON turns a JSON 8.0 into 8.
    r = run({}, { wpVersion: "latest", php: 8, theme: "twentytwentyfive" });
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.outputs, /^php=8\.0\nartifact=cypress-php8\.0-wplatest-twentytwentyfive-electron\n$/);
    const bad = (over: Partial<Ctx["inputs"]>, matrix: Ctx["matrix"], want: RegExp, why: string, total = 5) => {
      const x = run(over, matrix, total);
      assert.notEqual(x.status, 0, `${why}: accepted`);
      assert.match(x.stdout, want, why);
      assert.equal(x.outputs, "", `${why}: outputs written`);
    };
    const ok = golden[0]!;
    bad({}, { ...ok, wpVersion: "6.8.3" }, /::error::WordPress 6\.8\.3 is not baked into this image/, "unbaked x.y.z");
    bad({}, { ...ok, wpVersion: "WordPress/WordPress#6.8.3" }, /::error::WordPress WordPress\/WordPress#6\.8\.3 is not baked/, "unbaked golden form");
    for (const v of ["trunk", "nightly", "WordPress/WordPress#master", "7.1.5; id", "$(id)", "../7.1.5", ""]) bad({}, { ...ok, wpVersion: v }, /::error::bad wpVersion/, `wpVersion ${v}`);
    for (const v of ["7.4", "9.0", "8.10", "8.3; id", "latest"]) bad({}, { ...ok, php: v }, /::error::bad PHP version/, `php ${v}`);
    bad({}, { ...ok, php: "8.9" }, /::error::PHP 8\.9 is not in this image/, "unbaked PHP");
    for (const v of ["twentytwentyone", "my-theme", "../x", ""]) bad({}, { ...ok, theme: v }, /::error::theme '.*' is not one every baked WordPress bundles/, `theme ${v}`);
    for (const v of ["Ninja-Forms", "../x", "a b", "", "-x"]) bad({ "plugin-slug": v }, ok, /::error::plugin-slug/, `slug ${v}`);
    for (const v of ["/abs", "..", "../x", "a/../b"]) bad({ "working-directory": v }, ok, /::error::working-directory must be relative/, `workdir ${v}`);
    bad({ "working-directory": "missing" }, ok, /::error::no directory missing/, "missing workdir");
    for (const v of ["/etc/passwd", "../x.js", "a/../b.js"]) bad({ spec: v }, ok, /::error::spec must be relative/, `spec ${v}`);
    for (const v of ["a.js;id", "$(id).js", "a b.js"]) bad({ spec: v }, ok, /::error::spec has unexpected characters/, `spec ${v}`);
    for (const v of ["chrome", "firefox", "chromium", ""]) bad({ browser: v }, ok, /::error::browser must be chrome-for-testing or electron/, `browser ${v}`);
    for (const v of ["../x", "A", "x y"]) bad({ "test-data": v }, ok, /::error::test-data must be/, `test-data ${v}`);
    // A named collection (paypal's is paypal-express, which auto never picks) passes the form check.
    assert.equal(run({ "test-data": "paypal-express", "plugin-slug": "ninja-forms-paypal" }, ok).status, 0);
    // extra-plugins: empty or the allowlist (mailpoet), single spaces, never the plugin under test.
    for (const v of ["", "mailpoet"]) assert.equal(run({ "extra-plugins": v, "plugin-slug": "ninja-forms-mailpoet" }, ok).status, 0, `extra-plugins '${v}'`);
    for (const v of ["akismet", "mailpoet akismet", "ninja-forms", "mail-poet"]) bad({ "extra-plugins": v }, ok, /::error::extra-plugins: '\S+' is not a plugin this lane installs \(allowed: mailpoet\)/, `extra-plugins ${v}`);
    for (const v of ["MailPoet", "mailpoet;id", "$(id)", " mailpoet", "mailpoet ", "mailpoet  mailpoet", "mailpoet\tx", "mailpoet\nakismet", "../mailpoet", "mailpoet,akismet", "*"]) bad({ "extra-plugins": v }, ok, /::error::extra-plugins must be plugin names separated by single spaces/, `extra-plugins ${JSON.stringify(v)}`);
    bad({ "extra-plugins": "mailpoet mailpoet", "plugin-slug": "ninja-forms-mailpoet" }, ok, /::error::extra-plugins names a plugin twice/, "a plugin twice");
    bad({ "extra-plugins": "mailpoet", "plugin-slug": "mailpoet" }, ok, /::error::extra-plugins names the plugin under test \(mailpoet\)/, "extra plugin = the plugin under test");
    // exclude-spec: empty, or one glob with spec's characters.
    for (const v of ["", "cypress/**/*verify-licenses*", "cypress/e2e/{050-verify-licenses,100-api-settings}.test.js"]) assert.equal(run({ "exclude-spec": v }, ok).status, 0, `exclude-spec '${v}'`);
    for (const v of ["/etc/passwd", "..", "../x.js", "cypress/../x.js", "a/.."]) bad({ "exclude-spec": v }, ok, /::error::exclude-spec must be relative, without \.\./, `exclude-spec ${v}`);
    for (const v of ['a"]}', "a\\b", "a b", "$(id)", "a;b", "a'b", "a`id`", "a\nb", "x=1,video=true"]) bad({ "exclude-spec": v }, ok, /::error::exclude-spec has unexpected characters/, `exclude-spec ${JSON.stringify(v)}`);
    bad({}, ok, /::error::at most 10 matrix rows/, "11 rows", 11);
    // Not the wp-e2e flavor.
    rmSync(join(opt, "wp", "versions"));
    bad({}, ok, /::error::\S*\/wp\/versions missing: not the wp-e2e flavor/, "no /opt/wp/versions");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("the JS install step: toolkit dropped, only public-registry lockfiles, frozen and without scripts", () => {
  const d = scratch();
  try {
    const bin = join(d, "bin");
    const log = join(d, "calls.log");
    exe(join(bin, "yarn"), `#!/usr/bin/env bash\necho "yarn $*" >> "${log}"\n`);
    exe(join(bin, "npm"), `#!/usr/bin/env bash\necho "npm $*" >> "${log}"\n`);
    const repo = join(d, "repo");
    const s = stepOf(CTX({}, undefined, repo), /^JS dependencies/);
    assert.deepEqual(s.env, { YARN_CACHE_FOLDER: "/tmp/sdrr-yarn-cache", COREPACK_ENABLE_NETWORK: "0" });
    const TOOLKIT_LOCK = `"@ninja-forms/e2e-testing-toolkit@github:Saturday-Drive/nf-e2e-testing-toolkit":\n  version "1.1.0"\n  resolved "git+ssh://git@github.com/Saturday-Drive/nf-e2e-testing-toolkit.git#091e16705849a3c67a3ca86a45497ed977beeef7"\n  dependencies:\n    cypress "^14.0.2"\n\n`;
    const LEFTPAD = `left-pad@^1.3.0:\n  version "1.3.0"\n  resolved "https://registry.yarnpkg.com/left-pad/-/left-pad-1.3.0.tgz#5b8a3a7765dfe001261dde915589e782f8c94d1e"\n\n`;
    const pkg = { name: "ninja-forms", devDependencies: { "@ninja-forms/e2e-testing-toolkit": "github:Saturday-Drive/nf-e2e-testing-toolkit", "left-pad": "^1.3.0" } };
    // Files are relative to the repo root (GITHUB_WORKSPACE); the step runs in `sub` (the working-directory).
    const setup = (files: Record<string, string>, sub = ".") => {
      rmSync(repo, { recursive: true, force: true });
      mkdirSync(repo);
      for (const [f, c] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), c); }
      mkdirSync(join(repo, sub), { recursive: true });
      writeFileSync(log, "");
      return runBody(s.run!, { cwd: join(repo, sub), env: { ...s.env, GITHUB_WORKSPACE: repo }, path: `${bin}:${process.env["PATH"]}` });
    };
    // Good: the toolkit leaves package.json, its lock entry stays, yarn frozen without scripts.
    const lock = "# yarn lockfile v1\n\n\n" + TOOLKIT_LOCK + LEFTPAD;
    let r = setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).devDependencies, { "left-pad": "^1.3.0" });
    assert.equal(readFileSync(join(repo, "yarn.lock"), "utf8"), lock, "yarn.lock untouched");
    assert.equal(readFileSync(log, "utf8"), "yarn install --frozen-lockfile --ignore-scripts --non-interactive --no-progress\n");
    // npm with a public package-lock.
    r = setup({ "package.json": JSON.stringify({ name: "x" }), "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/left-pad": { resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" } } }) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(log, "utf8"), "npm ci --ignore-scripts --no-audit --no-fund\n");
    const refusedBefore = (x: ReturnType<typeof setup>, want: RegExp, why: string) => {
      assert.notEqual(x.status, 0, `${why}: accepted`);
      assert.match(x.stdout, want, why);
      assert.equal(readFileSync(log, "utf8"), "", `${why}: an install ran`);
    };
    // A private package elsewhere in the lock (not the toolkit's own entry).
    refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock + `"@saturday-drive/x@^1.0.0":\n  version "1.0.0"\n  resolved "https://npm.pkg.github.com/download/@saturday-drive/x/1.0.0/abc"\n\n` }), /::error::yarn\.lock resolves the packages above outside the public npm registry/, "npm.pkg.github.com in yarn.lock");
    refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock + `other@github:someone/other:\n  version "1.0.0"\n  resolved "git+ssh://git@github.com/someone/other.git#abc"\n\n` }), /outside the public npm registry/, "another git dependency");
    refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock + `x@^1:\n  version "1.0.0"\n  resolved "http://registry.yarnpkg.com/x/-/x-1.0.0.tgz"\n\n` }), /outside the public npm registry/, "plain http");
    refusedBefore(setup({ "package.json": JSON.stringify({ name: "x" }), "package-lock.json": JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/x": { resolved: "https://npm.pkg.github.com/x.tgz" } } }) }), /::error::package-lock\.json resolves the packages above outside/, "private package-lock entry");
    for (const rc of [".npmrc", ".yarnrc", ".yarnrc.yml"]) refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock, [rc]: "registry=https://npm.pkg.github.com\n" }), new RegExp(`::error::\\S*/\\${rc} in the repo`), rc);
    // An rc file in a parent of the working directory (yarn and npm read those too), up to the repo root.
    for (const rc of [".npmrc", ".yarnrc"]) refusedBefore(setup({ "plugin/package.json": JSON.stringify(pkg), "plugin/yarn.lock": lock, [rc]: "@saturday-drive:registry=https://npm.pkg.github.com\n" }, "plugin"), new RegExp(`::error::${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\${rc} in the repo`), `${rc} one level up`);
    r = setup({ "plugin/package.json": JSON.stringify(pkg), "plugin/yarn.lock": lock }, "plugin");
    assert.equal(r.status, 0, `the working directory below the root: ${r.stdout}${r.stderr}`);
    // Review bypasses of the lockfile check (security review, 2026-11-21).
    refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": lock + `"@ninja-forms/e2e-testing-toolkit@git+ssh://git@github.com/x/y.git", left-pad@^1.0.0:\n  version "1.0.0"\n  resolved "https://evil.example/left-pad-1.0.0.tgz"\n\n` }), /outside the public npm registry/, "a multi-pattern header starting with the toolkit");
    refusedBefore(setup({ "package.json": JSON.stringify(pkg), "yarn.lock": (lock + `x@^1:\n  version "1.0.0"\n  resolved "https://evil.example/x.tgz"\n\n`).replace(/\n/g, "\r\n") }), /::error::yarn\.lock has CR line endings/, "a CRLF yarn.lock");
    refusedBefore(setup({ "package.json": JSON.stringify({ name: "x" }), "package-lock.json": JSON.stringify({ lockfileVersion: 1, dependencies: { evil: { resolved: "git+ssh://git@github.com/x/evil.git" } } }) }), /::error::package-lock\.json lockfileVersion 1: only version 2 or 3 is read/, "a v1 package-lock");
    refusedBefore(setup({ "package.json": JSON.stringify(pkg) }), /::error::no yarn\.lock or package-lock\.json/, "no lockfile");
    refusedBefore(setup({}), /::error::install-js is on, but there is no package\.json/, "no package.json");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

/**
 * Fakes for the E2E step: wp-e2e-setup with the real one's output contract
 * (FAKE_MODE ok | fail | silent | wrongurl), wp, the toolkit's cli.js
 * (FAKE_CONFIG ok | token | elsewhere) and a Cypress that records its
 * arguments and environment.
 */
function e2eFakes(d: string) {
  const bin = join(d, "bin");
  const log = join(d, "calls.log");
  const core = join(d, "wp", "core");
  const plugins = join(core, "wp-content", "plugins") + "/";
  mkdirSync(plugins, { recursive: true });
  writeFileSync(join(core, "wp-config.php"), "<?php\n");
  writeFileSync(join(d, "wp", "wp-cli.yml"), "path: x\n");
  exe(join(bin, "wp-e2e-setup"), `#!/usr/bin/env bash
echo "wp-e2e-setup $*" >> "${log}"
env > "${join(d, "setup-env.txt")}"   # what the site's PHP server would start with
case "$FAKE_MODE" in
  fail) echo "wp-e2e-setup: boom" >&2; echo false; exit 1 ;;
  silent) exit 1 ;;
esac
url=http://127.0.0.1:8888; [ "$FAKE_MODE" = wrongurl ] && url=http://0.0.0.0:8888
# Like the real one: each --plugin lands in the site's plugins dir (coretoo: core even when not asked).
while [ "$#" -gt 0 ]; do if [ "$1" = --plugin ]; then mkdir -p "${plugins}$2"; shift; fi; shift; done
[ "$FAKE_MODE" = coretoo ] && mkdir -p "${plugins}ninja-forms"
echo "export WP_CORE_DIR='${core}'"
echo "export WP_VERSION='6.9.7'"
echo "export SDRR_WP_E2E_URL='$url'"
echo "export SDRR_WP_PLUGINS_DIR='${plugins}'"
echo "export WP_CLI_CONFIG_PATH='${join(d, "wp", "wp-cli.yml")}'"
echo "export SDRR_WP_CLI_PREFIX='env '"
`);
  exe(join(bin, "wp"), `#!/usr/bin/env bash\necho "wp $*" >> "${log}"\n`);
  const tk = join(d, "toolkit");
  // Like the real snapshot (wp/e2e/toolkit/package.json, no "type"): its own package.json
  // makes bin/cli.js CommonJS wherever TMPDIR is, never an ancestor package.json.
  mkdirSync(tk, { recursive: true });
  writeFileSync(join(tk, "package.json"), JSON.stringify({ name: "@ninja-forms/e2e-testing-toolkit", version: "1.1.0" }));
  exe(join(tk, "bin", "cli.js"), `#!/usr/bin/env node
const fs = require("fs");
fs.appendFileSync(${JSON.stringify(log)}, "toolkit " + process.argv.slice(2).join(" ") + "\\n");
fs.writeFileSync(${JSON.stringify(join(d, "toolkit-env.json"))}, JSON.stringify(process.env));
const a = process.argv;
const url = process.env.FAKE_CONFIG === "elsewhere" ? "http://localhost:8888" : a[a.indexOf("--external-url") + 1];
const tok = process.env.FAKE_CONFIG === "token" ? "ghs_leaked" : (process.env.GITHUB_TOKEN || "");
fs.writeFileSync("cypress.config.js", "module.exports = { env: { precli: '" + a[a.indexOf("--wp-cli-prefix") + 1] + "', GITHUB_TOKEN: '" + tok + "', }, e2e: { baseUrl: '" + url + "' } }\\n");
`);
  for (const p of ["cypress", "cypress-plugin-tab", "@scope/a", "@scope/b", "@other/c"]) {
    mkdirSync(join(tk, "node_modules", p), { recursive: true });
    writeFileSync(join(tk, "node_modules", p, "package.json"), JSON.stringify({ name: p, version: p === "cypress" ? "14.5.4" : "1.0.0" }));
  }
  exe(join(tk, "node_modules", ".bin", "cypress"), `#!/usr/bin/env bash
echo "cypress $*" >> "${log}"
env > "${join(d, "cypress-env.txt")}"
exit "\${FAKE_CYPRESS_RC:-0}"
`);
  const data = join(d, "data");
  mkdirSync(join(data, "ninja-forms", "forms"), { recursive: true });
  mkdirSync(join(data, "stripe"), { recursive: true });
  writeFileSync(join(data, "ninja-forms", "ninja-forms-collection.json"), "{}");
  mkdirSync(join(tk, "templates"), { recursive: true });
  writeFileSync(join(tk, "templates", "nf-e2e-data-generator.php"), "<?php // fake\n");
  return { bin, log, core, plugins, tk, data };
}

test("the E2E step: a failed or wrong setup stops it before Cypress; a good one installs the plugin and data, keeps tokens out and runs Cypress", () => {
  const d = scratch();
  try {
    const f = e2eFakes(d);
    const repo = join(d, "repo");
    const run = (over: Partial<Ctx["inputs"]>, env: Record<string, string> = {}, prep?: () => void) => {
      rmSync(repo, { recursive: true, force: true });
      mkdirSync(repo);
      rmSync(join(f.plugins), { recursive: true, force: true });
      mkdirSync(f.plugins, { recursive: true });
      rmSync(join(d, "cypress-env.txt"), { force: true });
      prep?.();
      writeFileSync(f.log, "");
      const s = stepOf(CTX(over, undefined, repo), /^WordPress \(baked\), test data and Cypress/);
      return runBody(s.run!.replaceAll("@@OUT_check_php@@", "8.2"), {
        cwd: repo,
        path: `${f.bin}:${process.env["PATH"]}`,
        env: {
          ...Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, v.replace("@@OUT_check_php@@", "8.2")])),
          SDRR_WP_E2E_TOOLKIT: f.tk, SDRR_WP_E2E_DATA: f.data, FAKE_MODE: "ok", FAKE_CONFIG: "ok",
          // What a runner or a careless caller might have in the environment.
          GITHUB_TOKEN: "ghs_FAKE_RUNNER", CYPRESS_GITHUB_TOKEN: "ghs_FAKE_C", ACTIONS_RUNTIME_TOKEN: "FAKE_RT", NPM_TOKEN: "npm_FAKE",
          CYPRESS_licenseKey: "FAKE_LK", CYPRESS_clientSecret: "FAKE_CS", STRIPE_SECRET: "FAKE_S", WP_PASSWORD: "FAKE_P", MAILCHIMP_API_KEY: "FAKE_K", SOME_AUTH: "FAKE_A", GH_PAT: "FAKE_PAT",
          CYPRESS_CACHE_FOLDER: "/opt/cypress-cache",
          // A stale value from an earlier step must not satisfy the checks.
          SDRR_WP_E2E_URL: "http://127.0.0.1:8888", WP_VERSION: "7.1.5",
          ...env,
        },
      });
    };
    // Good: core, test data auto → ninja-forms.
    let r = run({});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const calls = readFileSync(f.log, "utf8").trim().split("\n");
    assert.deepEqual(calls.slice(0, 7), [
      "wp-e2e-setup WordPress/WordPress#6.9.7 8.2 --theme twentytwentythree",
      "wp plugin activate ninja-forms",
      "wp plugin activate nf-e2e-data-generator",
      "wp nf-e2e generate ninja-forms",
      "wp rewrite flush",
      `toolkit setup --non-interactive --skip-wp-env --external-url http://127.0.0.1:8888 --wp-user admin --wp-password password --wp-cli-prefix env -C ${f.core}  --plugins-path ${f.plugins}`,
      "cypress run --browser electron --spec cypress/e2e/**/*.test.js --config video=false,screenshotOnRunFailure=true",
    ]);
    // The checkout is the plugin, the baked data is the generator's config.
    assert.ok(existsSync(join(f.plugins, "ninja-forms")) && readFileSync(join(f.plugins, "ninja-forms", "cypress.config.js"), "utf8").includes("GITHUB_TOKEN: ''"));
    assert.ok(existsSync(join(f.plugins, "nf-e2e-data-generator", "nf-e2e-data-generator.php")));
    assert.ok(existsSync(join(f.plugins, "nf-e2e-data-generator", "src", "Config", "ninja-forms", "ninja-forms-collection.json")));
    // The toolkit's packages are linked in; the repo's own win.
    assert.ok(existsSync(join(repo, "node_modules", "cypress-plugin-tab", "package.json")));
    assert.ok(existsSync(join(repo, "node_modules", "@scope", "b", "package.json")));
    // No token-like variable reached the toolkit or Cypress; the pluginSlug did.
    const tkEnv = JSON.parse(readFileSync(join(d, "toolkit-env.json"), "utf8")) as Record<string, string>;
    const cyEnv = readFileSync(join(d, "cypress-env.txt"), "utf8");
    // Unset before anything starts: the site's server (started by wp-e2e-setup) never had them either.
    assert.doesNotMatch(readFileSync(join(d, "setup-env.txt"), "utf8"), /=(FAKE_|ghs_FAKE|npm_FAKE)/, "a fake credential reached wp-e2e-setup (the site's PHP server)");
    for (const k of ["GITHUB_TOKEN", "CYPRESS_GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN", "NPM_TOKEN", "CYPRESS_licenseKey", "CYPRESS_clientSecret", "STRIPE_SECRET", "WP_PASSWORD", "MAILCHIMP_API_KEY", "SOME_AUTH", "GH_PAT"]) {
      assert.equal(tkEnv[k], undefined, `${k} reached the toolkit`);
      assert.doesNotMatch(cyEnv, new RegExp(`^${k}=`, "m"), `${k} reached Cypress`);
    }
    assert.doesNotMatch(cyEnv, /=(FAKE_|ghs_FAKE|npm_FAKE)/, "no fake credential value reached Cypress");
    assert.match(cyEnv, /^CYPRESS_pluginSlug=ninja-forms$/m);
    // What Cypress needs from the image's environment stays.
    assert.match(cyEnv, /^CYPRESS_CACHE_FOLDER=\/opt\/cypress-cache$/m);
    // Electron (the default) runs without cross-document view transitions (SANDBOX.md: its
    // renderer crashes on WordPress 7's wp-admin navigations); nothing else is passed to it.
    assert.deepEqual(cyEnv.split("\n").filter((l) => l.startsWith("ELECTRON_EXTRA_LAUNCH_ARGS=")), ["ELECTRON_EXTRA_LAUNCH_ARGS=--disable-blink-features=ViewTransitionOnNavigation"]);

    // An add-on with its own collection; test-data none; an add-on without one falls back to ninja-forms.
    r = run({ "plugin-slug": "ninja-forms-stripe" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(readFileSync(f.log, "utf8"), /^wp nf-e2e generate stripe$/m);
    // An add-on gets the image's Ninja Forms core first (wp-e2e-setup installs and activates it before the add-on).
    let calls2 = readFileSync(f.log, "utf8").trim().split("\n");
    assert.deepEqual(calls2.slice(0, 2), ["wp-e2e-setup WordPress/WordPress#6.9.7 8.2 --theme twentytwentythree --plugin ninja-forms", "wp plugin activate ninja-forms-stripe"]);
    assert.ok(existsSync(join(f.plugins, "ninja-forms")) && existsSync(join(f.plugins, "ninja-forms-stripe", "cypress.config.js")), "core and the add-on side by side");
    r = run({ "plugin-slug": "ninja-forms-zapier" });
    assert.match(readFileSync(f.log, "utf8"), /^wp nf-e2e generate ninja-forms$/m);
    // The mailpoet add-on: core, then MailPoet, then the add-on.
    r = run({ "plugin-slug": "ninja-forms-mailpoet", "extra-plugins": "mailpoet" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    calls2 = readFileSync(f.log, "utf8").trim().split("\n");
    assert.deepEqual(calls2.slice(0, 2), ["wp-e2e-setup WordPress/WordPress#6.9.7 8.2 --theme twentytwentythree --plugin ninja-forms --plugin mailpoet", "wp plugin activate ninja-forms-mailpoet"]);
    // Core's own repo with an extra plugin: the checkout is core, so only the extra one is baked in.
    r = run({ "extra-plugins": "mailpoet" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(f.log, "utf8").split("\n")[0], "wp-e2e-setup WordPress/WordPress#6.9.7 8.2 --theme twentytwentythree --plugin mailpoet");
    assert.ok(existsSync(join(f.plugins, "ninja-forms", "cypress.config.js")), "core's checkout is the ninja-forms plugin");
    // exclude-spec: Cypress gets the toolkit's three excludes plus the caller's glob, as JSON; without it the old config.
    const cypressArgs = () => readFileSync(f.log, "utf8").split("\n").find((l) => l.startsWith("cypress "))!.split(" ");
    assert.equal(cypressArgs().at(-1), "video=false,screenshotOnRunFailure=true", "no exclude-spec: the plain config");
    r = run({ "plugin-slug": "ninja-forms-stripe", "exclude-spec": "cypress/**/*verify-licenses*" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const a = cypressArgs();
    assert.deepEqual(a.slice(0, 6), ["cypress", "run", "--browser", "electron", "--spec", "cypress/e2e/**/*.test.js"]);
    assert.deepEqual(JSON.parse(a.at(-1)!), { video: false, screenshotOnRunFailure: true, excludeSpecPattern: [...TOOLKIT_EXCLUDES, "cypress/**/*verify-licenses*"] });
    r = run({ "exclude-spec": "cypress/e2e/{050-verify-licenses,100-x}.test.js" });
    assert.deepEqual(JSON.parse(cypressArgs().at(-1)!).excludeSpecPattern.at(-1), "cypress/e2e/{050-verify-licenses,100-x}.test.js", "a brace glob stays one pattern");
    r = run({ "test-data": "none" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.doesNotMatch(readFileSync(f.log, "utf8"), /nf-e2e-data-generator|nf-e2e generate/);
    // Chrome for Testing gets no Electron switches, and a value from the job's environment
    // never reaches Cypress for either browser (Electron gets exactly the step's own).
    const electronArgs = () => readFileSync(join(d, "cypress-env.txt"), "utf8").split("\n").filter((l) => l.startsWith("ELECTRON_EXTRA_LAUNCH_ARGS="));
    r = run({ browser: "chrome-for-testing" }, { ELECTRON_EXTRA_LAUNCH_ARGS: "--no-sandbox --enable-blink-features=ViewTransitionOnNavigation" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(electronArgs(), [], "chrome-for-testing: no ELECTRON_EXTRA_LAUNCH_ARGS");
    r = run({}, { ELECTRON_EXTRA_LAUNCH_ARGS: "--no-sandbox --enable-blink-features=ViewTransitionOnNavigation" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(electronArgs(), ["ELECTRON_EXTRA_LAUNCH_ARGS=--disable-blink-features=ViewTransitionOnNavigation"], "electron: the job's value replaced");
    // A failing Cypress run fails the step.
    r = run({}, { FAKE_CYPRESS_RC: "3" });
    assert.equal(r.status, 3);

    const failsBeforeCypress = (x: ReturnType<typeof run>, want: RegExp, why: string) => {
      assert.notEqual(x.status, 0, `${why}: step passed\n${x.stdout}${x.stderr}`);
      assert.doesNotMatch(readFileSync(f.log, "utf8"), /^cypress /m, `${why}: Cypress ran`);
      assert.match(x.stdout + x.stderr, want, why);
    };
    failsBeforeCypress(run({}, { FAKE_MODE: "fail" }), /wp-e2e-setup: boom/, "setup failed");
    failsBeforeCypress(run({}, { FAKE_MODE: "silent" }), /::error::no WP_VERSION exported/, "setup died silently");
    failsBeforeCypress(run({}, { FAKE_MODE: "wrongurl" }), /::error::the site is not at http:\/\/127\.0\.0\.1:8888 \(got 'http:\/\/0\.0\.0\.0:8888'\)/, "a site off loopback");
    failsBeforeCypress(run({}, { FAKE_CONFIG: "token" }), /::error::cypress\.config\.js holds a token value/, "a token in the toolkit's config");
    assert.doesNotMatch(run({}, { FAKE_CONFIG: "token" }).stdout, /ghs_leaked/, "the token value is never printed");
    failsBeforeCypress(run({}, { FAKE_CONFIG: "elsewhere" }), /::error::cypress\.config\.js does not point at http:\/\/127\.0\.0\.1:8888/, "config pointing elsewhere");
    failsBeforeCypress(run({ "test-data": "no-such" }), /::error::no test data collection 'no-such' in the image/, "unknown collection");
    failsBeforeCypress(run({}, {}, () => mkdirSync(join(f.plugins, "ninja-forms"))), /::error::the site already has a plugin named ninja-forms/, "slug taken");
    // Never both cores: a setup that baked core in anyway for core's own repo is refused before the checkout is linked.
    failsBeforeCypress(run({}, { FAKE_MODE: "coretoo" }), /::error::the site already has a plugin named ninja-forms/, "baked core and core's checkout");
    failsBeforeCypress(run({}, {}, () => { mkdirSync(join(repo, "node_modules", "cypress"), { recursive: true }); writeFileSync(join(repo, "node_modules", "cypress", "package.json"), JSON.stringify({ version: "15.0.0" })); }), /::error::the repo's own cypress package is not the image's version/, "another cypress");
    failsBeforeCypress(run({}, { SDRR_WP_E2E_TOOLKIT: join(d, "nope") }), /::error::no E2E toolkit with Cypress in the image/, "no toolkit");
    failsBeforeCypress(run({}, { PATH: process.env["PATH"]! }), /::error::wp-e2e-setup missing/, "no wp-e2e-setup");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("rack-e2e-steps.ts: the driver runs the job's steps in order, carries outputs and stops at the first failure", () => {
  const d = scratch();
  try {
    const repo = join(d, "repo");
    mkdirSync(repo);
    // Not the wp-e2e flavor: Check inputs fails, so nothing after it runs and the upload is skipped.
    const sh = join(d, "driver.sh");
    writeFileSync(sh, driver(TEMPLATE.replaceAll("/opt/", `${d}/opt/`), CTX({}, undefined, repo)));
    const r = spawnSync("bash", [sh], { encoding: "utf8", env: { PATH: process.env["PATH"]!, SDRR_STEPS_DIR: join(d, "steps") } });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /== step 2 Check inputs: failed 1/);
    assert.match(r.stdout, /== step 7 WordPress \(baked\), test data and Cypress: not run \(an earlier step failed\)/);
    assert.match(r.stdout, /== step 8 Upload Cypress screenshots and the site's logs: skipped/);
    assert.throws(() => driver(TEMPLATE.replace("if: inputs.composer", "if: github.event_name == 'push'"), CTX()), /step if: not modelled/);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
