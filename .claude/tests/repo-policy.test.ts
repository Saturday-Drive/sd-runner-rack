/**
 * Repo policy for GitHub Actions workflows (SECURITY.md, THREAT-MODEL rule 3).
 *
 * The write guard (sdrr-guard.ts) catches violations while Claude edits a
 * workflow; this test catches them in CI, whoever wrote the change. Every
 * file in .github/workflows/ must:
 *   - pin every `uses:` to a full 40-char commit SHA (or a local ./ action,
 *     or a docker:// image by @sha256 digest);
 *   - declare top-level `permissions:` with no `write` grants at that level;
 *   - never use `pull_request_target` or `workflow_run` (PR code + secrets);
 *   - never run on self-hosted runners (this repo's CI must stay off the rack);
 *   - check out without keeping credentials (`persist-credentials: false`);
 *   - give a job any `write` permission only if its `if:` requires
 *     `github.ref == 'refs/heads/main'` as a top-level && term, so a pull
 *     request or a manual run of another branch never runs with a write token.
 *     Every write counts, id-token included: an OIDC token is a signing and
 *     cloud identity (cosign keyless here), as sensitive as packages: write.
 *
 * Plain-text checks, no YAML library (no dependencies): workflows here are
 * small and written in the usual block style.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WF_DIR = join(REPO, ".github", "workflows");

/** Every policy violation in one workflow's text ([] = compliant). */
export function workflowProblems(text: string): string[] {
  const problems: string[] = [];
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith("./")) continue;
    if (ref.startsWith("docker://")) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`docker action not pinned by digest: ${ref}`);
      continue;
    }
    if (!/@[0-9a-f]{40}$/.test(ref)) problems.push(`action not pinned to a full commit SHA: ${ref}`);
  }
  // Top-level permissions: a line starting at column 0.
  const top = /^permissions:\s*(.*)$/m.exec(text);
  if (!top) problems.push("no top-level permissions: block");
  else {
    // The block's indented lines, until the next top-level key.
    const block = text.slice(top.index).split("\n").slice(1).filter((l, i, a) =>
      a.slice(0, i + 1).every((x) => /^\s+\S|^\s*$/.test(x)));
    const inline = top[1].trim();
    if (/write/.test(inline) || block.some((l) => /:\s*write\b/.test(l))) {
      problems.push("top-level permissions grant write (grant it per job, only where needed)");
    }
  }
  if (/^\s*(?:pull_request_target|workflow_run)\s*:|\b(?:pull_request_target|workflow_run)\b\s*(?:\]|,|$)/m.test(text)) {
    problems.push("pull_request_target / workflow_run trigger");
  }
  if (/runs-on:[^\n]*\bself-hosted\b/.test(text)) problems.push("runs on self-hosted runners");
  // Each checkout step must say persist-credentials: false within its `with:`.
  for (const m of text.matchAll(/uses:\s*actions\/checkout@\S+[^\n]*\n((?:\s+(?!-\s)[^\n]*\n?)*)/g)) {
    if (!/persist-credentials:\s*false\b/.test(m[1])) problems.push("actions/checkout without persist-credentials: false");
  }
  problems.push(...writeJobProblems(text));
  return problems;
}

/** The guard a writing job's `if:` must contain as a top-level && term. */
const MAIN_GUARD = "github.ref == 'refs/heads/main'";

/** Split an expression on && at parenthesis depth 0 (strings kept whole). */
function andTerms(expr: string): string[] {
  const terms: string[] = [];
  let depth = 0, quote = false, cur = "";
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i]!;
    if (c === "'") quote = !quote;
    if (!quote && c === "(") depth++;
    if (!quote && c === ")") depth--;
    if (!quote && depth === 0 && expr.startsWith("&&", i)) { terms.push(cur.trim()); cur = ""; i++; continue; }
    cur += c;
  }
  terms.push(cur.trim());
  return terms;
}

/** Jobs that grant a write permission without requiring main in their `if:`. */
export function writeJobProblems(text: string): string[] {
  const problems: string[] = [];
  const jobsAt = /^jobs:\s*$/m.exec(text);
  if (!jobsAt) return problems;
  // Job blocks: a 2-space key under jobs:, up to the next one (or a top-level key).
  const lines = text.slice(jobsAt.index).split("\n").slice(1);
  const jobs: Array<{ name: string; body: string[] }> = [];
  for (const l of lines) {
    if (/^\S/.test(l)) break;
    const head = /^ {2}([\w-]+):\s*$/.exec(l);
    if (head) jobs.push({ name: head[1]!, body: [] });
    else jobs.at(-1)?.body.push(l);
  }
  for (const { name, body } of jobs) {
    // Job-level keys sit at 4 spaces; their block values are indented deeper.
    const value = (key: string): string | null => {
      const i = body.findIndex((l) => new RegExp(`^ {4}${key}:`).test(l));
      if (i < 0) return null;
      const rest = [body[i]!.replace(new RegExp(`^ {4}${key}:\\s*`), "")];
      for (const l of body.slice(i + 1)) { if (/^ {5,}\S/.test(l) || /^\s*$/.test(l)) rest.push(l.trim()); else break; }
      return rest.join(" ").trim();
    };
    const perms = value("permissions");
    if (perms === null || !/\bwrite\b/.test(perms)) continue;
    const cond = (value("if") ?? "").replace(/^>-?\s*|^\|-?\s*/, "").replace(/^\$\{\{\s*|\s*\}\}$/g, "");
    if (!andTerms(cond).includes(MAIN_GUARD)) {
      problems.push(`job ${name} grants write permissions but its if: doesn't require ${MAIN_GUARD} (as a top-level && term)`);
    }
  }
  return problems;
}

