/**
 * Tests for wp/workflows/check-rack-workflow.ts (docs/WP-TESTING.md 2.2):
 * the committed template passes, and a mutated copy breaking each rule is
 * refused (one negative case per rule). Also the YAML subset parser, which
 * must refuse what it can't read rather than misread it.
 *
 * Run: node --test wp/workflows/check-rack-workflow.test.ts (part of npm test)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { callerProblems, EVENT_GUARD, expressionProblems, parseYaml, rackWorkflowProblems, SAVE_GUARD } from "./check-rack-workflow.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = readFileSync(join(DIR, "rack-unit.yml"), "utf8");
const CALLER = readFileSync(join(DIR, "example-caller.yml"), "utf8");
const CHECKER = join(DIR, "check-rack-workflow.ts");

/** Replace exactly one occurrence (a mutation that misses would test nothing). */
function mutate(text: string, from: string | RegExp, to: string): string {
  const hits = typeof from === "string" ? text.split(from).length - 1 : [...text.matchAll(new RegExp(from.source, from.flags.includes("g") ? from.flags : from.flags + "g"))].length;
  assert.equal(hits, 1, `mutation target ${String(from)} must occur exactly once (found ${hits})`);
  return text.replace(from, to);
}

function refused(text: string, want: RegExp, why: string): void {
  const problems = rackWorkflowProblems(text);
  assert.ok(problems.some((p) => want.test(p)), `${why}: expected ${want} in ${JSON.stringify(problems, null, 1)}`);
}

const RACK_IF = `    if: ${EVENT_GUARD}\n    runs-on: \${{ fromJSON(needs.pick.outputs.runner) }}`;
const RACK_PERMS = "    permissions:\n      contents: read\n    timeout-minutes: 30";
const PICK_PERMS = "    permissions:\n      id-token: write\n";
const CHECKOUT_WITH = "        with:\n          persist-credentials: false\n";
const COMPOSER_ENV = "          COMPOSER_AUTH: '{\"github-oauth\":{\"github.com\":\"${{ github.token }}\"}}'\n";

test("the committed template passes every rule", () => {
  assert.deepEqual(rackWorkflowProblems(TEMPLATE), []);
});

