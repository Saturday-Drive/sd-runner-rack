/**
 * Tests for the fixes from the security review of the TypeScript port
 * (2026-11-19). Each test pins one fix and fails without it; together with
 * container.test.ts (unavailable probes fail closed) they cover every finding.
 *
 *   1  seed runs re-check isolation          requireStillIsolated, makeSeeds
 *   2  job data in results / on the terminal  sanitizePhases, printable, log tail
 *   3  exit code 0 read as 1                  parseExitCode, dockerWait (real Docker)
 *   4  leaks                                  name-first cleanup, SIGHUP, lock, sweep
 *   5  weakened nft rules pass                nftProblems (strict)
 *   6  job.log copy                           copyJobLog
 *   notes                                     extra repeats keep the W6 clearance; metrics caps
 *
 * Docker and root are faked through core.deps / core.runDeps. The tests that
 * use real Docker skip themselves when Docker or the bench image is missing.
 *
 * Run:  node --test bench/tests/*.test.ts
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import * as core from "../lib/core.ts";
import * as cli from "../bench.ts";
// Namespace import on purpose: run against an older tree, a missing function
// fails its own test instead of the whole file.
import * as util from "../lib/util.ts";
const { Exit, log, logSink } = util;
type ShResult = util.ShResult;
const printable = (s: unknown, max?: number) => util.printable(s, max);

const BENCH = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NFT = readFileSync(join(BENCH, "tests", "fixtures", "nft-list-v2.txt"), "utf8");
const CFG = { network: { name: "sdrr-bench", bridge: "sdrr-bench", subnet: "10.213.13.0/24" }, dns: ["9.9.9.9", "1.1.1.2"] };
const OSC52 = "\x1b]52;c;cm0gLXJmIH4=\x07"; // "write `rm -rf ~` to the clipboard"
const ESC_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

const realDeps = { ...core.deps };
const realRunDeps = { ...core.runDeps };
const realRunners = { ...cli.cellRunners };
const realLog = logSink.write;
let calls: string[][] = [];
let logged: string[] = [];
let tmp: string;

function fakeSh(script: Array<[string, Partial<ShResult> | (() => ShResult)]>) {
  core.deps.sh = (cmd: string[], opts = {}) => {
    calls.push(cmd);
    const line = cmd.join(" ");
    for (const [prefix, res] of script) {
      if (line.startsWith(prefix)) {
        const r = typeof res === "function" ? res() : { code: 0, stdout: "", stderr: "", ...res };
        if ((opts.check ?? true) && r.code !== 0) throw new Exit(`command failed (exit ${r.code}): ${line}`);
        return r;
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

beforeEach(() => {
  calls = [];
  logged = [];
  logSink.write = (s) => { logged.push(s); };
  core.runDeps.lanTargets = () => ({ targets: [], dev: null, gw: null, src: null });
  core.runDeps.hostControlPorts = async () => [];
  core.deps.isRoot = () => false;
  tmp = mkdtempSync(join(tmpdir(), "sdrr-hard-"));
});
afterEach(() => {
  Object.assign(core.deps, realDeps);
  Object.assign(core.runDeps, realRunDeps);
  Object.assign(cli.cellRunners, realRunners);
  logSink.write = realLog;
  core.releaseLock?.(); // optional: these tests also run against older trees
  core.live.containers.clear();
  core.live.scratch.clear();
  rmSync(tmp, { recursive: true, force: true });
});

function cfgWith(extra: Record<string, unknown> = {}): core.Cfg {
  return {
    ...CFG, workdir: tmp, results_dir: join(tmp, "results"),
    job: { memory: "2.0g", cpus: "2", pids_limit: 4096, user: "61000:61000" },
    runtimes: { runc: { docker_runtime: "runc", reference_only: true }, gvisor: { docker_runtime: "runsc" } },
    images: { base: { tag: "sdrr-bench/base:1" }, runner: { pull: "ghcr.io/actions/actions-runner:x" } },
    repos: { r: { url: "https://example.invalid/r.git", commit: "a".repeat(40) } },
    workloads: {
      W1: { kind: "steps", image: "base", repo: "r", cache: {},
        steps: [{ name: "install", phase: "install", cmd: "x" }, { name: "test_unit", phase: "test", cmd: "y" }] },
      W5: { kind: "startup", image: "runner", user: "61001:61001", runner_cmd: "/home/runner/bin/Runner.Listener" },
      W6: { kind: "selftest", image: "base" },
    },
    ...extra,
  };
}

/** The job's /work dir on the host, from the docker run args the code issued. */
const jobWork = () => {
  const run = calls.find((c) => c[1] === "run")!;
  return run.filter((_, i) => run[i - 1] === "-v").find((v) => v.endsWith(":/work"))!.split(":")[0];
};
const runName = () => { const r = calls.find((c) => c[1] === "run")!; return r[r.indexOf("--name") + 1]; };

