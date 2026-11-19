/**
 * Tests for .claude/scripts/session-context.sh (the SessionStart bootstrap).
 *
 * Its status line is derived from the tree (npm workspaces, the manual
 * checklist's ticked boxes), so these run it against a throwaway copy of a
 * tiny repo and check what it prints, plus once against this repo. gh is
 * skipped with SDRR_SESSION_NO_GH=1: no network in tests.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAUDE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(CLAUDE, "scripts", "session-context.sh");

function run(script: string): { out: string; status: number | null } {
  const r = spawnSync("bash", [script], {
    encoding: "utf8", timeout: 20_000,
    env: { ...process.env, SDRR_SESSION_NO_GH: "1" },
  });
  return { out: r.stdout, status: r.status };
}

/** A fake repo with the script at .claude/scripts/, as it sits in the real one. */
function fakeRepo(files: Record<string, string>): { root: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), "sdrr-session-"));
  mkdirSync(join(root, ".claude", "scripts"), { recursive: true });
  const script = join(root, ".claude", "scripts", "session-context.sh");
  copyFileSync(SCRIPT, script);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), text);
  }
  return { root, script };
}

test("session-context: this repo reports the real code, not 'design phase'", () => {
  const { out, status } = run(SCRIPT);
  assert.equal(status, 0);
  assert.doesNotMatch(out, /design phase/i);
  assert.match(out, /^Code: .*packages\/agent.*broker.*setup\.sh/m);
  assert.match(out, /^Status: .*docs\/MANUAL-CHECKLIST\.md: \d+\/\d+ checks done/m);
  assert.match(out, /`sdrr-code`/);
  assert.match(out, /`\/s5-setup`/);
  assert.match(out, /### Open PRs\n_\(none, or gh unavailable\)_/); // gh skipped
});

test("session-context: status is derived from workspaces and checklist boxes", () => {
  const nothingRun = fakeRepo({
    "package.json": JSON.stringify({ workspaces: ["packages/shared", "broker"] }),
    "setup.sh": "#!/usr/bin/env bash\n",
    "docs/MANUAL-CHECKLIST.md": "- [ ] one\n- [ ] two\n  - [ ] nested\n",
  });
  const someRun = fakeRepo({
    "package.json": JSON.stringify({ workspaces: ["packages/cli"] }),
    "docs/MANUAL-CHECKLIST.md": "- [x] one\n- [X] two\n- [ ] three\n",
  });
  const bare = fakeRepo({});
  try {
    let r = run(nothingRun.script);
    assert.equal(r.status, 0);
    assert.match(r.out, /^Code: packages\/shared broker setup\.sh\./m);
    assert.match(r.out, /nothing has run on a real machine yet \(docs\/MANUAL-CHECKLIST\.md: 0\/3 checks done/);

    r = run(someRun.script);
    assert.match(r.out, /^Code: packages\/cli\./m);
    assert.match(r.out, /MANUAL-CHECKLIST\.md: 2\/3 checks done on real machines/);
    assert.doesNotMatch(r.out, /nothing has run/);

    // No package.json, no checklist: still exits 0 and says so (best-effort).
    r = run(bare.script);
    assert.equal(r.status, 0);
    assert.match(r.out, /^Code: none found\./m);
    assert.match(r.out, /^Status: no docs\/MANUAL-CHECKLIST\.md/m);
  } finally {
    for (const d of [nothingRun, someRun, bare]) rmSync(d.root, { recursive: true, force: true });
  }
});
