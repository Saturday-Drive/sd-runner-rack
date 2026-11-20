/**
 * Tests for .claude/hooks/sdrr-guard.sh, the entry point of every guard hook.
 * With a Node that can run TypeScript it hands over to sdrr-guard.ts; with no
 * Node, an old one, or one built without TypeScript (Ubuntu's nodejs package,
 * issue #20) it must FAIL CLOSED: deny machine/root/remote/discovery commands
 * and ask for everything else, never stay silent.
 *
 * The Node candidates are given as arguments after `--candidates` (the
 * wrapper's test knob; never an environment variable the real hook reads). "No TypeScript" is the real Node run with --no-experimental-strip-types,
 * which reports process.features.typescript === false like Ubuntu's build.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLAUDE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPER = join(CLAUDE, "hooks", "sdrr-guard.sh");

const dir = mkdtempSync(join(tmpdir(), "sdrr-guard-sh-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
function fakeNode(name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}
const OLD = fakeNode("node-old", 'case "$1" in --version) echo v20.11.0 ;; -p) echo undefined ;; esac');
const NO_TS = fakeNode("node-no-ts", `exec "${process.execPath}" --no-experimental-strip-types "$@"`);
const BROKEN = fakeNode("node-broken", "exit 127");
// Answers the probes slowly (past the wrapper's 2 s probe limit).
const HANGS = fakeNode("node-hangs", "sleep 30");
// Passes the probes, then the guard itself crashes (exit 1, no output).
const CRASHES = fakeNode("node-crashes", 'case "$1" in --version) echo v22.20.0 ;; -p) echo strip ;; *) echo boom >&2; exit 1 ;; esac');
const GOOD = process.execPath; // this Node runs the tests, so it can run TypeScript

function hook(mode: string, payload: unknown, nodes: string): any {
  const r = spawnSync("bash", [WRAPPER, mode, "--candidates", ...nodes.split(" ").filter(Boolean)], {
    input: JSON.stringify(payload), encoding: "utf8", timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout) : null;
}
const bash = (command: string, nodes: string, ...mode: Array<string | undefined>) =>
  hook("bash", { tool_name: "Bash", permission_mode: mode.length ? mode[0] : "default", tool_input: { command } }, nodes);

test("wrapper: a Node with TypeScript runs the real guard", () => {
  assert.equal(bash("ls", GOOD), null, "the TypeScript guard is silent on ls");
  assert.equal(bash("nmap -sn 10.0.0.0/24", GOOD).hookSpecificOutput.permissionDecision, "deny");
  // It skips unusable candidates and takes the first good one.
  assert.equal(bash("ls", `${OLD} ${NO_TS} ${BROKEN} ${GOOD}`), null);
});

for (const [name, nodes] of [["no Node at all", ""], ["an old Node (20)", OLD], ["a Node without TypeScript (Ubuntu's package)", NO_TS],
  ["a Node that won't run", BROKEN], ["a Node that hangs", HANGS], ["a guard that crashes", CRASHES]] as const) {
  test(`wrapper fails closed with ${name} (negative cases)`, () => {
    for (const cmd of ["./setup.sh install --claude", "bash -c './setup.sh'", "sudo true", "ssh s5 uptime", "nmap -sn 10.0.0.0/24",
      "SUDO_ASKPASS=/x sudo -A true", "sdrr-setup remove", "node packages/cli/src/index.ts enroll", "./setup.sh status && ./setup.sh remove"]) {
      const out = bash(cmd, nodes);
      assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", `${cmd}: ${JSON.stringify(out)}`);
      assert.match(out.hookSpecificOutput.permissionDecisionReason, /needs Node\.js 22\.18\+ with TypeScript support.*\.\/setup\.sh node/);
    }
    for (const cmd of ["ls", "cat /etc/os-release", "./setup.sh status", "bash test-setup.sh"]) {
      assert.equal(bash(cmd, nodes)?.hookSpecificOutput?.permissionDecision, "ask", cmd);
    }
    assert.equal(hook("write", { tool_name: "Write", permission_mode: "default", tool_input: { file_path: "/x/README.md", content: "x" } }, nodes)
      .hookSpecificOutput.permissionDecision, "ask");
    // Outside Manual mode (or with no mode) the fallback denies everything: an ask might reach nobody.
    for (const pm of ["bypassPermissions", "dontAsk", "auto", "acceptEdits", undefined]) {
      for (const cmd of ["ls", "s=setup; ./$s.sh install --claude"]) {
        const out = bash(cmd, nodes, pm);
        assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", `${cmd} [${pm}]`);
        assert.match(out.hookSpecificOutput.permissionDecisionReason, /isn't in Manual mode/);
      }
    }
    // Reminder hooks stay out of the way.
    assert.equal(hook("post", { tool_name: "Edit", tool_input: { file_path: "/x/a.md" } }, nodes), null);
    assert.equal(hook("stop", {}, nodes), null);
  });
}

test("wrapper: a hanging Node can't stall the hook past its timeout", () => {
  const t0 = Date.now();
  assert.equal(bash("sudo true", HANGS).hookSpecificOutput.permissionDecision, "deny");
  assert.ok(Date.now() - t0 < 8_000, "under the 10 s hook timeout");
});

test("wrapper: the real hook takes its candidates from fixed paths, never from the environment", () => {
  const src = readFileSync(WRAPPER, "utf8");
  assert.doesNotMatch(src, /SDRR_GUARD_NODES/);
  // Root-owned installs come before node on PATH.
  assert.ok(src.indexOf("/opt/sdrr/node/v*/bin/node") < src.indexOf("command -v node"));
});

test("settings.json runs every guard hook through the wrapper, never node directly", async () => {
  const s = JSON.parse(readFileSync(join(CLAUDE, "settings.json"), "utf8")) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  const cmds = Object.values(s.hooks).flat().flatMap((h) => h.hooks.map((x) => x.command)).filter((c) => c.includes("sdrr-guard"));
  assert.equal(cmds.length, 4);
  for (const c of cmds) assert.match(c, /^bash "\$CLAUDE_PROJECT_DIR"\/\.claude\/hooks\/sdrr-guard\.sh (bash|write|stop|post)$/, c);
});
