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
    env: { ...process.env, SDRR_SESSION_NO_GH: "1", SDRR_SESSION_NO_FETCH: "1", SDRR_SESSION_ROLE: "dev", ...env },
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

// ---------------------------------------------------------------- pull before anything (Nico, 2026-11-21)

/** git in a throwaway repo, with a fixed test identity (never the person's config or signing). */
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
    { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * A local "origin" (bare repo), a teammate's clone that pushes to it, and the
 * session's clone with the hook at .claude/scripts/. No network: origin is a path.
 */
function clones(): { root: string; other: string; session: string; script: string } {
  const root = mkdtempSync(join(tmpdir(), "sdrr-pull-"));
  const origin = join(root, "origin-repo");
  git(root, "init", "--bare", "-q", origin);
  const other = join(root, "other");
  git(root, "clone", "-q", origin, other);
  writeFileSync(join(other, "README.md"), "one\n");
  git(other, "add", "README.md");
  git(other, "commit", "-q", "-m", "one");
  git(other, "push", "-q", "origin", "HEAD:main");
  const session = join(root, "session");
  git(root, "clone", "-q", origin, session);
  mkdirSync(join(session, ".claude", "scripts"), { recursive: true });
  const script = join(session, ".claude", "scripts", "session-context.sh");
  copyFileSync(SCRIPT, script);
  return { root, other, session, script };
}
const pushFrom = (other: string, n: number) => {
  for (let i = 0; i < n; i++) { writeFileSync(join(other, `f${i}.txt`), `${i}\n`); git(other, "add", "."); git(other, "commit", "-q", "-m", `c${i}`); }
  git(other, "push", "-q", "origin", "HEAD:main");
};
const FETCH = { SDRR_SESSION_NO_FETCH: "" };

test("pull first: a clone behind origin is fetched and reported, and the PERSON is told to pull (dev clone too); the working tree is never changed", () => {
  const c = clones();
  try {
    pushFrom(c.other, 2); // a teammate merged two commits after this clone was made
    const before = git(c.session, "rev-parse", "HEAD");
    const { out, msg, status } = run(c.script, FETCH);
    assert.equal(status, 0);
    assert.match(out, /- fetched origin just now\./);
    assert.match(out, /\*\*2 commit\(s\) behind its upstream `origin\/main`: `git pull --ff-only` first\.\*\*/);
    assert.match(out, /\*\*2 commit\(s\) behind `origin\/main`\*\*/);
    assert.match(out, /Rule \(Nico, 2026-11-21\): before running any command, `git fetch --prune origin` and `git pull --ff-only`/);
    assert.match(msg ?? "", /^sd-runner-rack: this clone is out of date \(2 commit\(s\) behind origin\/main, 2 commit\(s\) behind origin\/main\)\. Pull first: git pull --ff-only/);
    assert.equal(git(c.session, "rev-parse", "HEAD"), before, "the hook only fetches: HEAD and files untouched");
    assert.equal(git(c.session, "status", "--porcelain", "--untracked-files=no"), "");
  } finally { rmSync(c.root, { recursive: true, force: true }); }
});

test("pull first: an up-to-date clone says so quietly (no message to the person in a dev clone), the rule still stated", () => {
  const c = clones();
  try {
    const { out, msg } = run(c.script, FETCH);
    assert.match(out, /- fetched origin just now\./);
    assert.doesNotMatch(out, /behind/);
    assert.match(out, /Rule \(Nico, 2026-11-21\)/);
    assert.equal(msg, undefined);
  } finally { rmSync(c.root, { recursive: true, force: true }); }
});

test("pull first: a feature branch behind origin/main, and one whose upstream was deleted (merged), are both flagged", () => {
  const c = clones();
  try {
    git(c.session, "checkout", "-q", "-b", "feat/x");
    git(c.session, "push", "-q", "-u", "origin", "feat/x");
    pushFrom(c.other, 1);
    const behind = run(c.script, FETCH);
    assert.doesNotMatch(behind.out, /behind its upstream/, "its own upstream didn't move");
    assert.match(behind.out, /\*\*1 commit\(s\) behind `origin\/main`\*\*/);
    assert.match(behind.msg ?? "", /1 commit\(s\) behind origin\/main/);
    // The PR was merged and its branch deleted on origin: fetch --prune notices.
    git(c.other, "push", "-q", "origin", "--delete", "feat/x");
    const gone = run(c.script, FETCH);
    assert.match(gone.out, /\*\*its upstream branch is gone from origin\*\* \(merged and deleted\?\)/);
    assert.match(gone.msg ?? "", /its branch was deleted on origin/);
  } finally { rmSync(c.root, { recursive: true, force: true }); }
});

test("pull first: a fetch that fails (origin unreachable) is said, never silent, and the hook still succeeds; NO_FETCH skips it", () => {
  const c = clones();
  try {
    git(c.session, "remote", "set-url", "origin", join(c.root, "nowhere"));
    const { out, status } = run(c.script, FETCH);
    assert.equal(status, 0);
    assert.match(out, /\*\*couldn't fetch origin\*\* \(offline, or no access\): the state below may be old/);
    const skipped = run(c.script);
    assert.doesNotMatch(skipped.out, /fetched origin|couldn't fetch/);
    assert.match(skipped.out, /Rule \(Nico, 2026-11-21\)/);
  } finally { rmSync(c.root, { recursive: true, force: true }); }
});
