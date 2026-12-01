/**
 * The attended Claude Code path of rule 6 (src/attended.ts and the "claude"
 * mode of enrollHostProblems). Everything here runs against a fake process
 * table; one case reads the real /proc of the test runner (which is never
 * an attended Claude Code session in CI: refused).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_REFUSED_FLAGS, CLAUDE_REFUSED_MODES, attendedClaudeProblems, enrollHostProblems, isClaudeProcess,
  parseProcStat, parseProcStatusUids, readAncestors, refusedClaudeFlags, type EnrollProbes, type ProcInfo,
} from "../src/index.ts";

const TTY = 34816; // /dev/pts/0
const USER = { real: 1000, effective: 1000 }; // a normal login, not root
const claude = (argv: string[] = ["claude"], ttyNr = TTY, comm = "claude", uids: ProcInfo["uids"] = USER): ProcInfo => ({ pid: 100, comm, ttyNr, argv, uids });
const bash: ProcInfo = { pid: 200, comm: "bash", ttyNr: 0, argv: ["/bin/bash", "-c", "./setup.sh --claude"], uids: USER };

test("parseProcStat: comm with spaces and parentheses, ppid and tty_nr", () => {
  assert.deepEqual(parseProcStat("4118042 (bash) S 437123 4118042 4118042 0 -1 4194560 1"), { comm: "bash", ppid: 437123, ttyNr: 0 });
  assert.deepEqual(parseProcStat("7 (a (b) c) R 6 7 7 34816 7 0"), { comm: "a (b) c", ppid: 6, ttyNr: 34816 });
  assert.equal(parseProcStat("garbage"), null);
  assert.equal(parseProcStat("1 (x) S notanumber 1 1 zz"), null);
});

test("parseProcStatusUids: real and effective uid from /proc/<pid>/status; null when missing or malformed", () => {
  assert.deepEqual(parseProcStatusUids("Name:\tclaude\nUmask:\t0002\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n"), { real: 1000, effective: 1000 });
  assert.deepEqual(parseProcStatusUids("Uid:\t1000\t0\t0\t0\n"), { real: 1000, effective: 0 });
  assert.equal(parseProcStatusUids("Name:\tclaude\nGid:\t0\t0\t0\t0\n"), null);
  assert.equal(parseProcStatusUids("Uid:\tx\ty\n"), null);
  assert.equal(parseProcStatusUids(""), null);
  // The same inputs setup.sh's proc_uids accepts: "00" is root, trailing junk is malformed, only the first Uid: line counts.
  assert.deepEqual(parseProcStatusUids("Uid:\t00\t00\t00\t00\n"), { real: 0, effective: 0 });
  assert.equal(parseProcStatusUids("Uid:\t1000\t1000x\n"), null);
  assert.deepEqual(parseProcStatusUids("Uid:\t1000\t1000\n"), { real: 1000, effective: 1000 }, "two fields, end of line");
  assert.equal(parseProcStatusUids("Uid:\tbad\nUid:\t1000\t1000\t1000\t1000\n"), null);
});

test("isClaudeProcess: the native binary, node running the npm cli.js; not other programs", () => {
  assert.ok(isClaudeProcess(claude()));
  assert.ok(isClaudeProcess({ pid: 1, comm: "2.1.327", ttyNr: TTY, argv: ["/home/u/.local/bin/claude"], uids: USER }));
  assert.ok(isClaudeProcess({ pid: 1, comm: "node", ttyNr: TTY, argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"], uids: USER }));
  assert.ok(!isClaudeProcess(bash));
  assert.ok(!isClaudeProcess({ pid: 1, comm: "node", ttyNr: TTY, argv: ["node", "/tmp/claude-helper.js"], uids: USER }));
  assert.ok(!isClaudeProcess({ pid: 1, comm: "sshd", ttyNr: 0, argv: ["sshd: nico@pts/1"], uids: USER }));
});

test("refusedClaudeFlags: headless and no-prompt flags, in every spelling (negative cases)", () => {
  assert.deepEqual(refusedClaudeFlags(["claude"]), []);
  assert.deepEqual(refusedClaudeFlags(["claude", "--permission-mode", "default"]), []);
  assert.deepEqual(refusedClaudeFlags(["claude", "--permission-mode=acceptEdits", "-c"]), []);
  assert.deepEqual(refusedClaudeFlags(["claude", "-p", "set this up"]), ["-p"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "-cp", "x"]), ["-p"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "--print"]), ["--print"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "--dangerously-skip-permissions"]), ["--dangerously-skip-permissions"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "--output-format=stream-json"]), ["--output-format"]);
  for (const mode of CLAUDE_REFUSED_MODES) {
    assert.deepEqual(refusedClaudeFlags(["claude", "--permission-mode", mode]), [`--permission-mode ${mode}`]);
    assert.deepEqual(refusedClaudeFlags(["claude", `--permission-mode=${mode}`]), [`--permission-mode ${mode}`]);
  }
  for (const flag of CLAUDE_REFUSED_FLAGS) assert.deepEqual(refusedClaudeFlags(["claude", flag]), [flag], flag);
  // The ones that can switch the hook or the prompt off without a mode flag.
  assert.deepEqual(refusedClaudeFlags(["claude", "--settings", '{"disableAllHooks":true}']), ["--settings"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "--setting-sources=user"]), ["--setting-sources"]);
  assert.deepEqual(refusedClaudeFlags(["claude", "--allowedTools", "Bash(./setup.sh:*)"]), ["--allowedTools"]);
  // After "--" it's the prompt text, not a flag.
  assert.deepEqual(refusedClaudeFlags(["claude", "--", "-p"]), []);
});

test("attendedClaudeProblems: an interactive Claude Code with a terminal and no bypass flag is fine", () => {
  assert.deepEqual(attendedClaudeProblems([bash, claude()]), []);
});

test("attendedClaudeProblems: refusals (negative cases)", () => {
  const cases: Array<[ProcInfo[], RegExp]> = [
    [[], /not started from a Claude Code session/],
    [[bash, { pid: 1, comm: "sshd", ttyNr: 0, argv: ["sshd"], uids: USER }], /not started from a Claude Code session/],
    [[bash, claude(["claude"], 0)], /has no terminal/],
    [[bash, claude(["claude", "-p", "enroll it"])], /started with -p/],
    [[bash, claude(["claude", "--dangerously-skip-permissions"])], /--dangerously-skip-permissions/],
    [[bash, claude(["claude", "--permission-mode", "bypassPermissions"])], /bypassPermissions/],
    [[bash, claude(["claude", "--permission-mode", "auto"])], /--permission-mode auto/],
    // Claude Code running as root (ssh root@vps, sudo claude): no password step, refused (rule 6).
    [[bash, claude(["claude"], TTY, "claude", { real: 0, effective: 0 })], /runs as root/],
    [[bash, claude(["claude"], TTY, "claude", { real: 1000, effective: 0 })], /runs as root/],
    [[bash, claude(["claude"], TTY, "claude", { real: 0, effective: 1000 })], /runs as root/],
    // Its uid can't be read: refused (fail closed).
    [[bash, claude(["claude"], TTY, "claude", null)], /can't tell which user Claude Code/],
  ];
  for (const [chain, want] of cases) {
    const p = attendedClaudeProblems(chain);
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(chain.map((c) => c.argv))}: ${p.join("; ")}`);
  }
  // The nearest Claude Code decides for the uid too: a normal one inside a root one is fine (sudo still asks
  // for the password), a root one inside a normal one is refused.
  const ROOT = { real: 0, effective: 0 };
  assert.deepEqual(attendedClaudeProblems([bash, claude(), { ...claude(["claude"], TTY, "claude", ROOT), pid: 50 }]), []);
  assert.match(attendedClaudeProblems([bash, claude(["claude"], TTY, "claude", ROOT), { ...claude(), pid: 50 }]).join(), /runs as root/);
  // The nearest Claude Code decides: a headless one inside an interactive one is refused.
  assert.ok(attendedClaudeProblems([bash, claude(["claude", "-p", "x"], 0), { ...claude(), pid: 50 }]).length > 0);
});

test("readAncestors: walks a fake /proc from the parent up, stops at pid 1 and at a missing entry", () => {
  const proc = mkdtempSync(join(tmpdir(), "sdrr-proc-"));
  try {
    const add = (pid: number, comm: string, ppid: number, tty: number, argv: string[], uid = 1000) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "status"), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} ${tty} -1 0`);
      writeFileSync(join(proc, String(pid), "cmdline"), argv.join("\0") + "\0");
    };
    add(40, "node", 30, 0, ["node", "sdrr"]); // this process (not included)
    add(30, "sudo", 20, 0, ["sudo", "-A", "--", "setup.sh", "install", "--claude"], 0); // sudo itself is root: fine, only Claude Code's uid counts
    add(20, "bash", 10, 0, ["/bin/bash", "-c", "./setup.sh install --claude"]);
    add(10, "claude", 1, TTY, ["claude"]);
    const chain = readAncestors(proc, 40);
    assert.deepEqual(chain.map((c) => c.pid), [30, 20, 10]);
    assert.deepEqual(chain[2]!.argv, ["claude"]);
    assert.deepEqual(chain[2]!.uids, { real: 1000, effective: 1000 });
    assert.deepEqual(attendedClaudeProblems(chain), []);
    // Claude Code's status says root: refused.
    writeFileSync(join(proc, "10", "status"), "Name:\tclaude\nUid:\t0\t0\t0\t0\n");
    assert.match(attendedClaudeProblems(readAncestors(proc, 40)).join(), /runs as root/);
    // Claude Code's status unreadable (hidepid, gone): refused, never assumed fine.
    rmSync(join(proc, "10", "status"));
    assert.equal(readAncestors(proc, 40)[2]!.uids, null);
    assert.match(attendedClaudeProblems(readAncestors(proc, 40)).join(), /can't tell which user Claude Code/);
    // A gap in the table (a process that exited, hidepid) ends the walk: no Claude found, refused.
    rmSync(join(proc, "20"), { recursive: true });
    assert.match(attendedClaudeProblems(readAncestors(proc, 40)).join(), /not started from a Claude Code session/);
    assert.deepEqual(readAncestors(proc, 999), [], "an unknown start pid is an empty chain, never a throw");
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

test("enrollHostProblems claude mode: replaces only the TTY check; CI and root still refuse (negative cases)", () => {
  const attended: EnrollProbes = { stdinIsTTY: false, stdoutIsTTY: false, env: { HOME: "/root" }, uid: 0, ancestors: [bash, claude()] };
  assert.deepEqual(enrollHostProblems(attended, "claude"), []);
  // The same facts without --claude: the terminal rule applies and refuses.
  assert.match(enrollHostProblems(attended).join(), /not running in a terminal.*--claude/);
  assert.match(enrollHostProblems({ ...attended, env: { CI: "true" } }, "claude").join(), /CI is set/);
  assert.match(enrollHostProblems({ ...attended, uid: 1000 }, "claude").join(), /not running as root/);
  assert.match(enrollHostProblems({ ...attended, ancestors: undefined }, "claude").join(), /not started from a Claude Code session/);
  assert.match(enrollHostProblems({ ...attended, ancestors: [bash, claude(["claude"], 0)] }, "claude").join(), /no terminal/);
  // enroll itself runs as root (after sudo), but Claude Code above it must not.
  assert.match(enrollHostProblems({ ...attended, ancestors: [bash, claude(["claude"], TTY, "claude", { real: 0, effective: 0 })] }, "claude").join(), /runs as root/);
  // A person at a real terminal who passes --claude without Claude Code: refused too (the flag isn't a --yes).
  assert.match(enrollHostProblems({ ...attended, stdinIsTTY: true, stdoutIsTTY: true, ancestors: [bash] }, "claude").join(), /not started from a Claude Code session/);
});

test("readAncestors on the real /proc: this test runner is not an attended Claude Code session in CI", () => {
  const chain = readAncestors();
  assert.ok(Array.isArray(chain));
  if (process.env.CI) assert.ok(attendedClaudeProblems(chain).length > 0, "CI must never pass the attended check");
});
