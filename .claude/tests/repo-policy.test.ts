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
 *   - check out without keeping credentials (`persist-credentials: false`).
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

test("policy: per-job write permissions are allowed", () => {
  const perJob = GOOD.replace("    runs-on: ubuntu-24.04", "    permissions:\n      pull-requests: write\n    runs-on: ubuntu-24.04");
  assert.deepEqual(workflowProblems(perJob), []);
});