// ------------------------------------------------------------------ 1. seed runs re-check isolation

test("1: makeSeeds refuses to run when the rules vanished after the W6 (fail closed)", async () => {
  core.deps.isRoot = () => true;
  fakeSh([["nft list", { code: 1 }]]); // the table is gone
  await assert.rejects(core.makeSeeds(cfgWith(), "W1", null, "nft"),
    (e: unknown) => e instanceof Exit && /disappeared mid-run \(before seed W1\)/.test((e as Error).message));
  assert.ok(!calls.some((c) => c[1] === "run"), "no job container may start");
});

test("1: requireStillIsolated: ok behind the right table, stops when it's flushed or weakened, no-op for 'none'", () => {
  core.deps.isRoot = () => true;
  fakeSh([["nft list", { stdout: NFT }]]);
  core.requireStillIsolated(cfgWith(), "nft", "x");
  fakeSh([["nft list", { code: 1 }]]);
  assert.throws(() => core.requireStillIsolated(cfgWith(), "nft", "x"), /fail closed/);
  core.requireStillIsolated(cfgWith(), "none", "x"); // dev sessions: nothing to lose
});

// ------------------------------------------------------------------ 2. job-controlled data

test("2: printable strips OSC 52, CSI, other ESC, C0/DEL/C1; keeps newline and tab; caps from the end", () => {
  assert.equal(printable(`a${OSC52}b`), "ab");
  assert.equal(printable("a\x1b]0;title\x1b\\b"), "ab"); // OSC ended by ST
  assert.equal(printable("a\x1b[2J\x1b[31mred\x1b[0m"), "ared");
  assert.equal(printable("x\x1bcy"), "xy");
  assert.equal(printable("a\x00b\x07c\x7fd\x9be\x85f"), "abcdef");
  assert.equal(printable("line1\n\tline2"), "line1\n\tline2");
  assert.equal(printable("0123456789", 4), "6789");
  assert.equal(printable("ünïcödé ✅"), "ünïcödé ✅"); // real text is untouched
  assert.equal(printable(null), "");
});

test("2: log() never writes escape sequences to the terminal", () => {
  log(`step ${OSC52}install\x1b[2K done`);
  assert.equal(logged.length, 1);
  assert.ok(!ESC_RE.test(logged[0].slice(0, -1)), JSON.stringify(logged[0]));
  assert.match(logged[0], /step install done\n$/);
});