test("every workflow in .github/workflows follows the repo policy", () => {
  assert.ok(existsSync(WF_DIR), ".github/workflows is missing");
  const files = readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 0, "no workflows found");
  for (const f of files) {
    assert.deepEqual(workflowProblems(readFileSync(join(WF_DIR, f), "utf8")), [], f);
  }
});

const GOOD = `name: x
on: [pull_request]
permissions:
  contents: read
jobs:
  t:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@${"a".repeat(40)} # v7
        with:
          persist-credentials: false
      - uses: ./actions/local
      - run: echo ok
`;

test("policy: a compliant workflow passes", () => {
  assert.deepEqual(workflowProblems(GOOD), []);
});

test("policy: each violation is caught (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    [GOOD.replace(/@a{40}/, "@v7"), /not pinned to a full commit SHA/],
    [GOOD.replace("- uses: ./actions/local", "- uses: docker://alpine:3"), /not pinned by digest/],
    [GOOD.replace("permissions:\n  contents: read\n", ""), /no top-level permissions/],
    [GOOD.replace("contents: read", "contents: write"), /grant write/],
    [GOOD.replace("permissions:\n  contents: read", "permissions: write-all"), /grant write/],
    [GOOD.replace("on: [pull_request]", "on: [pull_request_target]"), /pull_request_target/],
    [GOOD.replace("on: [pull_request]", "on:\n  workflow_run:\n    workflows: [ci]"), /workflow_run/],
    [GOOD.replace("ubuntu-24.04", "[self-hosted, sd-rack, linux, x64]"), /self-hosted/],
    [GOOD.replace("        with:\n          persist-credentials: false\n", ""), /persist-credentials/],
  ];
  for (const [text, want] of cases) {
    const problems = workflowProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `expected ${want} in ${JSON.stringify(problems)}`);
  }
});

