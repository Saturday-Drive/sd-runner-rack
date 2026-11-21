/**
 * Issue #40 S8: docs/MANUAL-CHECKLIST.md step 7.7 hands Nico a `node -e`
 * snippet that generates the ruleset for `sudo nft -c` on s5. Its spec once
 * lacked `dropForeignForward`, so specProblems refused it and the step could
 * not pass as written. This test reads the snippet out of the checklist and
 * runs it (no sudo, no nft: only the generation), both ways, so the doc can't
 * drift from the code again.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { specProblems, type RulesetSpec } from "../src/ruleset.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const CHECKLIST = readFileSync(join(ROOT, "docs", "MANUAL-CHECKLIST.md"), "utf8");

/** The step's text: from its heading to the next heading of the same level. */
function step(id: string): string {
  const start = CHECKLIST.indexOf(`\n### ${id} `);
  assert.ok(start >= 0, `step ${id} is in the checklist`);
  const end = CHECKLIST.indexOf("\n### ", start + 1);
  return CHECKLIST.slice(start, end < 0 ? undefined : end);
}

/** The script inside `node -e '...'` in step 7.7's bash block. */
function snippet(): string {
  const bash = /```bash\n([\s\S]*?)```/.exec(step("7.7"))?.[1];
  assert.ok(bash, "step 7.7 has a bash block");
  const js = /node -e '([\s\S]*?)'/.exec(bash!)?.[1];
  assert.ok(js, "the bash block runs node -e '...'");
  return js!;
}

/** The spec object literal in the snippet, with the flag's expression replaced by `drop`. */
function specIn(js: string, drop: boolean): RulesetSpec {
  const lit = /const spec = (\{[\s\S]*?\});/.exec(js)?.[1];
  assert.ok(lit, "the snippet defines `const spec = {...};`");
  const json = lit!
    .replace(/process\.argv\[1\] === "true"/, String(drop))
    .replace(/([{,]\s*)([A-Za-z0-9]+):/g, '$1"$2":');
  return JSON.parse(json) as RulesetSpec;
}

test("S8: the checklist's step 7.7 spec passes specProblems, with the drop and without it", () => {
  const js = snippet();
  assert.match(js, /dropForeignForward: process\.argv\[1\] === "true"/, "the flag comes from the loop");
  assert.match(step("7.7"), /for drop in true false; do/, "it runs both ways");
  for (const drop of [true, false]) {
    const spec = specIn(js, drop);
    assert.equal(spec.dropForeignForward, drop);
    assert.deepEqual(specProblems(spec), [], `drop=${drop}`);
  }
});

test("S8: the checklist's step 7.7 snippet, run as written (without sudo nft), prints the ruleset both ways", () => {
  const js = snippet();
  for (const drop of ["true", "false"]) {
    const r = spawnSync(process.execPath, ["-e", js, drop], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, `node -e (${drop}) failed: ${r.stderr}`);
    assert.match(r.stdout, /^#!\/usr\/sbin\/nft -f\n/);
    assert.match(r.stdout, /table inet sdrr \{/);
    assert.match(r.stdout, /table bridge sdrr \{/);
    const hasDrop = r.stdout.includes('iifname != { "sdrr0", "sdrr-svc" } oifname != { "sdrr0", "sdrr-svc" } counter drop');
    assert.equal(hasDrop, drop === "true", `the foreign-forward drop is in iff ${drop}`);
  }
});

test("S8: the same check refuses the old snippet (no dropForeignForward): the test would have caught it", () => {
  const old = specIn(snippet(), true) as Partial<RulesetSpec>;
  delete old.dropForeignForward;
  assert.ok(specProblems(old as RulesetSpec).some((p) => /dropForeignForward must be true or false/.test(p)));
});
