/**
 * Tests for bench/bench.ts: argument handling, the W6 gate, and runCells'
 * gate/skip/resume logic driven by a fake cell runner (no Docker, no root).
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cli from "../bench.ts";
import * as core from "../lib/core.ts";
import { Exit, logSink } from "../lib/util.ts";

const D = { config: "/c.json", session: "2026-11-19" };
const NFT = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "nft-list-v2.txt"), "utf8");

// ------------------------------------------------------------------ arguments

test("parseArgs: global options go before the subcommand", () => {
  assert.deepEqual(cli.parseArgs(["summarize"], D), { config: "/c.json", session: "2026-11-19", cmd: "summarize" });
  const a = cli.parseArgs(["--config", "/x.json", "--session=dev-a", "summarize", "--out", "/tmp/o.md"], D);
  assert.equal(a.config, "/x.json");
  assert.equal(a.session, "dev-a");
  assert.equal(a.out, "/tmp/o.md");
  assert.throws(() => cli.parseArgs(["summarize", "--session", "x"], D), /unrecognized arguments: --session/);
});

test("parseArgs: run options, lists, ints and choices", () => {
  const a = cli.parseArgs(["run", "--runtimes", "gvisor", "kata-qemu", "--repeats", "5", "--cache", "C1", "C2", "--rerun-failed", "--no-extra"], D);
  assert.deepEqual(a.runtimes, ["gvisor", "kata-qemu"]);
  assert.equal(a.repeats, 5);
  assert.deepEqual(a.cache, ["C1", "C2"]);
  assert.equal(a.rerunFailed, true);
  assert.equal(a.rerun, undefined);
  assert.equal(a.noExtra, true);
  assert.equal(a.orderSeed, 20261118);
  assert.deepEqual(cli.parseArgs(["run", "--workloads"], D).workloads, []); // nargs="*"
  assert.throws(() => cli.parseArgs(["run", "--cache", "C9"], D), /invalid choice: 'C9'/);
  assert.throws(() => cli.parseArgs(["run", "--repeats", "x"], D), /invalid int value/);
  assert.throws(() => cli.parseArgs(["run", "--repeats"], D), /expected one argument/);
  assert.throws(() => cli.parseArgs(["selftest", "--workloads", "W1"], D), /unrecognized/); // not a selftest option
  assert.equal(cli.parseArgs(["selftest", "--allow-unisolated", "--order-seed", "7"], D).orderSeed, 7);
});

test("parseArgs: positionals, unknown commands, help", () => {
  assert.equal(cli.parseArgs(["isolate", "apply"], D).action, "apply");
  assert.throws(() => cli.parseArgs(["isolate"], D), /choose from 'apply', 'check'/);
  assert.throws(() => cli.parseArgs(["isolate", "flush"], D), /choose from/);
  assert.deepEqual(cli.parseArgs(["seed", "W1", "W2", "--allow-unisolated"], D).workloads, ["W1", "W2"]);
  assert.throws(() => cli.parseArgs(["seed"], D), /required: workloads/);
  assert.throws(() => cli.parseArgs(["profile", "extra"], D), /unrecognized arguments: extra/);
  assert.throws(() => cli.parseArgs(["nuke"], D), /invalid choice: 'nuke'/);
  assert.throws(() => cli.parseArgs([], D), /required: cmd/);
  assert.throws(() => cli.parseArgs(["--help"], D), /help/);
  assert.equal(cli.parseArgs(["profile", "--no-fio"], D).noFio, true);
  assert.equal(cli.parseArgs(["prepare", "--skip-images", "--skip-repos"], D).skipRepos, true);
});

test("main: exit codes for usage errors, help and a real summarize", async (t) => {
  const err: string[] = [], out: string[] = [];
  t.mock.method(process.stderr, "write", (s: string) => { err.push(s); return true; });
  const realLog = console.log;
  console.log = (s: string) => { out.push(s); };
  try {
    assert.equal(await cli.main(["nuke"]), 2);
    assert.match(err.join(""), /bench\.ts: error: invalid choice/);
    assert.equal(await cli.main(["--help"]), 0);
    assert.match(out.join(""), /Subcommands, in the order you normally run them/);
    assert.equal(await cli.main(["--config", "/nonexistent/c.json", "summarize"]).catch(() => "threw"), "threw"); // unreadable config is a crash, not a silent pass
  } finally {
    console.log = realLog;
    t.mock.restoreAll();
  }
});

// ------------------------------------------------------------------ the W6 gate

const res = (...fails: string[]) => ({ status: "ok", selftest: { checks: [{ check: "tcp:router", outcome: "pass" }, ...fails.map((c) => ({ check: c, outcome: "fail" }))] } });

test("w6GateOk", () => {
  assert.equal(cli.w6GateOk(res(), "gvisor", ["runc"]), true);
  assert.equal(cli.w6GateOk(res("tcp:router"), "gvisor", ["runc"]), false);
  assert.equal(cli.w6GateOk(res("kernel_identity"), "runc", ["runc"]), true); // runc shares the host kernel by design
  assert.equal(cli.w6GateOk(res("kernel_identity", "arp_table"), "runc", ["runc"]), false);
  assert.equal(cli.w6GateOk(res("kernel_identity"), "gvisor", ["runc"]), false);
  assert.equal(cli.w6GateOk({ status: "failed", selftest: null }, "gvisor", ["runc"]), false);
  assert.equal(cli.w6GateOk({ status: "ok", selftest: { checks: [] } }, "gvisor", ["runc"]), false); // no checks proves nothing
});

test("requireIsolation (non-root): --allow-unisolated only in dev sessions", () => {
  const realRoot = core.deps.isRoot;
  core.deps.isRoot = () => false;
  const realLog = logSink.write;
  logSink.write = () => {};
  try {
    assert.equal(cli.requireIsolation({}, true, "dev-laptop"), "none");
    assert.equal(cli.requireIsolation({}, true, "wsl-dev"), "none");
    assert.throws(() => cli.requireIsolation({}, true, "2026-11-19"), (e: unknown) => e instanceof Exit && /local development only/.test((e as Error).message));
    assert.throws(() => cli.requireIsolation({}, false, "dev-laptop"), /isolation rules are not loaded/);
    assert.equal(cli.isDevSession("dev-x"), true);
    assert.equal(cli.isDevSession("developer"), false);
  } finally {
    core.deps.isRoot = realRoot;
    logSink.write = realLog;
  }
});

// ------------------------------------------------------------------ runCells with a fake runner

let dir: string;
let ran: string[];
const realRunners = { ...cli.cellRunners };
const realDeps = { ...core.deps };
let nftChecks = 0;
const realLog = logSink.write;
let logs: string[];

function cfg(): core.Cfg {
  return {
    results_dir: join(dir, "results"), dns: ["9.9.9.9", "1.1.1.2"], network: { bridge: "sdrr-bench" },
    runtimes: { runc: { docker_runtime: "runc", reference_only: true }, gvisor: { docker_runtime: "runsc" }, kata: { docker_runtime: "kata-qemu" } },
    repos: {},
    workloads: { W1: { kind: "steps" }, W5: { kind: "startup" }, W6: { kind: "selftest" } },
  };
}
const args = (o: Partial<cli.Args> = {}): cli.Args => ({ config: "", session: "s", cmd: "run", ...o });
const prof = { profile_id: "p" };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sdrr-cli-"));
  ran = [];
  logs = [];
  logSink.write = (s) => { logs.push(s); };
  // Behind a valid, loaded ruleset (faked: root + the real `nft list` output).
  nftChecks = 0;
  core.deps.isRoot = () => true;
  core.deps.sh = (cmd) => { if (cmd[0] === "nft") nftChecks++; return { code: 0, stdout: cmd[0] === "nft" ? NFT : "", stderr: "" }; };
  // The fake: W6 fails for "kata", passes for the rest (runc fails only kernel_identity).
  cli.cellRunners.selftest = async (_c, rt) => {
    ran.push(`${rt}/W6`);
    if (rt === "kata") return { ...res("tcp:router"), total_s: 1, passed: false };
    return { ...(rt === "runc" ? res("kernel_identity") : res()), total_s: 1, passed: rt !== "runc" };
  };
  cli.cellRunners.startup = async (_c, rt, w) => { ran.push(`${rt}/${w}`); return { status: "ok", total_s: 2, phases: {} }; };
  cli.cellRunners.steps = async (_c, rt, st, w) => {
    ran.push(`${rt}/${w}/${st}`);
    if (st === "C1") throw new core.MissingInput("no seed");
    return { status: "ok", total_s: 3, phases: {} };
  };
  cli.cellRunners.linkMbps = () => 100;
  cli.cellRunners.now = () => "2026-11-19T00:00:00";
});
afterEach(() => {
  Object.assign(cli.cellRunners, realRunners);
  Object.assign(core.deps, realDeps);
  logSink.write = realLog;
  rmSync(dir, { recursive: true, force: true });
});

const cells: core.Cell[] = [
  ["runc", "-", "W6", 1], ["gvisor", "-", "W6", 1], ["kata", "-", "W6", 1],
  ["kata", "C0", "W1", 1], ["gvisor", "C0", "W1", 1], ["runc", "-", "W5", 1], ["kata", "-", "W5", 1],
];

test("runCells: a runtime whose W6 failed runs no workloads; the others run", async () => {
  const cleared = await cli.runCells(cfg(), args(), cells, prof, "nft", "gw", null).catch((e) => { throw e; });
  assert.deepEqual([...cleared].sort(), ["gvisor", "runc"]);
  assert.deepEqual(ran, ["runc/W6", "gvisor/W6", "kata/W6", "gvisor/W1/C0", "runc/W5"]);
  assert.ok(logs.some((l) => /W6 FAILED for kata \(tcp:router\)/.test(l)));
  assert.ok(logs.some((l) => /skipping every kata workload/.test(l)));
  assert.equal(logs.filter((l) => /skipping every kata workload/.test(l)).length, 1); // said once, not per cell
  // Result files: written for what ran, with the base fields.
  const r = JSON.parse(readFileSync(core.resultPath(cfg(), "s", "p", "gvisor", "C0", "W1", 1), "utf8"));
  assert.equal(r.schema, 1);
  assert.equal(r.isolation, "nft");
  assert.equal(nftChecks, ran.length); // the rules are re-checked before every cell that runs
  assert.equal(r.workload, "W1");
  assert.equal(r.link_mbps, 100);
  assert.deepEqual(r.reference_runtimes, ["runc"]);
  assert.ok(!existsSync(core.resultPath(cfg(), "s", "p", "kata", "C0", "W1", 1)));
});

test("runCells: no W6 in this invocation means no workloads at all", async () => {
  await cli.runCells(cfg(), args(), [["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  assert.deepEqual(ran, []);
});

test("runCells: W6 always re-runs; finished workload results are skipped unless asked", async () => {
  const c = cfg();
  await cli.runCells(c, args(), [["gvisor", "-", "W6", 1], ["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  ran = [];
  await cli.runCells(c, args(), [["gvisor", "-", "W6", 1], ["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  assert.deepEqual(ran, ["gvisor/W6"]); // the W6 ran again; W1 was already ok
  ran = [];
  await cli.runCells(c, args({ rerun: true }), [["gvisor", "-", "W6", 1], ["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  assert.deepEqual(ran, ["gvisor/W6", "gvisor/W1/C0"]);
});

test("runCells: failed results are re-run only with --rerun-failed", async () => {
  const c = cfg();
  const p = core.resultPath(c, "s", "p", "gvisor", "C0", "W1", 1);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify({ status: "failed" }));
  await cli.runCells(c, args(), [["gvisor", "-", "W6", 1], ["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  assert.deepEqual(ran, ["gvisor/W6"]);
  ran = [];
  await cli.runCells(c, args({ rerunFailed: true }), [["gvisor", "-", "W6", 1], ["gvisor", "C0", "W1", 1]], prof, "nft", "gw", null);
  assert.deepEqual(ran, ["gvisor/W6", "gvisor/W1/C0"]);
});

test("runCells: a missing seed skips the cell (no result written)", async () => {
  await cli.runCells(cfg(), args(), [["gvisor", "-", "W6", 1], ["gvisor", "C1", "W1", 1]], prof, "nft", "gw", null);
  assert.ok(logs.some((l) => /skipped: no seed/.test(l)));
  assert.ok(!existsSync(core.resultPath(cfg(), "s", "p", "gvisor", "C1", "W1", 1)));
});

test("runCells: stops (fail closed) if the isolation rules disappear mid-run", async () => {
  const realRoot = core.deps.isRoot;
  core.deps.isRoot = () => false; // isolationState() is then null, i.e. "rules gone"
  try {
    await assert.rejects(cli.runCells(cfg(), args(), [["gvisor", "-", "W6", 1]], prof, "nft", "gw", null),
      (e: unknown) => e instanceof Exit && /disappeared mid-run/.test((e as Error).message));
    assert.deepEqual(ran, []);
    // With isolation "none" (a dev session) there's nothing to lose, so it runs.
    await cli.runCells(cfg(), args(), [["gvisor", "-", "W6", 1]], prof, "none", "gw", null);
    assert.deepEqual(ran, ["gvisor/W6"]);
  } finally {
    core.deps.isRoot = realRoot;
  }
});

test("noisyExtraCells: extra runs only for noisy groups with enough base runs", () => {
  const r = (rt: string, wl: string, t: number, extra: Record<string, unknown> = {}) => ({ runtime: rt, cache_state: "C2", workload: wl, total_s: t, status: "ok", profile_id: "p", ...extra });
  const rs = [r("gvisor", "W1", 100), r("gvisor", "W1", 100), r("gvisor", "W1", 130), // spread 0.3: noisy
    r("kata", "W1", 100), r("kata", "W1", 101), r("kata", "W1", 102), //                  quiet
    r("runc", "W1", 100), r("runc", "W1", 200), //                                         too few runs
    r("gvisor", "W6", 1), r("gvisor", "W1", 900, { profile_id: "other" }), r("gvisor", "W1", 900, { status: "failed" })];
  assert.deepEqual(cli.noisyExtraCells(rs, "p", 3, 0.1, 2), [["gvisor", "C2", "W1", 4], ["gvisor", "C2", "W1", 5]]);
});

test("UsageError is what parseArgs throws", () => {
  assert.throws(() => cli.parseArgs(["nuke"], D), cli.UsageError);
});

test("loadProfile: reuses workdir/profile.json and copies it into the session", async () => {
  const c = { ...cfg(), workdir: join(dir, "work") };
  mkdirSync(c.workdir, { recursive: true });
  writeFileSync(join(c.workdir, "profile.json"), JSON.stringify({ profile_id: "abc123", cpu: {} }));
  const p = await cli.loadProfile(c, "sess");
  assert.equal(p.profile_id, "abc123");
  assert.deepEqual(JSON.parse(readFileSync(join(c.results_dir, "sess", "abc123", "profile.json"), "utf8")), { profile_id: "abc123", cpu: {} });
});