test("policy: per-job write permissions are allowed when the job requires main", () => {
  const perJob = GOOD.replace("    runs-on: ubuntu-24.04", "    if: github.ref == 'refs/heads/main'\n    permissions:\n      pull-requests: write\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(perJob), []);
  // Folded multi-line if:, the guard as one && term among others.
  const folded = GOOD.replace("    runs-on: ubuntu-24.04", "    if: >-\n      github.ref == 'refs/heads/main' &&\n      (github.event_name == 'push' || github.event_name == 'workflow_dispatch')\n    permissions:\n      contents: write\n      id-token: write\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(folded), []);
  // ${{ }} around the expression is fine too.
  const wrapped = GOOD.replace("    runs-on: ubuntu-24.04", "    if: ${{ github.ref == 'refs/heads/main' && github.event_name == 'schedule' }}\n    permissions: write-all\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(wrapped), []);
  // A read-only job needs no guard.
  const readOnly = GOOD.replace("    runs-on: ubuntu-24.04", "    permissions:\n      contents: read\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(readOnly), []);
});

test("policy: a write job without the main guard is caught (negative cases)", () => {
  const job = (ifLine: string, perms = "    permissions:\n      contents: write\n") =>
    GOOD.replace("    runs-on: ubuntu-24.04", `${ifLine}${perms}    runs-on: ubuntu-24.04`);
  const cases: Array<[string, string]> = [
    ["no if at all", job("")],
    ["schedule or dispatch, any branch (the watch-runner bug)", job("    if: github.event.schedule == '41 5 * * *' || github.event_name == 'workflow_dispatch'\n")],
    ["guard only inside an ||", job("    if: github.ref == 'refs/heads/main' || github.event_name == 'workflow_dispatch'\n")],
    ["guard inside parentheses with ||", job("    if: (github.ref == 'refs/heads/main' || true) && github.event_name == 'push'\n")],
    ["a different branch", job("    if: github.ref == 'refs/heads/dev'\n")],
    ["the guard negated", job("    if: ${{ !(github.ref == 'refs/heads/main') }}\n")],
    ["id-token: write alone counts", job("", "    permissions:\n      id-token: write\n")],
    ["inline write-all", job("", "    permissions: write-all\n")],
    ["guard on a step, not the job", GOOD.replace("    runs-on: ubuntu-24.04", "    permissions:\n      issues: write\n    runs-on: ubuntu-24.04").replace("      - run: echo ok", "      - if: github.ref == 'refs/heads/main'\n        run: echo ok")],
  ];
  for (const [why, text] of cases) {
    assert.ok(workflowProblems(text).some((p) => /grants write permissions/.test(p)), `${why}: ${JSON.stringify(workflowProblems(text))}`);
  }
  // Only the unguarded job is named when another job is guarded.
  const two = job("    if: github.ref == 'refs/heads/main'\n") + "  other:\n    runs-on: ubuntu-24.04\n    permissions:\n      packages: write\n    steps:\n      - run: echo hi\n";
  assert.deepEqual(writeJobProblems(two), ["job other grants write permissions but its if: doesn't require github.ref == 'refs/heads/main' (as a top-level && term)"]);
});

// ---------------------------------------------------------------- actions/ (our own actions)

/**
 * Our own actions (actions/<name>/action.yml) are called from other repos'
 * workflows, pick-runner with an id-token in scope. Each must:
 *   - pin every `uses:` to a full commit SHA (same rule as workflows), and
 *     use no local `./` action (that resolves against the CALLER's checkout);
 *   - be a composite action (no build step, no committed bundles);
 *   - never put a `${{ }}` expression inside a `run:` body: inputs go
 *     through `env:`, so an input value can't become shell code.
 */
export function actionProblems(text: string): string[] {
  const problems: string[] = [];
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm)) {
    const ref = m[1]!;
    if (ref.startsWith("docker://")) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) problems.push(`docker action not pinned by digest: ${ref}`);
    } else if (ref.startsWith("./")) {
      problems.push(`local action ${ref} (resolves against the caller's checkout, not this repo)`);
    } else if (!/@[0-9a-f]{40}$/.test(ref)) problems.push(`action not pinned to a full commit SHA: ${ref}`);
  }
  if (!/^\s+using:\s*['"]?composite['"]?\s*$/m.test(text)) problems.push("not a composite action");
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const body = [m[2]!];
    const indent = m[1]!.length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (/^\s*$/.test(l)) continue;
      if (/^(\s*)/.exec(l)![1]!.length <= indent) break;
      body.push(l);
    }
    if (body.some((l) => l.includes("${{"))) problems.push(`expression inside a run: body (line ${i + 1}); pass it through env:`);
  }
  return problems;
}

const ACTIONS_DIR = join(REPO, "actions");

test("every action in actions/ follows the action policy", () => {
  assert.ok(existsSync(ACTIONS_DIR), "actions/ is missing");
  const dirs = readdirSync(ACTIONS_DIR).filter((d) => existsSync(join(ACTIONS_DIR, d, "action.yml")));
  assert.ok(dirs.includes("pick-runner"), "actions/pick-runner/action.yml is missing");
  for (const d of dirs) assert.deepEqual(actionProblems(readFileSync(join(ACTIONS_DIR, d, "action.yml"), "utf8")), [], d);
  // No action.yaml twin that GitHub might read instead.
  for (const d of readdirSync(ACTIONS_DIR)) assert.ok(!existsSync(join(ACTIONS_DIR, d, "action.yaml")), `${d}/action.yaml`);
});

const GOOD_ACTION = `name: x
runs:
  using: composite
  steps:
    - uses: actions/setup-node@${"b".repeat(40)} # v7
    - shell: bash
      env:
        X: \${{ inputs.x }}
      run: bash "$GITHUB_ACTION_PATH/x.sh"
    - shell: bash
      run: |
        echo "$X"
        echo done
`;

test("action policy: a compliant action passes", () => {
  assert.deepEqual(actionProblems(GOOD_ACTION), []);
});

test("action policy: each violation is caught (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    [GOOD_ACTION.replace(/@b{40}/, "@v7"), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/@b{40}/, "@main"), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/@b{40}/, `@${"b".repeat(39)}`), /not pinned to a full commit SHA/],
    [GOOD_ACTION.replace(/actions\/setup-node@b{40}/, "docker://alpine:3"), /not pinned by digest/],
    [GOOD_ACTION.replace(/actions\/setup-node@b{40}/, "./actions/other"), /local action/],
    [GOOD_ACTION.replace("using: composite", "using: node20"), /not a composite action/],
    [GOOD_ACTION.replace('run: bash "$GITHUB_ACTION_PATH/x.sh"', "run: echo ${{ inputs.x }}"), /expression inside a run/],
    [GOOD_ACTION.replace("        echo done", "        echo ${{ github.head_ref }}"), /expression inside a run/],
  ];
  for (const [text, want] of cases) {
    const problems = actionProblems(text);
    assert.ok(problems.some((p) => want.test(p)), `expected ${want} in ${JSON.stringify(problems)}`);
  }
});
