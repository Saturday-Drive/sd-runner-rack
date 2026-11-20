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

/**
 * Run the hook. Its stdout must be ONE JSON object (Claude Code's SessionStart
 * output): `out` is the context Claude gets, `msg` what the person is shown.
 */
function run(script: string, env: Record<string, string> = {}, args: string[] = []): { out: string; msg: string | undefined; status: number | null } {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8", timeout: 20_000,
    env: { ...process.env, SDRR_SESSION_NO_GH: "1", SDRR_SESSION_ROLE: "dev", ...env },
  });
  const j = JSON.parse(r.stdout) as { systemMessage?: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(j.hookSpecificOutput.hookEventName, "SessionStart");
  return { out: j.hookSpecificOutput.additionalContext, msg: j.systemMessage, status: r.status };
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

test("session-context: on a spare computer the person is told about /join-rack; a dev clone isn't (rule 6)", () => {
  const sys = mkdtempSync(join(tmpdir(), "sdrr-sysroot-"));
  try {
    // A spare computer, nothing enrolled: the person sees /join-rack, Claude gets the rule-6 limits.
    let r = run(SCRIPT, { SDRR_SESSION_ROLE: "machine", SDRR_SESSION_ROOT: sys });
    assert.equal(r.status, 0);
    assert.match(r.msg ?? "", /type \/join-rack/);
    assert.match(r.msg ?? "", /you type the sudo password yourself, never into the chat/);
    assert.match(r.out, /role: machine, rack state: new/);
    assert.match(r.out, /only for THIS machine, attended, in Manual mode/);
    // Enrolled (the installed entry point exists): status and leave instead.
    mkdirSync(join(sys, "usr/local/sbin"), { recursive: true });
    writeFileSync(join(sys, "usr/local/sbin/sdrr-setup"), "");
    r = run(SCRIPT, { SDRR_SESSION_ROLE: "machine", SDRR_SESSION_ROOT: sys });
    assert.match(r.msg ?? "", /this computer is in the rack.*\/join-rack status.*\/leave-rack/);
    assert.match(r.out, /rack state: enrolled/);
    // A dev clone: no message to the person (it would be noise every session), the context still names the commands.
    r = run(SCRIPT, { SDRR_SESSION_ROLE: "dev" });
    assert.equal(r.msg, undefined);
    assert.match(r.out, /`\/join-rack`/);
  } finally {
    rmSync(sys, { recursive: true, force: true });
  }
});

test("session-context: without a Node that can run TypeScript, the person is told to run ./setup.sh node first (issue #20)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-nodes-"));
  try {
    const noTs = join(dir, "node-no-ts");
    writeFileSync(noTs, `#!/bin/sh\nexec "${process.execPath}" --no-experimental-strip-types "$@"\n`, { mode: 0o755 });
    for (const nodes of ["", noTs]) {
      const r = run(SCRIPT, { SDRR_SESSION_ROLE: "machine" }, ["--candidates", ...nodes.split(" ").filter(Boolean)]);
      assert.equal(r.status, 0);
      assert.match(r.msg ?? "", /^FIRST: this computer has no Node\.js 22\.18\+ with TypeScript support.*\.\/setup\.sh node.*type \/join-rack/);
      assert.match(r.out, /guard Node: MISSING/);
    }
    // With this (TypeScript-capable) Node: no such note.
    const ok = run(SCRIPT, { SDRR_SESSION_ROLE: "machine" }, ["--candidates", process.execPath]);
    // An environment variable can't choose the Node (the old knob is gone).
    const env = run(SCRIPT, { SDRR_SESSION_ROLE: "machine", SDRR_SESSION_NODES: noTs, USE_CANDIDATES: "1" }, ["--candidates", process.execPath]);
    assert.match(env.out, /guard Node: ok/);
    assert.doesNotMatch(ok.msg ?? "", /FIRST:/);
    assert.match(ok.out, /guard Node: ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-context: the JSON survives quotes, backslashes, tabs and control characters in git output", () => {
  const { root, script } = fakeRepo({ "package.json": "{}" });
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    writeFileSync(join(root, 'we"ird\\na\tme\x01.ts'), "x");
    const r = run(script, { SDRR_SESSION_ROLE: "machine" });
    assert.equal(r.status, 0);
    assert.match(r.out, /uncommitted:/);
    assert.match(r.msg ?? "", /\/join-rack/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