test("2: sanitizePhases keeps only configured names, finite numbers >= 0, and known statuses", () => {
  const w = cfgWith().workloads.W1;
  const raw = {
    status: "ok", failed_step: "install",
    phases: { install: 1.5, test: 2, checkout: 0.3, evil: 9, nan: "NaN", neg: -1 },
    steps: { install: 1.5, test_unit: Infinity, cache_restore: 0.1, [`x${OSC52}`]: 1 },
    extra: { deep: { deeper: "x".repeat(1000) } },
  };
  assert.deepEqual(core.sanitizePhases(raw, w), {
    status: "ok", failed_step: "install",
    phases: { install: 1.5, test: 2, checkout: 0.3 }, steps: { install: 1.5, cache_restore: 0.1 },
  });
  assert.equal(core.sanitizePhases({ status: "pwned" }, w).status, "failed");
  assert.equal(core.sanitizePhases({ status: "running" }, w).status, "failed"); // never finished
  assert.equal(core.sanitizePhases({ status: 0 }, w).status, "failed");
  assert.equal(core.sanitizePhases({}, w).status, null);                       // caller goes by exit code
  assert.equal(core.sanitizePhases({ failed_step: `install${OSC52}` }, w).failed_step, null);
  assert.equal(core.sanitizePhases({ failed_step: "not_a_step" }, w).failed_step, null);
  for (const junk of [null, [], "x", 5, { phases: [1, 2], steps: "x" }]) {
    assert.deepEqual(core.sanitizePhases(junk, w), { status: null, failed_step: null, phases: {}, steps: {} });
  }
});

test("2: runStepsCell: a job rewriting phases.json and its log can't put arbitrary data in the result", async () => {
  fakeSh([["docker logs", { stdout: `ok\n${OSC52}\x1b[2J${"y".repeat(6000)}`, stderr: "" }]]);
  core.runDeps.dockerWait = async () => {
    writeFileSync(join(jobWork(), "out", "phases.json"), JSON.stringify({
      status: "ok", failed_step: `install${OSC52}`,
      phases: { install: 1, injected: { nested: "x".repeat(100000) } }, steps: { install: 1, "../etc": 5 }, extra: "SECRET",
    }));
    return 0;
  };
  const res = await core.runStepsCell(cfgWith(), "gvisor", "C0", "W1", null);
  assert.equal(res.status, "ok");
  assert.equal(res.failed_step, null);
  assert.deepEqual(res.phases, { install: 1 });
  assert.deepEqual(res.steps, { install: 1 });
  assert.ok(!("extra" in res));
  assert.ok(!ESC_RE.test(res.container_log_tail.replace(/\n/g, "")), "log tail keeps no control characters");
  assert.ok(res.container_log_tail.length <= core.LOG_TAIL_MAX);
});

