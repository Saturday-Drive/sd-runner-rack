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
  parseProcStat, readAncestors, refusedClaudeFlags, type EnrollProbes, type ProcInfo,
} from "../src/index.ts";

const TTY = 34816; // /dev/pts/0
const claude = (argv: string[] = ["claude"], ttyNr = TTY, comm = "claude"): ProcInfo => ({ pid: 100, comm, ttyNr, argv });
const bash: ProcInfo = { pid: 200, comm: "bash", ttyNr: 0, argv: ["/bin/bash", "-c", "./setup.sh --claude"] };

test("parseProcStat: comm with spaces and parentheses, ppid and tty_nr", () => {
  assert.deepEqual(parseProcStat("4118042 (bash) S 437123 4118042 4118042 0 -1 4194560 1"), { comm: "bash", ppid: 437123, ttyNr: 0 });
  assert.deepEqual(parseProcStat("7 (a (b) c) R 6 7 7 34816 7 0"), { comm: "a (b) c", ppid: 6, ttyNr: 34816 });
  assert.equal(parseProcStat("garbage"), null);
  assert.equal(parseProcStat("1 (x) S notanumber 1 1 zz"), null);
});

test("isClaudeProcess: the native binary, node running the npm cli.js; not other programs", () => {
  assert.ok(isClaudeProcess(claude()));
  assert.ok(isClaudeProcess({ pid: 1, comm: "2.1.327", ttyNr: TTY, argv: ["/home/u/.local/bin/claude"] }));
  assert.ok(isClaudeProcess({ pid: 1, comm: "node", ttyNr: TTY, argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"] }));
  assert.ok(!isClaudeProcess(bash));
  assert.ok(!isClaudeProcess({ pid: 1, comm: "node", ttyNr: TTY, argv: ["node", "/tmp/claude-helper.js"] }));
  assert.ok(!isClaudeProcess({ pid: 1, comm: "sshd", ttyNr: 0, argv: ["sshd: nico@pts/1"] }));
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
    [[bash, { pid: 1, comm: "sshd", ttyNr: 0, argv: ["sshd"] }], /not started from a Claude Code session/],
    [[bash, claude(["claude"], 0)], /has no terminal/],
    [[bash, claude(["claude", "-p", "enroll it"])], /started with -p/],
    [[bash, claude(["claude", "--dangerously-skip-permissions"])], /--dangerously-skip-permissions/],
    [[bash, claude(["claude", "--permission-mode", "bypassPermissions"])], /bypassPermissions/],
    [[bash, claude(["claude", "--permission-mode", "auto"])], /--permission-mode auto/],
  ];
  for (const [chain, want] of cases) {
    const p = attendedClaudeProblems(chain);
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(chain.map((c) => c.argv))}: ${p.join("; ")}`);
  }
  // The nearest Claude Code decides: a headless one inside an interactive one is refused.
  assert.ok(attendedClaudeProblems([bash, claude(["claude", "-p", "x"], 0), { ...claude(), pid: 50 }]).length > 0);
});

test("readAncestors: walks a fake /proc from the parent up, stops at pid 1 and at a missing entry", () => {
  const proc = mkdtempSync(join(tmpdir(), "sdrr-proc-"));
  try {
    const add = (pid: number, comm: string, ppid: number, tty: number, argv: string[]) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, String(pid), "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} ${tty} -1 0`);
      writeFileSync(join(proc, String(pid), "cmdline"), argv.join("\0") + "\0");
    };
    add(40, "node", 30, 0, ["node", "sdrr"]); // this process (not included)
    add(30, "sudo", 20, 0, ["sudo", "-A", "--", "setup.sh", "install", "--claude"]);
    add(20, "bash", 10, 0, ["/bin/bash", "-c", "./setup.sh install --claude"]);
    add(10, "claude", 1, TTY, ["claude"]);
    const chain = readAncestors(proc, 40);
    assert.deepEqual(chain.map((c) => c.pid), [30, 20, 10]);
    assert.deepEqual(chain[2]!.argv, ["claude"]);
    assert.deepEqual(attendedClaudeProblems(chain), []);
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
  // A person at a real terminal who passes --claude without Claude Code: refused too (the flag isn't a --yes).
  assert.match(enrollHostProblems({ ...attended, stdinIsTTY: true, stdoutIsTTY: true, ancestors: [bash] }, "claude").join(), /not started from a Claude Code session/);
});

test("readAncestors on the real /proc: this test runner is not an attended Claude Code session in CI", () => {
  const chain = readAncestors();
  assert.ok(Array.isArray(chain));
  if (process.env.CI) assert.ok(attendedClaudeProblems(chain).length > 0, "CI must never pass the attended check");
});