test("the template has what 2.2 asks for (spot checks on the parsed file)", () => {
  const doc = parseYaml(TEMPLATE) as Record<string, any>;
  assert.deepEqual(Object.keys(doc["on"]), ["workflow_call"]);
  assert.deepEqual(doc["permissions"], {});
  assert.deepEqual(doc["jobs"].pick.permissions, { "id-token": "write" });
  assert.deepEqual(doc["jobs"].unit.permissions, { contents: "read" });
  assert.equal(doc["jobs"].unit.needs, "pick");
  assert.equal(doc["jobs"].unit.strategy.matrix.php, "${{ fromJSON(inputs.php-versions) }}");
  const inputs = Object.keys(doc["on"].workflow_call.inputs);
  for (const k of ["php-versions", "test-command", "working-directory", "composer-flags"]) assert.ok(inputs.includes(k), k);
  const steps: Array<Record<string, any>> = doc["jobs"].unit.steps;
  const rackPhp = steps.find((s) => s["name"] === "PHP from the image (rack)")!;
  assert.match(rackPhp["run"], /grep -qxF "\$PHP_VERSION" \/opt\/php\/versions/);
  assert.match(rackPhp["run"], /\/opt\/php\/\$PHP_VERSION\/bin" >> "\$GITHUB_PATH"/);
  const composer = steps.find((s) => s["env"]?.["COMPOSER_AUTH"])!;
  assert.match(composer["run"], /composer install --prefer-dist/);
  assert.equal(steps.filter((s) => s["env"]?.["COMPOSER_AUTH"]).length, 1);
  assert.equal(steps.find((s) => s["name"] === "Tests (no coverage)")!["env"]["XDEBUG_MODE"], "off");
  assert.doesNotMatch(TEMPLATE.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n"), /codecov/i);
  // The pick-runner pin is main's 84b6c8c (the commit with actions/pick-runner).
  assert.match(TEMPLATE, /actions\/pick-runner@84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c /);
});

test("negative cases: each 2.2 rule refuses a mutated copy", () => {
  const cases: Array<[string, string, RegExp]> = [
    // permissions
    ["top-level permissions missing", mutate(TEMPLATE, "\npermissions: {}\n\n", "\n"), /no top-level permissions/],
    ["top-level permissions not empty", mutate(TEMPLATE, "\npermissions: {}\n", "\npermissions:\n  contents: read\n"), /top-level permissions must be exactly \{\}/],
    ["rack job: extra permission", mutate(TEMPLATE, RACK_PERMS, RACK_PERMS.replace("contents: read", "contents: read\n      pull-requests: write")), /job unit: permissions must be exactly contents: read/],
    ["rack job: permissions missing", mutate(TEMPLATE, "    permissions:\n      contents: read\n", ""), /job unit: permissions must be exactly contents: read/],
    ["rack job: id-token", mutate(TEMPLATE, "      contents: read\n    timeout", "      contents: read\n      id-token: write\n    timeout"), /job unit: id-token on a rack job/],
    ["pick job: extra permission", mutate(TEMPLATE, PICK_PERMS, PICK_PERMS + "      contents: write\n"), /pick\): permissions must be exactly id-token: write/],
    // secrets
    ["secrets.* in a rack step", mutate(TEMPLATE, "          XDEBUG_MODE: \"off\"\n", "          XDEBUG_MODE: \"off\"\n          LICENSE: ${{ secrets.LICENSE_KEY }}\n"), /references the secrets context/],
    ["toJSON(secrets) anywhere but pick", mutate(TEMPLATE, "          XDEBUG_MODE: \"off\"\n", "          XDEBUG_MODE: \"off\"\n          ALL: ${{ toJSON(secrets) }}\n"), /unit\.steps\[\d+\]\.env\.ALL: references the secrets context/],
    ["secrets in a job if: without ${{ }}", mutate(TEMPLATE, "        if: needs.pick.outputs.source == 'rack'", "        if: needs.pick.outputs.source == 'rack' && secrets.X != ''"), /references the secrets context/],
    ["pick's secrets-json changed", mutate(TEMPLATE, "secrets-json: ${{ toJSON(secrets) }}", "secrets-json: '{}'"), /secrets-json must be exactly/],
    ["secrets: inherit on a nested call", mutate(TEMPLATE, "  unit:\n", "  nested:\n    uses: Saturday-Drive/x/.github/workflows/y.yml@" + "a".repeat(40) + "\n    secrets: inherit\n  unit:\n"), /job nested: secrets: inherit/],
    ["workflow_call declares secrets", mutate(TEMPLATE, "  workflow_call:\n", "  workflow_call:\n    secrets:\n      LICENSE:\n        required: false\n"), /workflow_call declares secrets/],
    ["a credential-looking input", mutate(TEMPLATE, "    inputs:\n", "    inputs:\n      github-pat:\n        type: string\n"), /input github-pat looks like a credential/],
    ["vars.* reference", mutate(TEMPLATE, "test-command: ${{ inputs.test-command }}".replace("test-command: ", "TEST_COMMAND: "), "TEST_COMMAND: ${{ vars.TEST_COMMAND }}"), /references vars\.\*/],
    ["github.token outside COMPOSER_AUTH", mutate(TEMPLATE, "          XDEBUG_MODE: \"off\"\n", "          XDEBUG_MODE: \"off\"\n          GH_TOKEN: ${{ github.token }}\n"), /uses the GitHub token outside/],
    // pinning
    ["unpinned uses (tag)", mutate(TEMPLATE, "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7"), /not pinned to a full 40-char commit SHA/],
    ["unpinned uses (branch, our own action)", mutate(TEMPLATE, "pick-runner@84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c", "pick-runner@main"), /not pinned to a full 40-char commit SHA/],
    ["short SHA", mutate(TEMPLATE, "setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962", "setup-php@eb7c497"), /not pinned to a full 40-char commit SHA/],
    ["local action", mutate(TEMPLATE, "shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962", "./.github/actions/php"), /local action/],
    // event guard
    ["no event guard", mutate(TEMPLATE, RACK_IF, "    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}"), /job unit: no job-level if:/],
    ["weaker guard: any pull_request (forks)", mutate(TEMPLATE, RACK_IF, "    if: github.event_name == 'push' || github.event_name == 'pull_request'\n    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}"), /if: must be exactly the event guard/],
    ["weaker guard: an extra || event", mutate(TEMPLATE, RACK_IF, RACK_IF.replace("    if: ", "    if: github.event_name == 'workflow_dispatch' || ")), /if: must be exactly the event guard/],
    ["if: always() on the rack job", mutate(TEMPLATE, RACK_IF, RACK_IF.replace("    if: ", "    if: always() && (") .replace("\n    runs-on", ")\n    runs-on")), /status function/],
    ["if: !cancelled() on the rack job", mutate(TEMPLATE, RACK_IF, RACK_IF.replace("    if: ", "    if: ${{ !cancelled() && (").replace("\n    runs-on", ") }}\n    runs-on")), /status function/],
    ["needs: dropped", mutate(TEMPLATE, "    needs: pick\n", ""), /must need the pick job/],
    ["runs-on not from pick", mutate(TEMPLATE, "    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}", "    runs-on: [self-hosted, sd-rack, linux, x64, img-php]"), /runs-on must be/],
    ["pick on a self-hosted runner", mutate(TEMPLATE, "    runs-on: ubuntu-latest\n", "    runs-on: [self-hosted, sd-rack]\n"), /must run on a GitHub-hosted runner/],
    ["services on the rack job", mutate(TEMPLATE, "    strategy:\n", "    services:\n      db:\n        image: mysql\n    strategy:\n"), /container:\/services:/],
    // checkout
    ["persist-credentials missing", mutate(TEMPLATE, CHECKOUT_WITH, ""), /persist-credentials: false/],
    ["persist-credentials true", mutate(TEMPLATE, "persist-credentials: false", "persist-credentials: true"), /persist-credentials: false/],
    ["checkout with a token", mutate(TEMPLATE, CHECKOUT_WITH, CHECKOUT_WITH + "          token: ${{ github.token }}\n"), /checkout with its own token/],
    // COMPOSER_AUTH
    ["COMPOSER_AUTH job-wide", mutate(TEMPLATE, "    strategy:\n", "    env:\n      COMPOSER_AUTH: x\n    strategy:\n"), /COMPOSER_AUTH at job level/],
    ["COMPOSER_AUTH workflow-wide", mutate(TEMPLATE, "\npermissions: {}\n", "\npermissions: {}\nenv:\n  COMPOSER_AUTH: x\n"), /COMPOSER_AUTH at workflow level/],
    ["COMPOSER_AUTH on the test step", mutate(TEMPLATE, "          XDEBUG_MODE: \"off\"\n", "          XDEBUG_MODE: \"off\"\n" + COMPOSER_ENV), /COMPOSER_AUTH only on the composer install --prefer-dist step/],
    ["composer install without --prefer-dist", mutate(TEMPLATE, "composer install --prefer-dist --no-interaction", "composer install --no-interaction"), /COMPOSER_AUTH only on the composer install --prefer-dist step/],
    ["more than composer install under the token", mutate(TEMPLATE, "          composer install --prefer-dist", "          vendor/bin/phpunit\n          composer install --prefer-dist"), /must run composer install only/],
    ["composer config -g github-oauth", mutate(TEMPLATE, "          composer --version\n", "          composer --version\n          composer config -g github-oauth.github.com \"$T\"\n"), /composer config -g/],
    // triggers
    ["pull_request_target trigger", mutate(TEMPLATE, "on:\n  workflow_call:\n", "on:\n  pull_request_target:\n  workflow_call:\n"), /trigger pull_request_target is forbidden/],
    ["workflow_run trigger", mutate(TEMPLATE, "on:\n  workflow_call:\n", "on:\n  workflow_run:\n    workflows: [ci]\n  workflow_call:\n"), /trigger workflow_run is forbidden/],
    ["not a reusable workflow", mutate(TEMPLATE, "  workflow_call:\n", "  push:\n"), /no on: workflow_call/],
    // injection
    ["expression inside a run body", mutate(TEMPLATE, "run: bash -c \"$TEST_COMMAND\"", "run: ${{ inputs.test-command }}"), /expression inside a run: body/],
    // limits
    ["rack job timeout from an input", mutate(TEMPLATE, "    timeout-minutes: 30 #", "    timeout-minutes: ${{ inputs.minutes }} #"), /timeout-minutes must be a literal 1-60/],
    ["rack job timeout too long", mutate(TEMPLATE, "    timeout-minutes: 30 #", "    timeout-minutes: 4320 #"), /timeout-minutes must be a literal 1-60/],
    ["job-level defaults on the rack job", mutate(TEMPLATE, "    strategy:\n", "    defaults:\n      run:\n        shell: sh\n    strategy:\n"), /job-level defaults/],
    ["an extra step in the pick job", mutate(TEMPLATE, "          secrets-json: ${{ toJSON(secrets) }}\n", "          secrets-json: ${{ toJSON(secrets) }}\n      - run: echo hi\n"), /exactly one step/],
    ["pick-runner at another 40-char SHA", mutate(TEMPLATE, "pick-runner@84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c", "pick-runner@" + "0".repeat(40)), /pick-runner must be pinned to 84b6c8c/],
  ];
  for (const [why, text, want] of cases) refused(text, want, why);
});

// Bypasses the security review proved against the first version of the
// checker (each passed as "ok" then). Every one must now be refused.
test("negative cases: review bypasses (escapes, case, whole contexts) are refused", () => {
  const env = (line: string) => mutate(TEMPLATE, "          XDEBUG_MODE: \"off\"\n", `          XDEBUG_MODE: "off"\n${line}\n`);
  const cases: Array<[string, string, RegExp]> = [
    // A \x / \u escape would hide a word from a reader that doesn't decode it.
    ["\\x73ecrets in a double-quoted value", env('          LIC: "${{ \\x73ecrets.LICENSE }}"'), /not parsed \(refused\).*escape/],
    ["\\u0073ecrets", env('          LIC: "${{ \\u0073ecrets.LICENSE }}"'), /not parsed \(refused\).*escape/],
    ["escaped key hides services", mutate(TEMPLATE, "    strategy:\n", '    "servic\\x65s":\n      db:\n        image: mysql\n    strategy:\n'), /not parsed \(refused\)/],
    ["escaped env key at top level", mutate(TEMPLATE, "\npermissions: {}\n", '\npermissions: {}\n"\\x65nv": { COMPOSER_AUTH: x }\n'), /not parsed \(refused\)/],
    ["escaped run body", mutate(TEMPLATE, "run: bash -c \"$TEST_COMMAND\"", 'run: "\\x24{{ inputs.test-command }}"'), /not parsed \(refused\)/],
    // Context names are case-insensitive in GitHub expressions.
    ["Secrets (capitalised)", env("          LIC: ${{ Secrets.LICENSE }}"), /references the secrets context/],
    ["VARS (upper case)", env("          X: ${{ VARS.X }}"), /references vars/],
    ["GitHub.Token (mixed case)", env("          T: ${{ GitHub.Token }}"), /GitHub token outside/],
    // The whole github context includes the token.
    ["toJSON(github)", env("          G: ${{ toJSON(github) }}"), /uses github other than/],
    ["github['token']", env("          T: ${{ github['token'] }}"), /uses github other than/],
    ["github[format(...)]", env("          T: ${{ github[format('{0}', 'token')] }}"), /uses github other than/],
    ["an unlisted context (job.services)", env("          X: ${{ toJSON(jobs) }}"), /references the jobs context/],
    ["secrets in an if: without ${{ }}, capitalised", mutate(TEMPLATE, "        if: needs.pick.outputs.source == 'rack'", "        if: needs.pick.outputs.source == 'rack' && SECRETS.X != ''"), /references the secrets context/],
  ];
  for (const [why, text, want] of cases) refused(text, want, why);
});

// The Composer cache (WP-TESTING 2.4.3, CACHING C1): restore on every event,
// save only on a push to the default branch, only the Composer download cache.
const SAVE_IF = "        if: github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && steps.composer-cache.outputs.cache-hit != 'true' && steps.composer-cache.outputs.cache-primary-key != ''\n";
const RESTORE_KEY = "          key: composer-${{ runner.os }}-php${{ matrix.php }}-${{ hashFiles(format('{0}/composer.lock', inputs.working-directory)) }}\n";

test("the template's Composer cache: split restore/save, one fixed path, per PHP version, saved only on default-branch pushes", () => {
  const doc = parseYaml(TEMPLATE) as Record<string, any>;
  const steps: Array<Record<string, any>> = doc["jobs"].unit.steps;
  const at = (re: RegExp) => steps.findIndex((s) => re.test(s["uses"] ?? ""));
  const restore = at(/^actions\/cache\/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9$/);
  const save = at(/^actions\/cache\/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9$/);
  const install = steps.findIndex((s) => /composer install/.test(s["run"] ?? ""));
  assert.ok(restore >= 0 && restore < install && install < save, "restore, then composer install, then save");
  assert.equal(steps.filter((s) => /^actions\/cache/.test(s["uses"] ?? "")).length, 2);
  const dir = steps[install]!["env"]["COMPOSER_CACHE_DIR"];
  assert.equal(dir, "/tmp/sdrr-composer-cache");
  assert.equal(steps[restore]!["with"]["path"], dir);
  assert.equal(steps[save]!["with"]["path"], dir);
  assert.equal(steps[restore]!["with"]["restore-keys"], undefined);
  assert.equal(steps[save]!["with"]["key"], "${{ steps.composer-cache.outputs.cache-primary-key }}");
  assert.equal(steps[restore]!["id"], "composer-cache");
  assert.ok(String(steps[save]!["if"]).startsWith(SAVE_GUARD + " && "));
  // Neither cache path is vendor/, COMPOSER_HOME (/tmp/home/.composer in the image) or a home.
  for (const s of [steps[restore]!, steps[save]!]) assert.doesNotMatch(s["with"]["path"], /vendor|COMPOSER_HOME|\.composer|\/home/);
});

test("negative cases: cache steps that could poison or leak are refused", () => {
  const cases: Array<[string, string, RegExp]> = [
    // A pull_request job must never save.
    ["save on pull_request", mutate(TEMPLATE, SAVE_IF, "        if: github.event_name == 'pull_request'\n"), /a cache save must run only on a push to the default branch, never on pull_request/],
    ["save with no if:", mutate(TEMPLATE, SAVE_IF, ""), /a cache save must run only on a push to the default branch/],
    ["save on any push (no default-branch check)", mutate(TEMPLATE, SAVE_IF, "        if: github.event_name == 'push'\n"), /a cache save must run only on a push/],
    ["save guard widened with ||", mutate(TEMPLATE, SAVE_IF, SAVE_IF.replace(" && steps.composer-cache.outputs.cache-hit", " || github.event_name == 'pull_request' && steps.composer-cache.outputs.cache-hit")), /a cache save must run only on a push/],
    ["save guard, then a later || (&& binds tighter)", mutate(TEMPLATE, SAVE_IF, SAVE_IF.replace(" != ''\n", " != '' || github.event_name == 'pull_request'\n")), /a cache save must run only on a push/],
    ["save guard escaped by a parenthesis", mutate(TEMPLATE, SAVE_IF, SAVE_IF.replace(" && steps.composer-cache.outputs.cache-hit != 'true'", " && true) == (false")), /a cache save must run only on a push/],
    ["save guard after always() ||", mutate(TEMPLATE, SAVE_IF, SAVE_IF.replace("        if: ", "        if: always() || ")), /a cache save must run only on a push/],
    ["the combined actions/cache (saves on every event)", mutate(TEMPLATE, "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9", "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9"), /actions\/cache saves in its post step on every event/],
    // Never another PHP version's or lockfile's entry.
    ["restore-keys", mutate(TEMPLATE, RESTORE_KEY, RESTORE_KEY + "          restore-keys: composer-${{ runner.os }}-\n"), /restore-keys would restore an entry from another PHP version/],
    ["key without the PHP version", mutate(TEMPLATE, RESTORE_KEY, RESTORE_KEY.replace("-php${{ matrix.php }}", "")), /cache key must include runner\.os, matrix\.php and a hashFiles/],
    ["key without the lockfile hash", mutate(TEMPLATE, RESTORE_KEY, "          key: composer-${{ runner.os }}-php${{ matrix.php }}\n"), /cache key must include/],
    ["save key from nowhere", mutate(TEMPLATE, "          key: ${{ steps.composer-cache.outputs.cache-primary-key }}\n", "          key: composer-all\n"), /cache key must be a restore step's cache-primary-key/],
    ["save key from an unknown step", mutate(TEMPLATE, "          key: ${{ steps.composer-cache.outputs.cache-primary-key }}\n", "          key: ${{ steps.other.outputs.cache-primary-key }}\n"), /cache key must be a restore step's cache-primary-key/],
    ["cross-OS archive", mutate(TEMPLATE, RESTORE_KEY, RESTORE_KEY + "          enableCrossOsArchive: true\n"), /enableCrossOsArchive/],
    // Only the Composer download cache: never vendor/, COMPOSER_HOME or a home.
    ["vendor/ cached", mutate(TEMPLATE, RESTORE_KEY, RESTORE_KEY).replace(/path: \/tmp\/sdrr-composer-cache\n(\s+key: composer-)/, "path: vendor\n$1"), /may hold installed code or credentials/],
    ["COMPOSER_HOME cached", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "/tmp/home/.composer"), /may hold installed code or credentials/],
    // A parent of HOME (/tmp/home) and COMPOSER_HOME would upload auth.json, gh's config, the wp database.
    ["all of /tmp cached", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "/tmp"), /COMPOSER_CACHE_DIR \/tmp must be exactly \/tmp\/sdrr-composer-cache/],
    ["/tmp/ cached", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "/tmp/"), /must be exactly \/tmp\/sdrr-composer-cache/],
    ["/ cached", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "/"), /must be exactly \/tmp\/sdrr-composer-cache/],
    ["the job's workspace cached", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "/home/runner/_work"), /must be exactly|may hold installed code or credentials/],
    // The cache rules can't be dodged by writing the action another way or using another cache action.
    ["Actions/Cache/save, no guard", mutate(TEMPLATE, "actions/cache/save@", "Actions/Cache/save@").replace(SAVE_IF, ""), /a cache save must run only on a push to the default branch/],
    ["Actions/Cache/save is not written exactly", mutate(TEMPLATE, "actions/cache/save@", "Actions/Cache/save@"), /uses Actions\/Cache\/save: a rack job may use only/],
    ["actions/cache/save/ (trailing slash), no guard", mutate(TEMPLATE, "actions/cache/save@", "actions/cache/save/@").replace(SAVE_IF, ""), /a cache save must run only on a push to the default branch/],
    ["actions//cache/./save, no guard", mutate(TEMPLATE, "actions/cache/save@", "actions//cache/./save@").replace(SAVE_IF, ""), /a cache save must run only on a push/],
    ["Actions/cache (combined, other case)", mutate(TEMPLATE, "actions/cache/restore@", "Actions/cache@"), /actions\/cache is not actions\/cache\/restore or actions\/cache\/save/],
    ["a third-party cache action", mutate(TEMPLATE, "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9", "someorg/cache-save@" + "a".repeat(40)).replace(SAVE_IF, ""), /uses someorg\/cache-save: a rack job may use only/],
    ["any other action on the rack job", mutate(TEMPLATE, "shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962", "someone/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962"), /a rack job may use only/],
    ["a docker action on the rack job", mutate(TEMPLATE, "shivammathur/setup-php@eb7c497e18156a6bbabfef1d3a82760b9eda3962", "docker://alpine@sha256:" + "a".repeat(64)), /a rack job may use only/],
    ["a path other than COMPOSER_CACHE_DIR", TEMPLATE.replace(/path: \/tmp\/sdrr-composer-cache\n(\s+key: \$\{\{ steps)/, "path: /tmp/other\n$1"), /is not the composer install step's COMPOSER_CACHE_DIR/],
    ["two paths", TEMPLATE.replace(/path: \/tmp\/sdrr-composer-cache\n(\s+key: composer-)/, "path: |\n            /tmp/sdrr-composer-cache\n            vendor\n$1"), /cache path must be one literal path/],
    ["no COMPOSER_CACHE_DIR on composer install", mutate(TEMPLATE, "          COMPOSER_CACHE_DIR: /tmp/sdrr-composer-cache\n", ""), /needs the composer install step to set COMPOSER_CACHE_DIR/],
    ["COMPOSER_CACHE_DIR from an expression", TEMPLATE.replaceAll("/tmp/sdrr-composer-cache", "${{ runner.temp }}/c"), /must be exactly \/tmp\/sdrr-composer-cache/],
  ];
  for (const [why, text, want] of cases) {
    assert.notEqual(text, TEMPLATE, `${why}: mutation applied`);
    refused(text, want, why);
  }
});

test("expressionProblems: the allowlist", () => {
  assert.deepEqual(expressionProblems(" fromJSON(needs.pick.outputs.runner) "), []);
  assert.deepEqual(expressionProblems(EVENT_GUARD), []);
  assert.deepEqual(expressionProblems("matrix.php"), []);
  assert.deepEqual(expressionProblems("'secrets vars github' == inputs.x"), [], "string literals name no context");
  assert.deepEqual(expressionProblems("toJSON(secrets)", { secretsOk: true }), []);
  assert.deepEqual(expressionProblems("github.token", { tokenOk: true }), []);
  assert.notDeepEqual(expressionProblems("github.token"), []);
  assert.notDeepEqual(expressionProblems("github.event.pull_request.title"), [], "only the listed github properties");
  assert.notDeepEqual(expressionProblems("github.repository_owner"), [], "a longer property name is not .repository");
  assert.notDeepEqual(expressionProblems("github.event_name.x"), []);
});

test("unparseable or unusual YAML is refused, not misread", () => {
  const cases: Array<[string, string]> = [
    ["tab indentation", TEMPLATE.replace("  workflow_call:", "\tworkflow_call:")],
    ["duplicate key", TEMPLATE.replace("\npermissions: {}\n", "\npermissions: {}\npermissions: {}\n")],
    ["anchor", TEMPLATE.replace("    runs-on: ubuntu-latest\n", "    runs-on: &h ubuntu-latest\n")],
    ["alias", TEMPLATE.replace("    runs-on: ubuntu-latest\n", "    runs-on: *h\n")],
    ["merge key", TEMPLATE.replace("    timeout-minutes: 5\n", "    <<: {}\n    timeout-minutes: 5\n")],
    ["document marker", "---\n" + TEMPLATE],
    ["bad indentation", TEMPLATE.replace("    timeout-minutes: 5\n", "     timeout-minutes: 5\n")],
  ];
  for (const [why, text] of cases) {
    assert.notEqual(text, TEMPLATE, `${why}: mutation applied`);
    const problems = rackWorkflowProblems(text);
    assert.ok(problems.some((p) => /not parsed \(refused\)/.test(p)), `${why}: ${JSON.stringify(problems)}`);
  }
});

test("parseYaml: the subset it reads", () => {
  assert.deepEqual(parseYaml("a: 1\nb:\n  - x\n  - 'y z'\n  - \"q\\\"\"\nc: [p, \"r, s\"]\nd: {}\ne: { k: v }\nf:\n"), {
    a: "1", b: ["x", "y z", 'q"'], c: ["p", "r, s"], d: {}, e: { k: "v" }, f: null,
  });
  assert.deepEqual(parseYaml("s:\n- a: 1\n  b: 2\n- c\nt: x # comment\nu: 'it''s # not'\n"), {
    s: [{ a: "1", b: "2" }, "c"], t: "x", u: "it's # not",
  });
  assert.deepEqual(parseYaml("r: |\n  one\n    two\n\n  three\nk: >-\n  a ==\n  b\n"), { r: "one\n  two\n\nthree\n", k: "a == b" });
  assert.deepEqual(parseYaml("r: |-\n  x\n"), { r: "x" });
});

test("caller check: the example passes, and its rules refuse mutations", () => {
  assert.deepEqual(callerProblems(CALLER), []);
  const cases: Array<[string, string, RegExp]> = [
    ["secrets: inherit", mutate(CALLER, "      # secrets: never here\n", "    secrets: inherit\n"), /passes secrets to the rack workflow/],
    ["named secret", mutate(CALLER, "      # secrets: never here\n", "    secrets:\n      LICENSE: ${{ secrets.LICENSE }}\n"), /passes secrets to the rack workflow/],
    ["another ref", mutate(CALLER, "rack-unit.yml@main", "rack-unit.yml@develop"), /use exactly/],
    ["from another repo", mutate(CALLER, "uses: Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml", "uses: someone/nf-workflows/.github/workflows/rack-unit.yml"), /use exactly/],
    ["extra permission", mutate(CALLER, "      id-token: write\n    with:\n      php-versions", "      id-token: write\n      pull-requests: write\n    with:\n      php-versions"), /permissions must be only/],
    ["no hosted job", CALLER.slice(0, CALLER.indexOf("  hosted-php:")), /no hosted-only job/],
    ["hosted job moved to the rack", mutate(CALLER, "runs-on: ubuntu-latest-m", "runs-on: [self-hosted, sd-rack, linux, x64, img-php]"), /no hosted-only job/],
    ["pull_request_target", mutate(CALLER, "  pull_request:\n", "  pull_request_target:\n"), /pull_request_target is forbidden/],
    // with: values reach the rack job's env: no token, variable or secret.
    ["token in with:", mutate(CALLER, "      test-command: vendor/bin/phpunit\n", "      test-command: \"T=${{ github.token }} vendor/bin/phpunit\"\n"), /references the github context/],
    ["vars in with:", mutate(CALLER, "      test-command: vendor/bin/phpunit\n", "      test-command: ${{ vars.CMD }}\n"), /references vars/],
    ["secrets in with:", mutate(CALLER, "      test-command: vendor/bin/phpunit\n", "      test-command: ${{ secrets.CMD }}\n"), /references the secrets context/],
    ["escaped secrets key", mutate(CALLER, "      # secrets: never here\n", "    \"s\\x65crets\": inherit\n"), /not parsed \(refused\)/],
  ];
  for (const [why, text, want] of cases) {
    const problems = callerProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `${why}: ${JSON.stringify(problems)}`);
  }
});

test("CLI: exit 0 on the template, exit 1 with FAIL lines on a broken copy", () => {
  const ok = spawnSync(process.execPath, [CHECKER, join(DIR, "rack-unit.yml")], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^ok {3}.*rack-unit\.yml$/m);
  const okCaller = spawnSync(process.execPath, [CHECKER, "--caller", join(DIR, "example-caller.yml")], { encoding: "utf8" });
  assert.equal(okCaller.status, 0, okCaller.stdout + okCaller.stderr);
  const tmp = mkdtempSync(join(tmpdir(), "rack-wf-"));
  try {
    const bad = join(tmp, "rack-unit.yml");
    writeFileSync(bad, mutate(TEMPLATE, "persist-credentials: false", "persist-credentials: true"));
    const r = spawnSync(process.execPath, [CHECKER, bad], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /FAIL .*persist-credentials: false/);
    const none = spawnSync(process.execPath, [CHECKER], { encoding: "utf8" });
    assert.equal(none.status, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