test("2: bench.ts prints Exit messages only as printable text", () => {
  const cfgPath = join(tmp, "cfg.json");
  writeFileSync(cfgPath, JSON.stringify({
    workdir: tmp, results_dir: join(tmp, "results"), repos: {},
    workloads: { [`W${OSC52}`]: { kind: "steps", repo: "nope" } },
  }));
  const r = spawnSync(process.execPath, [join(BENCH, "bench.ts"), "--config", cfgPath, "summarize"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /uses unknown repo nope/);
  assert.ok(!ESC_RE.test(r.stderr.replace(/\n/g, "")), JSON.stringify(r.stderr));
});

// ------------------------------------------------------------------ 3. exit codes

test("3: parseExitCode: 0 stays 0; anything that isn't a plain code is 1", () => {
  assert.equal(core.parseExitCode("0\n"), 0);
  assert.equal(core.parseExitCode("  0 "), 0);
  assert.equal(core.parseExitCode("1"), 1);
  assert.equal(core.parseExitCode("137\n"), 137);
  for (const bad of ["", "abc", "-1", "1.5", "0x0", "Error: No such container"]) assert.equal(core.parseExitCode(bad), 1, bad);
});

const image = "sdrr-bench/base:1";
const dockerReady = () => spawnSync("docker", ["image", "inspect", image], { stdio: "ignore", timeout: 20_000 }).status === 0;

test("3: dockerWait reads real exit codes (real Docker: true -> 0, false -> 1)", { timeout: 120_000 }, async (t) => {
  if (!dockerReady()) return t.skip(`docker or ${image} not available`);
  for (const [cmd, want] of [["true", 0], ["false", 1]] as const) {
    const name = `${core.CONTAINER_PREFIX}wait-${randomBytes(4).toString("hex")}`;
    try {
      const r = spawnSync("docker", ["run", "-d", "--name", name, "--pull", "never", "--network", "none", "--read-only",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges", image, cmd], { encoding: "utf8", timeout: 60_000 });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(await core.dockerWait(name, 60_000), want);
    } finally {
      spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    }
  }
});

// ------------------------------------------------------------------ 4. leaks

test("4: runContainer removes the container by name even when `docker run` itself fails", async () => {
  const name = `${core.CONTAINER_PREFIX}half`;
  fakeSh([["docker run", { code: 125, stderr: "created but failed to start" }]]);
  await assert.rejects(core.runContainer(cfgWith(), ["docker", "run", "-d", "--name", name, "img"], 10, null), Exit);
  assert.ok(calls.some((c) => c.join(" ") === `docker rm -f ${name}`), JSON.stringify(calls));
  assert.equal(core.live.containers.size, 0);
});

test("4: runContainer refuses args without a sdrr-bench-* name (it couldn't be cleaned up)", async () => {
  fakeSh([]);
  await assert.rejects(core.runContainer(cfgWith(), ["docker", "run", "-d", "img"], 10, null), /untracked container/);
  await assert.rejects(core.runContainer(cfgWith(), ["docker", "run", "--name", "other", "img"], 10, null), /untracked container/);
  assert.ok(!calls.some((c) => c[1] === "run"));
});

test("4: runStartupCell removes its container by name when `docker run` fails", async () => {
  fakeSh([["docker run", { code: 125 }]]);
  await assert.rejects(core.runStartupCell(cfgWith(), "runc", "W5", null), Exit);
  const name = runName();
  assert.ok(name.startsWith(core.CONTAINER_PREFIX));
  assert.ok(calls.some((c) => c.join(" ") === `docker rm -f ${name}`));
  assert.equal(core.live.containers.size, 0);
  assert.equal(core.live.scratch.size, 0);
});

test("4: SIGHUP (the ssh session dropped) cleans up like Ctrl-C, exit 129", () => {
  const scratch = join(tmp, "scratch", "live");
  mkdirSync(scratch, { recursive: true });
  const logf = join(tmp, "cmds.txt");
  const script = `
    const core = await import(${JSON.stringify(join(BENCH, "lib", "core.ts"))});
    const fs = await import("node:fs");
    core.deps.sh = (cmd) => { fs.appendFileSync(${JSON.stringify(logf)}, cmd.join(" ") + "\\n"); return { code: 0, stdout: "", stderr: "" }; };
    core.live.containers.add("sdrr-bench-live");
    core.live.scratch.add(${JSON.stringify(scratch)});
    core.installSignalCleanup();
    process.kill(process.pid, "SIGHUP");
    setTimeout(() => {}, 5000);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 129, r.stderr);
  assert.match(r.stderr, /SIGHUP: removed 1 container\(s\) and 1 scratch dir\(s\)/);
  assert.equal(readFileSync(logf, "utf8"), "docker rm -f sdrr-bench-live\n");
  assert.ok(!existsSync(scratch));
});

test("4: the run lock: one run at a time, a stale lock is taken over, release removes it", () => {
  const cfg = cfgWith();
  const lock = join(tmp, "bench.lock");
  core.acquireLock(cfg);
  assert.equal(readFileSync(lock, "utf8").trim(), String(process.pid));
  core.live.lock = null; // as if another process held it (this pid is alive)
  assert.throws(() => core.acquireLock(cfg), (e: unknown) => e instanceof Exit && /another bench run is active/.test((e as Error).message));
  writeFileSync(lock, "999999999\n"); // a dead pid
  core.acquireLock(cfg);
  assert.equal(readFileSync(lock, "utf8").trim(), String(process.pid));
  core.releaseLock?.(); // optional: these tests also run against older trees
  assert.ok(!existsSync(lock));
  assert.equal(core.pidAlive(process.pid), true);
  assert.equal(core.pidAlive(999999999), false);
  assert.equal(core.pidAlive(0), false);
});

test("4: sweepLeftovers removes sdrr-bench-* containers and old scratch, nothing else", () => {
  const cfg = cfgWith();
  mkdirSync(join(tmp, "scratch", "old1", "work"), { recursive: true });
  mkdirSync(join(tmp, "scratch", "old2"), { recursive: true });
  fakeSh([["docker ps", { stdout: "sdrr-bench-aaa\nsdrr-bench-bbb\nmy-sdrr-bench-x\n\n" }]]);
  const r = core.sweepLeftovers(cfg);
  assert.deepEqual(r.containers, ["sdrr-bench-aaa", "sdrr-bench-bbb"]);
  assert.deepEqual(calls.filter((c) => c[1] === "rm").map((c) => c[3]), ["sdrr-bench-aaa", "sdrr-bench-bbb"]);
  assert.equal(r.scratch.length, 2);
  assert.ok(!existsSync(join(tmp, "scratch", "old1")));
  assert.ok(logged.some((l) => /removed leftovers from an earlier run: 2 container/.test(l)));
  // Nothing to do: silent, and Docker being unavailable isn't an error.
  calls = []; logged = [];
  fakeSh([["docker ps", { code: 1 }]]);
  assert.deepEqual(core.sweepLeftovers(cfg), { containers: [], scratch: [] });
  assert.equal(logged.length, 0);
});

test("4: sweepLeftovers removes a real leftover container by name (real Docker)", { timeout: 120_000 }, (t) => {
  if (!dockerReady()) return t.skip(`docker or ${image} not available`);
  const name = `${core.CONTAINER_PREFIX}sweep-${randomBytes(4).toString("hex")}`;
  try {
    // Created but never started: what a run that died half-way leaves behind.
    const r = spawnSync("docker", ["create", "--name", name, "--pull", "never", "--network", "none", image, "true"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const swept = core.sweepLeftovers(cfgWith());
    assert.ok(swept.containers.includes(name), JSON.stringify(swept));
    const still = spawnSync("docker", ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"], { encoding: "utf8" });
    assert.equal(still.stdout.trim(), "");
  } finally {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  }
});

test("4: removeScratch never throws (it runs in finally blocks) and says how to clean up", () => {
  const p = join(tmp, "scratch", "x");
  mkdirSync(p, { recursive: true });
  assert.equal(core.removeScratch(p), true);
  assert.ok(!existsSync(p));
  assert.equal(core.removeScratch(join(tmp, "never-existed")), true); // force: nothing to do
});

// ------------------------------------------------------------------ 5. weakened nft rules

test("5: nftProblems refuses weakened tables, not only missing rules", () => {
  const cfg = cfgWith();
  assert.deepEqual(core.nftProblems(NFT, cfg), []);
  assert.deepEqual(core.nftProblems(NFT.replace(/packets 0 bytes 0/g, "packets 812 bytes 99021"), cfg), []); // live counters are fine
  const cases: Array<[string, string, RegExp]> = [
    ["extra resolver", NFT.replace("elements = { 1.1.1.2, 9.9.9.9 }", "elements = { 1.1.1.2, 8.8.8.8, 9.9.9.9 }"),
      /resolvers4 has 8\.8\.8\.8, which isn't in config 'dns'/],
    ["accept before the drops", NFT.replace("policy accept;\n\t\tiifname", "policy accept;\n\t\tiifname \"sdrr-bench\" accept\n\t\tiifname"),
      /chain forward has a 'accept' statement/],
    ["blocked-ranges drop narrowed to tcp dport 9",
      NFT.replace('iifname "sdrr-bench" ip daddr @blocked4 counter', 'iifname "sdrr-bench" ip daddr @blocked4 tcp dport 9 counter'),
      /missing blocked ranges drop/],
    ["jump", NFT.replace("policy accept;\n\t\tiifname", "policy accept;\n\t\tjump elsewhere\n\t\tiifname"), /chain forward has a 'jump' statement/],
    ["goto", NFT.replace("policy accept;\n\t\tiifname", "policy accept;\n\t\tgoto elsewhere\n\t\tiifname"), /'goto' statement/],
    ["return in input", NFT.replace('hook input priority filter - 10; policy accept;\n', 'hook input priority filter - 10; policy accept;\n\t\treturn\n'),
      /chain input has a 'return' statement/],
    ["extra harmless-looking rule", NFT.replace("policy accept;\n\t\tiifname", "policy accept;\n\t\tip daddr 1.2.3.4 counter packets 0 bytes 0\n\t\tiifname"),
      /chain forward has an unexpected rule/],
    ["drop rule turned into accept", NFT.replace('iifname "sdrr-bench" counter packets 0 bytes 0 drop', 'iifname "sdrr-bench" counter packets 0 bytes 0 accept'),
      /missing job-to-host drop/],
  ];
  for (const [what, text, want] of cases) {
    const problems = core.nftProblems(text, cfg);
    assert.ok(problems.some((p) => want.test(p)), `${what}: ${JSON.stringify(problems)}`);
  }
});

test("5: isolationState refuses a weakened loaded table", () => {
  core.deps.isRoot = () => true;
  fakeSh([["nft list", { stdout: NFT.replace("policy accept;\n\t\tiifname", "policy accept;\n\t\tiifname \"sdrr-bench\" accept\n\t\tiifname") }]]);
  assert.throws(() => core.isolationState(cfgWith()), (e: unknown) => e instanceof Exit && /'accept' statement/.test((e as Error).message));
});

test("5: nftSetElements parses multi-line element lists", () => {
  assert.deepEqual(core.nftSetElements(core.nftBlocks(NFT)["set resolvers4"]), ["1.1.1.2", "9.9.9.9"]);
  assert.equal(core.nftSetElements(core.nftBlocks(NFT)["set blocked4"]).length, 11);
  assert.deepEqual(core.nftSetElements("set x {\n type ipv4_addr\n}"), []);
});

// ------------------------------------------------------------------ 6. job.log copy

function scratchWithLog(content: string | Buffer, mode = 0o644): string {
  const scratch = join(tmp, "scratch", "s");
  mkdirSync(join(scratch, "work", "out"), { recursive: true });
  const f = join(scratch, "work", "out", "job.log");
  writeFileSync(f, content);
  chmodSync(f, mode);
  return scratch;
}

test("6: copyJobLog never carries mode bits over (setuid, exec): the copy is a plain 0644 file", () => {
  const scratch = scratchWithLog("hello\n", 0o4755);
  const dest = join(tmp, "out.log");
  assert.equal(core.copyJobLog(scratch, dest), 6);
  assert.equal(readFileSync(dest, "utf8"), "hello\n");
  assert.equal(statSync(dest).mode & 0o7777, 0o644);
});

test("6: copyJobLog caps the size and says so", () => {
  const scratch = scratchWithLog("x".repeat(100));
  const dest = join(tmp, "out.log");
  assert.equal(core.copyJobLog(scratch, dest, 10), 10);
  assert.match(readFileSync(dest, "utf8"), /^x{10}\n\[sdrr-bench: job\.log truncated: kept the first 10 of 100 bytes\]\n$/);
});

test("6: copyJobLog refuses a symlinked job.log and never overwrites an existing file", () => {
  const scratch = join(tmp, "scratch", "s");
  mkdirSync(join(scratch, "work", "out"), { recursive: true });
  writeFileSync(join(tmp, "host-secret"), "SECRET");
  symlinkSync(join(tmp, "host-secret"), join(scratch, "work", "out", "job.log"));
  const dest = join(tmp, "out.log");
  assert.equal(core.copyJobLog(scratch, dest), null);
  assert.ok(!existsSync(dest));
  const real = scratchWithLog("new");
  writeFileSync(dest, "keep");
  assert.equal(core.copyJobLog(real, dest), null); // O_EXCL
  assert.equal(readFileSync(dest, "utf8"), "keep");
});

// ------------------------------------------------------------------ notes: extra repeats, metrics

const prof = { profile_id: "p" };
const args = (o: Partial<cli.Args> = {}): cli.Args => ({ config: "", session: "s", cmd: "run", ...o });

test("notes: extra repeats run with the W6 clearance of the same invocation; a failing W6 withdraws it", async () => {
  const cfg = cfgWith();
  const ran: string[] = [];
  cli.cellRunners.steps = async (_c, rt, st, w) => { ran.push(`${rt}/${w}/${st}`); return { status: "ok", total_s: 3, phases: {} }; };
  cli.cellRunners.selftest = async (_c, rt) => { ran.push(`${rt}/W6`); return { status: "ok", total_s: 1, selftest: { checks: [{ check: "tcp:router", outcome: "fail" }] } }; };
  cli.cellRunners.linkMbps = () => null;
  // Extra cells only (no W6 among them), cleared by the main pass:
  const cleared = await cli.runCells(cfg, args(), [["gvisor", "C1", "W1", 4]], prof, "none", "gw", null, new Set(["gvisor"]));
  assert.deepEqual(ran, ["gvisor/W1/C1"]);
  assert.ok(cleared.has("gvisor"));
  // Not cleared earlier: still skipped (the gate isn't loosened).
  ran.length = 0;
  await cli.runCells(cfg, args(), [["gvisor", "C1", "W1", 5]], prof, "none", "gw", null);
  assert.deepEqual(ran, []);
  // A W6 that fails now withdraws an earlier clearance.
  ran.length = 0;
  const after = await cli.runCells(cfg, args(), [["gvisor", "-", "W6", 1], ["gvisor", "C1", "W1", 6]], prof, "none", "gw", null, new Set(["gvisor"]));
  assert.deepEqual(ran, ["gvisor/W6"]);
  assert.ok(!after.has("gvisor"));
});

test("notes: metrics files: plain names only, at most 64 read", () => {
  const scratch = join(tmp, "scratch", "m");
  const mdir = join(scratch, "work", "out", "metrics");
  mkdirSync(mdir, { recursive: true });
  const fio = JSON.stringify({ jobs: [{ read: { iops: 1, bw: 1024 }, write: { iops: 1, bw: 1024 } }] });
  for (let i = 0; i < 70; i++) writeFileSync(join(mdir, `f${String(i).padStart(2, "0")}.json`), fio);
  for (const bad of ["bad name.json", `e${"\x1b"}[31m.json`, `${"n".repeat(65)}`]) writeFileSync(join(mdir, bad), fio);
  const m = core.readMetrics(scratch);
  assert.equal(Object.keys(m).length, core.METRICS_MAX_FILES);
  assert.ok(Object.keys(m).every((k) => core.METRICS_NAME_RE.test(k)));
  assert.ok(logged.some((l) => /ignored 3 metrics file\(s\) with unexpected names/.test(l)));
  assert.ok(logged.some((l) => /70 metrics files; reading only the first 64/.test(l)));
  assert.deepEqual(core.readMetrics(join(tmp, "nothing")), {});
});

test("notes: readScratchJson refuses a file over the cap from its size, before reading it", () => {
  const scratch = join(tmp, "scratch", "r");
  mkdirSync(join(scratch, "work", "out"), { recursive: true });
  writeFileSync(join(scratch, "work", "out", "big.json"), JSON.stringify({ x: "y".repeat(200) }));
  assert.equal(core.readScratchJson(scratch, "work/out/big.json", 100), null);
  assert.ok(logged.some((l) => /over 100 bytes/.test(l)));
  // The buffer is sized from fstat, not the 8 MiB cap: a job creating many
  // small files can't make the harness allocate 8 MiB for each.
  const realAlloc = Buffer.alloc;
  const sizes: number[] = [];
  Buffer.alloc = ((n: number, ...rest: unknown[]) => { sizes.push(n); return (realAlloc as any)(n, ...rest); }) as typeof Buffer.alloc;
  try {
    assert.deepEqual(core.readScratchJson(scratch, "work/out/big.json"), { x: "y".repeat(200) });
  } finally {
    Buffer.alloc = realAlloc;
  }
  assert.ok(sizes.length > 0 && Math.max(...sizes) < 4096, `allocated ${JSON.stringify(sizes)}`);
});
