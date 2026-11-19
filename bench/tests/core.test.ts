/**
 * Tests for bench/lib/core.ts.
 *
 * Docker and root are faked through core.deps / core.runDeps, so these run
 * anywhere. Two tests use the real machine and skip themselves when they
 * can't: loading the real ruleset in a throwaway user+network namespace, and
 * reading /etc/passwd.
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../lib/core.ts";
import { Exit, logSink, TimeoutExpired, type ShResult } from "../lib/util.ts";

const BENCH = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NFT_FILE = join(BENCH, "isolation", "sdrr-bench.nft");
const NFT_FIXTURE = readFileSync(join(BENCH, "tests", "fixtures", "nft-list-v2.txt"), "utf8");
const CFG = { network: { name: "sdrr-bench", bridge: "sdrr-bench", subnet: "10.213.13.0/24" }, dns: ["9.9.9.9", "1.1.1.2"] };

// ------------------------------------------------------------------ fakes

const realDeps = { ...core.deps };
const realRunDeps = { ...core.runDeps };
const realLog = logSink.write;
let logged: string[] = [];
type Call = string[];
let calls: Call[] = [];

/** Fake `sh`: records every command and answers from `script` (first matching prefix wins). */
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

let tmpRoot: string;
beforeEach(() => {
  calls = [];
  logged = [];
  logSink.write = (s) => { logged.push(s); }; // keep log lines out of the test report
  // Never touch the real LAN from a unit test.
  core.runDeps.lanTargets = () => ({ targets: [["router", "192.0.2.1"]], dev: null, gw: "192.0.2.1", src: null });
  core.runDeps.hostControlPorts = async () => [80];
  tmpRoot = mkdtempSync(join(tmpdir(), "sdrr-core-"));
});
afterEach(() => {
  Object.assign(core.deps, realDeps);
  Object.assign(core.runDeps, realRunDeps);
  logSink.write = realLog;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function cfgWith(extra: Record<string, unknown> = {}): core.Cfg {
  return {
    ...CFG, workdir: tmpRoot, results_dir: join(tmpRoot, "results"),
    job: { memory: "2.0g", cpus: "2", pids_limit: 4096, user: "61000:61000" },
    runtimes: { runc: { docker_runtime: "runc", reference_only: true }, gvisor: { docker_runtime: "runsc" } },
    images: { base: { tag: "sdrr-bench/base:1" }, runner: { pull: "ghcr.io/actions/actions-runner:x" } },
    repos: { r: { url: "https://example.invalid/r.git", commit: "a".repeat(40) } },
    workloads: {
      W1: { kind: "steps", image: "base", repo: "r", steps: [], cache: { C1: ["/work/home/.cache"], C2: ["/work/home/.cache"] } },
      W5: { kind: "startup", image: "runner", user: "61001:61001", runner_cmd: "/home/runner/bin/Runner.Listener" },
      W6: { kind: "selftest", image: "base" },
    },
    ...extra,
  };
}

// ------------------------------------------------------------------ matrix

test("cache states per workload", () => {
  const w = { W1: { cache: { C1: [], C2: [] } }, W3: {}, W4: { cache: { C1: [] } } };
  assert.deepEqual(core.cacheStatesFor(w.W1, ["C0", "C1", "C2"]), ["C0", "C1", "C2"]);
  assert.deepEqual(core.cacheStatesFor(w.W4, ["C0", "C1", "C2"]), ["C0", "C1"]);
  assert.deepEqual(core.cacheStatesFor(w.W3, ["C0", "C1", "C2"]), ["-"]);
});

test("selftests first, deterministic shuffle", () => {
  const cfg = { workloads: { W1: { kind: "steps", cache: { C1: [], C2: [] } }, W3: { kind: "steps" }, W6: { kind: "selftest" } } };
  const cells = core.buildCells(cfg, ["runc", "gvisor"], ["W1", "W3", "W6"], ["C0", "C1", "C2"], 3, 42);
  assert.deepEqual(cells.slice(0, 2).map((c) => c[2]), ["W6", "W6"]);
  assert.ok(!cells.slice(2).some((c) => c[2] === "W6"));
  assert.equal(cells.length, 2 + 2 * (3 * 3 + 3));
  assert.deepEqual(cells, core.buildCells(cfg, ["runc", "gvisor"], ["W1", "W3", "W6"], ["C0", "C1", "C2"], 3, 42));
  assert.notDeepEqual(cells, core.buildCells(cfg, ["runc", "gvisor"], ["W1", "W3", "W6"], ["C0", "C1", "C2"], 3, 7));
  const r = core.seededRandom(1);
  const v = Array.from({ length: 100 }, r);
  assert.ok(v.every((x) => x >= 0 && x < 1));
});

test("spread and result path", () => {
  assert.ok(Math.abs(core.spread([100, 105, 110]) - 0.1 / 1.05) < 1e-3);
  assert.equal(core.spread([5]), 0);
  assert.equal(core.spread([0, 0]), 0);
  assert.equal(core.resultPath({ results_dir: "/r" }, "s", "p", "runc", "C0", "W1", 2), "/r/s/p/runc/C0/W1-2.json");
});

// ------------------------------------------------------------------ nftables

function liveNftList(): string | null {
  const r = spawnSync("unshare", ["-rn", "sh", "-c", `nft -f '${NFT_FILE}' && nft list table inet sdrr_bench`], { encoding: "utf8", timeout: 30_000 });
  return r.status === 0 ? r.stdout : null;
}

test("the real ruleset loads (throwaway namespace) and passes the structural check", (t) => {
  const live = liveNftList();
  if (live === null) return t.skip("can't load nft rules in a throwaway namespace here");
  assert.ok(live.includes(core.NFT_MARKER));
  assert.deepEqual(core.nftProblems(live, CFG), []);
  // The committed fixture is the same listing, so the fixture-based tests below stay honest.
  assert.equal(live.replace(/packets \d+ bytes \d+/g, ""), NFT_FIXTURE.replace(/packets \d+ bytes \d+/g, ""));
});

test("nft check: refuses another bridge name, a missing range, rule or resolver", () => {
  assert.deepEqual(core.nftProblems(NFT_FIXTURE, CFG), []);
  const other = core.nftProblems(NFT_FIXTURE, { ...CFG, network: { ...CFG.network, bridge: "sdrr-other" } });
  assert.ok(other.length && other.every((p) => p.includes("sdrr-other")), String(other));
  assert.ok(core.nftProblems(NFT_FIXTURE.replace("100.64.0.0/10, ", ""), CFG).includes("blocked4 lacks 100.64.0.0/10"));
  const noRule = NFT_FIXTURE.split("\n").filter((l) => !l.includes('oifname "sdrr-bench" ip saddr')).join("\n");
  assert.deepEqual(core.nftProblems(noRule, CFG), ["missing inbound-from-private drop for bridge 'sdrr-bench'"]);
  assert.deepEqual(core.nftProblems(NFT_FIXTURE, { ...CFG, dns: ["9.9.9.9", "8.8.4.4"] }),
    ["resolvers4 lacks 8.8.4.4 (config 'dns')", "resolvers4 has 1.1.1.2, which isn't in config 'dns'"]);
  assert.ok(core.nftProblems("", CFG).length > 10); // nothing loaded: everything missing
});

test("nft blocks parser and the blocked list matches the .nft file", () => {
  const b = core.nftBlocks(NFT_FIXTURE);
  assert.deepEqual(Object.keys(b).sort(), ["chain forward", "chain input", "set blocked4", "set resolvers4"]);
  assert.ok(b["set blocked4"].includes("240.0.0.0/4"));
  const text = readFileSync(NFT_FILE, "utf8");
  for (const cidr of core.NFT_BLOCKED4) assert.ok(text.includes(cidr), cidr);
});

test("isolationState: non-root is never 'nft'; root needs the right table", () => {
  core.deps.isRoot = () => false;
  fakeSh([["nft list", { stdout: NFT_FIXTURE }]]);
  assert.equal(core.isolationState(CFG), null);
  assert.equal(calls.length, 0); // doesn't even ask nft

  core.deps.isRoot = () => true;
  assert.equal(core.isolationState(CFG), "nft");
  fakeSh([["nft list", { code: 1 }]]);
  assert.equal(core.isolationState(CFG), null);
  fakeSh([["nft list", { stdout: NFT_FIXTURE.replace("sdrr-bench v2", "sdrr-bench v1") }]]);
  assert.equal(core.isolationState(CFG), null); // an old ruleset counts as not loaded
  fakeSh([["nft list", { stdout: NFT_FIXTURE.replace("240.0.0.0/4", "") }]]);
  assert.throws(() => core.isolationState(CFG), (e: unknown) => e instanceof Exit && /blocked4 lacks 240/.test((e as Error).message));
});

test("applyIsolation needs root", () => {
  core.deps.isRoot = () => false;
  assert.throws(() => core.applyIsolation(), Exit);
  core.deps.isRoot = () => true;
  fakeSh([]);
  core.applyIsolation();
  assert.deepEqual(calls[0], ["nft", "-f", NFT_FILE]);
});

// ------------------------------------------------------------------ docker network

const GOOD_NET = {
  Options: { "com.docker.network.bridge.enable_icc": "false", "com.docker.network.bridge.name": "sdrr-bench" },
  EnableIPv6: false, IPAM: { Config: [{ Subnet: "10.213.13.0/24", Gateway: "10.213.13.1" }] },
};

test("networkProblems", () => {
  assert.deepEqual(core.networkProblems(GOOD_NET, CFG.network), []);
  const bad = { Options: { "com.docker.network.bridge.name": "sdrr-bench" }, EnableIPv6: true, IPAM: { Config: [{ Subnet: "172.30.0.0/16" }] } };
  assert.equal(core.networkProblems(bad, CFG.network).length, 3);
  assert.equal(core.networkProblems({}, CFG.network).length, 2); // ICC unknown + no subnet
});

test("ensureNetwork: creates when missing, returns the gateway, refuses unsafe networks", () => {
  let created = false;
  fakeSh([
    ["docker network inspect", () => created ? { code: 0, stdout: JSON.stringify([GOOD_NET]), stderr: "" } : { code: 1, stdout: "", stderr: "" }],
    ["docker network create", () => { created = true; return { code: 0, stdout: "", stderr: "" }; }],
  ]);
  assert.equal(core.ensureNetwork(cfgWith()), "10.213.13.1");
  const create = calls.find((c) => c[1] === "network" && c[2] === "create")!;
  assert.ok(create.includes("com.docker.network.bridge.enable_icc=false"));
  assert.ok(create.includes("com.docker.network.bridge.name=sdrr-bench"));

  fakeSh([["docker network inspect", { stdout: JSON.stringify([{ ...GOOD_NET, Options: { ...GOOD_NET.Options, "com.docker.network.bridge.name": "br-x" } }]) }]]);
  assert.throws(() => core.ensureNetwork(cfgWith()), /uses bridge "br-x"/);
  fakeSh([["docker network inspect", { stdout: JSON.stringify([{ ...GOOD_NET, EnableIPv6: true }]) }]]);
  assert.throws(() => core.ensureNetwork(cfgWith()), (e: unknown) => e instanceof Exit && /not safe to use: IPv6 is enabled/.test((e as Error).message));
});

test("availableRuntimes keeps only what Docker has", () => {
  fakeSh([["docker info", { stdout: JSON.stringify({ runc: {}, "io.containerd.runc.v2": {} }) }]]);
  assert.deepEqual(core.availableRuntimes(cfgWith(), ["runc", "gvisor"]), ["runc"]);
});

// ------------------------------------------------------------------ config

test("loadConfig: defaults kind, makes results_dir absolute, refuses unknown repos", () => {
  const p = join(tmpRoot, "c.json");
  writeFileSync(p, JSON.stringify({ workdir: "/w", results_dir: "results", repos: {}, workloads: { W3: {}, W6: { kind: "selftest" } } }));
  const cfg = core.loadConfig(p);
  assert.equal(cfg.workloads.W3.kind, "steps");
  assert.equal(cfg.results_dir, join(core.BENCH_DIR, "results"));
  writeFileSync(p, JSON.stringify({ workdir: "/w", results_dir: "/abs", repos: {}, workloads: { W1: { repo: "nope" } } }));
  assert.throws(() => core.loadConfig(p), /unknown repo nope/);
});

test("expandUser: '~' is the invoking user's home, even under sudo", () => {
  const passwd = "root:x:0:0:root:/root:/bin/bash\nnico:x:1000:1000::/home/nico:/bin/bash\n";
  assert.equal(core.homeOf("nico", passwd), "/home/nico");
  assert.equal(core.homeOf("ghost", passwd), null);
  assert.equal(core.expandUser("/abs/path"), "/abs/path");
  const me = core.expandUser("~/x", {});
  assert.ok(me.endsWith("/x") && !me.startsWith("~"));
  const root = core.homeOf("root");
  if (root) assert.equal(core.expandUser("~/sdrr-bench", { SUDO_USER: "root" }), `${root}/sdrr-bench`);
});

// ------------------------------------------------------------------ job container

test("jobLimits: host RAM minus the reserve (at least 1 GiB), cpus from the host", () => {
  const cfg = { job: { memory: "auto", reserve_gib: 1.5, cpus: "auto" } };
  assert.deepEqual(core.jobLimits(cfg, 8 * 1024 * 1024, 4), ["6.5g", "4"]);
  assert.deepEqual(core.jobLimits(cfg, 2 * 1024 * 1024, 2), ["1.0g", "2"]); // floor at 1 GiB
  assert.deepEqual(core.jobLimits({ job: { memory: "3g", cpus: 1.5 } }, 0, 9), ["3g", "1.5"]);
  assert.deepEqual(core.jobLimits({ job: {} }, 7.7 * 1024 * 1024, 20), ["6.2g", "20"]);
});

test("parseUser", () => {
  assert.deepEqual(core.parseUser("61000:61000"), [61000, 61000]);
  assert.throws(() => core.parseUser("bench"), Exit);
  assert.throws(() => core.parseUser("1:2:3"), Exit);
});

test("dockerRunArgs: the hardened flags, and nothing that weakens them", () => {
  const cfg = cfgWith();
  const a = core.dockerRunArgs(cfg, "gvisor", "abc", "/s", "img", ["cmd"], {
    extraMounts: [["/seed.tar", "/seed/seed.tar.gz"]], env: { A: "1" }, rwMounts: [["/s/runner/_diag", "/home/runner/_diag"]],
  });
  const s = a.join(" ");
  for (const f of ["--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit 4096",
    "--memory 2.0g", "--memory-swap 2.0g", "--cpus 2", "--hostname sdrr-job", "--network sdrr-bench", "--runtime runsc",
    "--user 61000:61000", "-v /seed.tar:/seed/seed.tar.gz:ro", "--dns 9.9.9.9", "--dns 1.1.1.2", "-e A=1"]) {
    assert.ok(s.includes(f), f);
  }
  for (const bad of ["--privileged", "--net=host", "--network host", "docker.sock", "--cap-add", "--device"]) assert.ok(!s.includes(bad), bad);
  assert.ok(s.includes(`-v ${join(core.BENCH_DIR, "container")}:/bench:ro`));
  assert.ok(s.includes(`-v ${join(tmpRoot, "repos")}:/repos:ro`));
  assert.deepEqual(a.slice(-2), ["img", "cmd"]);
  assert.ok(core.dockerRunArgs(cfg, "runc", "x", "/s", "i", [], { user: "61001:61001" }).join(" ").includes("--user 61001:61001"));
});

test("makeScratch (non-root): fresh dirs, writable for the job uid, job/ not opened up", () => {
  core.deps.isRoot = () => false;
  const s = core.makeScratch(cfgWith(), "r1");
  for (const d of ["work", "work/home", "work/out", "work/out/metrics", "tmp"]) {
    assert.equal(statSync(join(s, d)).mode & 0o777, 0o777, d);
  }
  assert.notEqual(statSync(join(s, "job")).mode & 0o777, 0o777);
  assert.ok(core.live.scratch.has(s));
  core.removeScratch(s);
  assert.ok(!existsSync(s));
  assert.ok(!core.live.scratch.has(s));
});

test("stepsJob: job.json, repo, seeds and artifacts", () => {
  const cfg = cfgWith({ workloads: { ...cfgWith().workloads, W3: { kind: "steps", steps: [1], timeout_min: 0.5, artifacts_in: [{ from: "W1", name: "nm.tar", mount: "/seed/nm.tar" }] } } });
  const [job, mounts] = core.stepsJob(cfg, "W1", "C0");
  assert.deepEqual(job, { steps: [], env: {}, path_prepend: [], timeout_s: 3600, repo: { mirror: "/repos/r.git", commit: "a".repeat(40), dest: "/work/src" } });
  assert.deepEqual(mounts, []);
  assert.throws(() => core.stepsJob(cfg, "W1", "C1"), core.MissingInput);
  mkdirSync(join(tmpRoot, "seeds"));
  writeFileSync(join(tmpRoot, "seeds", "W1-C1.tar.zst"), "");
  const [j1, m1] = core.stepsJob(cfg, "W1", "C1");
  assert.equal(j1.seed, "/seed/seed.tar.zst");
  assert.deepEqual(m1, [[join(tmpRoot, "seeds", "W1-C1.tar.zst"), "/seed/seed.tar.zst"]]);
  assert.throws(() => core.stepsJob(cfg, "W3", "-"), core.MissingInput);
  writeFileSync(join(tmpRoot, "seeds", "W1-nm.tar"), "");
  assert.deepEqual(core.stepsJob(cfg, "W3", "-")[1], [[join(tmpRoot, "seeds", "W1-nm.tar"), "/seed/nm.tar"]]);
  assert.equal(core.stepsJob(cfg, "W3", "-")[0].timeout_s, 30);
  assert.equal(core.seedFile(cfg, "W1", "C2"), null);
  assert.equal(core.artifactFile(cfg, "W1", "nope"), null);
  assert.equal(core.imageRef(cfg, "base"), "sdrr-bench/base:1");
  assert.equal(core.imageRef(cfg, "runner"), "ghcr.io/actions/actions-runner:x");
});

// ------------------------------------------------------------------ job-written files

test("scratch reads: real files are read, planted symlinks are refused", (t) => {
  const s = join(tmpRoot, "scratch");
  const secret = join(tmpRoot, "host-secret");
  mkdirSync(join(s, "work", "out"), { recursive: true });
  mkdirSync(secret);
  writeFileSync(join(secret, "config.json"), '{"auths": {"ghcr.io": {"auth": "SECRET"}}}');
  

  writeFileSync(join(s, "work", "out", "phases.json"), '{"status": "ok"}');
  assert.deepEqual(core.readScratchJson(s, "work/out/phases.json"), { status: "ok" });

  symlinkSync(secret, join(s, "work", "out", "metrics"));
  assert.equal(core.scratchPath(s, "work/out/metrics", "dir"), null);
  assert.ok(logged.some((l) => /WARNING: work\/out\/metrics goes through a symlink/.test(l)), "a planted symlink is reported");
  assert.equal(core.readScratchJson(s, "work/out/metrics/config.json"), null);

  rmSync(join(s, "work", "out", "phases.json"));
  symlinkSync(join(secret, "config.json"), join(s, "work", "out", "phases.json"));
  assert.equal(core.readScratchJson(s, "work/out/phases.json"), null);

  symlinkSync(secret, join(s, "work", "home"));
  assert.equal(core.scratchPath(s, "/work/home/config.json", "any"), null);
  assert.equal(core.scratchPath(s, "work/../../host-secret", "dir"), null);
  assert.equal(core.scratchPath(s, "", "any"), null);

  // Kinds: a dir isn't a file and the other way round.
  mkdirSync(join(s, "work", "d"));
  assert.equal(core.scratchPath(s, "work/d", "file"), null);
  assert.equal(core.scratchPath(s, "work/d", "dir"), join(s, "work", "d"));
  assert.equal(core.scratchPath(s, "work/d", "any"), join(s, "work", "d"));
});

test("scratch JSON reads are capped", (t) => {
  const s = join(tmpRoot, "scratch2");
  mkdirSync(join(s, "out"), { recursive: true });
  writeFileSync(join(s, "out", "big.json"), JSON.stringify({ x: "y".repeat(2000) }));
  
  assert.equal(core.readScratchJson(s, "out/big.json", 100), null);
  assert.ok(core.readScratchJson(s, "out/big.json"));
  writeFileSync(join(s, "out", "bad.json"), "{not json");
  assert.equal(core.readScratchJson(s, "out/bad.json"), null);
});

test("metrics: only fio numbers survive", () => {
  assert.deepEqual(core.summarizeMetricFile({ auths: { x: "SECRET" } }), { ignored: "not a fio result" });
  assert.deepEqual(core.summarizeMetricFile(null), { ignored: "not a fio result" });
  assert.deepEqual(core.summarizeMetricFile({ jobs: [{ read: { iops: 10.4, bw: 2048 }, write: { iops: 5, bw: 1024 } }] }),
    { read_iops: 10, write_iops: 5, read_mibps: 2, write_mibps: 1 });
  assert.deepEqual(core.summarizeMetricFile({ jobs: [{ read: { iops: "x", bw: 1 }, write: { iops: 1, bw: 1 } }] }), { ignored: "not a fio result" });
});

test("writeResult is atomic (tmp + rename) and stamps the schema", () => {
  const p = join(tmpRoot, "results", "s", "p", "rt", "C0", "W1-1.json");
  core.writeResult(p, { a: 1, schema: 99 }, { status: "ok" });
  const data = JSON.parse(readFileSync(p, "utf8"));
  // Same merge order as Python ({"schema": SCHEMA, **base, **result}): later keys win.
  assert.equal(data.schema, 99);
  assert.equal(data.status, "ok");
  assert.deepEqual(readdirSync(dirname(p)), ["W1-1.json"]); // no .tmp left behind
  core.writeResult(p, { a: 2 }, {});
  assert.equal(JSON.parse(readFileSync(p, "utf8")).schema, core.SCHEMA);
  assert.equal(core.readJson(p).a, 2);
  assert.equal(core.readJson(join(tmpRoot, "nope.json")), null);
});

// ------------------------------------------------------------------ cleanup on every path

function dockerFakes(opts: { waitThrows?: boolean; waitTimeout?: boolean; execTimeout?: boolean } = {}) {
  fakeSh([
    ["docker run", { stdout: "cid123\n" }],
    ["docker inspect", { stdout: "0\n" }],
    ["docker logs", { stdout: "READY\n" }],
    ["docker exec", () => { if (opts.execTimeout) throw new TimeoutExpired("exec"); return { code: 0, stdout: "", stderr: "" }; }],
  ]);
  core.runDeps.dockerWait = async () => {
    if (opts.waitThrows) throw new Error("docker wait broke");
    return opts.waitTimeout ? "timeout" : 0;
  };
}
const NAME = "sdrr-bench-test0";
const RUN = ["docker", "run", "-d", "--name", NAME, "img", "true"];
const removed = (name = NAME) => calls.filter((c) => c.join(" ") === `docker rm -f ${name}`).length;
/** The --name of the (first) docker run the code under test issued. */
const runName = () => { const r = calls.find((c) => c[1] === "run")!; return r[r.indexOf("--name") + 1]; };

test("runContainer: normal exit, and the container is removed", async () => {
  dockerFakes();
  const [code, , metrics] = await core.runContainer(cfgWith(), RUN, 10, null);
  assert.equal(code, 0);
  assert.equal(metrics.container_log_tail, "READY\n");
  assert.equal(removed(), 1);
  assert.equal(core.live.containers.size, 0);
});

test("runContainer: timeout kills (exit 124) and still removes", async () => {
  dockerFakes({ waitTimeout: true });
  const [code] = await core.runContainer(cfgWith(), RUN, 10, null);
  assert.equal(code, 124);
  assert.ok(calls.some((c) => c.join(" ") === `docker kill ${NAME}`));
  assert.equal(removed(), 1);
});

test("runContainer: an error mid-run still removes the container", async () => {
  dockerFakes({ waitThrows: true });
  await assert.rejects(core.runContainer(cfgWith(), RUN, 10, null), /docker wait broke/);
  assert.equal(removed(), 1);
  assert.equal(core.live.containers.size, 0);
});

test("runStartupCell: ok path, and an exec timeout still removes container and scratch", async () => {
  core.deps.isRoot = () => false;
  dockerFakes();
  const res = await core.runStartupCell(cfgWith(), "runc", "W5", null);
  assert.equal(res.status, "ok");
  assert.deepEqual(Object.keys(res.phases).sort(), ["runner_boot_s", "start_to_ready_s", "teardown_s"]);
  const run = calls.find((c) => c[1] === "run")!.join(" ");
  assert.ok(run.includes("--user 61001:61001"));
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);

  calls = [];
  dockerFakes({ execTimeout: true });
  await assert.rejects(core.runStartupCell(cfgWith(), "runc", "W5", null), TimeoutExpired);
  assert.ok(removed(runName()) >= 1);
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);
  assert.equal(core.live.containers.size, 0);
  assert.equal(core.live.scratch.size, 0);
});

test("runStepsCell: reads job outputs safely, copies the log, removes scratch, even on error", async (t) => {
  core.deps.isRoot = () => false;
  
  dockerFakes();
  // Simulate what the job writes, at the moment the container "runs".
  core.runDeps.dockerWait = async () => {
    const run = calls.find((c) => c[1] === "run")!;
    const work = run[run.indexOf("-v", run.indexOf("HOME=/work/home")) + 1].split(":")[0];
    writeFileSync(join(work, "out", "phases.json"), JSON.stringify({ status: "ok", phases: { install: 1.5 } }));
    writeFileSync(join(work, "out", "metrics", "fio.json"), JSON.stringify({ jobs: [{ read: { iops: 1, bw: 1024 }, write: { iops: 2, bw: 2048 } }] }));
    writeFileSync(join(work, "out", "metrics", "planted.json"), JSON.stringify({ auths: "SECRET" }));
    writeFileSync(join(work, "out", "job.log"), "log line\n");
    return 0;
  };
  const cfg1 = cfgWith({ workloads: { ...cfgWith().workloads, W1: { ...cfgWith().workloads.W1, steps: [{ name: "install", phase: "install", cmd: "x" }] } } });
  const res = await core.runStepsCell(cfg1, "gvisor", "C0", "W1", null);
  assert.equal(res.status, "ok");
  assert.deepEqual(res.phases, { install: 1.5 });
  assert.deepEqual(res.metrics, { "fio.json": { read_iops: 1, write_iops: 2, read_mibps: 1, write_mibps: 2 }, "planted.json": { ignored: "not a fio result" } });
  assert.equal(readFileSync(join(tmpRoot, res.log_file), "utf8"), "log line\n");
  assert.ok(calls.find((c) => c[1] === "run")!.slice(-2).join(" ") === `${core.CONTAINER_NODE} /bench/runsteps.ts`);
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);

  dockerFakes({ waitThrows: true });
  await assert.rejects(core.runStepsCell(cfgWith(), "gvisor", "C0", "W1", null));
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);
});

test("runStepsCell: a non-zero exit is never 'ok', whatever phases.json claims", async (t) => {
  core.deps.isRoot = () => false;
  
  dockerFakes();
  core.runDeps.dockerWait = async () => {
    const run = calls.find((c) => c[1] === "run")!;
    const work = run[run.indexOf("-v", run.indexOf("HOME=/work/home")) + 1].split(":")[0];
    writeFileSync(join(work, "out", "phases.json"), JSON.stringify({ status: "ok" }));
    return 2;
  };
  assert.equal((await core.runStepsCell(cfgWith(), "gvisor", "C0", "W1", null)).status, "failed");
});

test("runSelftestCell: passes the probe inputs and reads selftest.json", async (t) => {
  core.deps.isRoot = () => false;
  
  dockerFakes();
  let job: any;
  core.runDeps.dockerWait = async () => {
    const run = calls.find((c) => c[1] === "run")!;
    const vols = run.filter((_, i) => run[i - 1] === "-v");
    job = JSON.parse(readFileSync(join(vols.find((v) => v.endsWith(":/bench-job:ro"))!.split(":")[0], "job.json"), "utf8"));
    const work = vols.find((v) => v.endsWith(":/work"))!.split(":")[0];
    writeFileSync(join(work, "out", "selftest.json"), JSON.stringify({ passed: true, checks: [{ check: "x", outcome: "pass" }] }));
    return 0;
  };
  const res = await core.runSelftestCell(cfgWith({ lan_hosts: [] }), "gvisor", "W6", null, "203.0.113.1");
  assert.deepEqual(job.selftest.tcp_targets.find((x: any) => x.name === "router"), { name: "router", ip: "192.0.2.1", control_ports: [80] });
  assert.equal(res.passed, true);
  assert.equal(res.status, "ok");
  assert.ok(job.selftest.tcp_targets.some((x: any) => x.name === "metadata" && x.ip === "169.254.169.254"));
  assert.ok(job.selftest.tcp_targets.some((x: any) => x.name === "sandbox_gateway"));
  assert.equal(job.selftest.blocked_resolver, "8.8.8.8");
  assert.ok(calls.find((c) => c[1] === "run")!.slice(-2).join(" ") === `${core.CONTAINER_NODE} /bench/selftest.ts`);
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);
});

test("makeSeeds: refuses to archive a symlinked artifact, cleans up", async (t) => {
  core.deps.isRoot = () => false;
  
  const cfg = cfgWith({ workloads: { ...cfgWith().workloads, W1: { ...cfgWith().workloads.W1, artifacts_out: [{ name: "nm.tar", path: "/work/src/node_modules" }] } } });
  dockerFakes();
  core.runDeps.dockerWait = async () => {
    const run = calls.find((c) => c[1] === "run")!;
    const work = run[run.indexOf("-v", run.indexOf("HOME=/work/home")) + 1].split(":")[0];
    writeFileSync(join(work, "out", "phases.json"), JSON.stringify({ status: "ok" }));
    mkdirSync(join(work, "src"), { recursive: true });
    symlinkSync("/etc", join(work, "src", "node_modules")); // a job trying to make root archive /etc
    return 0;
  };
  await assert.rejects(core.makeSeeds(cfg, "W1", null, "none"), (e: unknown) => e instanceof Exit && /refusing to archive/.test((e as Error).message));
  assert.ok(!calls.some((c) => c[0] === "tar"));
  assert.deepEqual(readdirSync(join(tmpRoot, "scratch")), []);
});

// ------------------------------------------------------------------ preparation, signals, constants

test("buildImages builds from Dockerfiles and pulls pinned images", () => {
  fakeSh([]);
  core.buildImages({ images: { base: { build: "images/base.Dockerfile", tag: "t:1" }, runner: { pull: "ghcr.io/x@sha256:abc" } } });
  assert.deepEqual(calls, [
    ["docker", "build", "-t", "t:1", "-f", join(core.BENCH_DIR, "images/base.Dockerfile"), join(core.BENCH_DIR, "images")],
    ["docker", "pull", "ghcr.io/x@sha256:abc"],
  ]);
});

test("mirrorRepos: clone, update, and refuse a mirror without the pinned commit", () => {
  const cfg = cfgWith();
  fakeSh([]);
  core.mirrorRepos(cfg);
  assert.deepEqual(calls[0], ["git", "clone", "--mirror", "https://example.invalid/r.git", join(tmpRoot, "repos", "r.git")]);
  assert.deepEqual(calls[1], ["git", "-C", join(tmpRoot, "repos", "r.git"), "cat-file", "-e", `${"a".repeat(40)}^{commit}`]);
  mkdirSync(join(tmpRoot, "repos", "r.git"));
  calls = [];
  core.mirrorRepos(cfg);
  assert.deepEqual(calls[0], ["git", "-C", join(tmpRoot, "repos", "r.git"), "remote", "update", "--prune"]);
  fakeSh([[`git -C ${join(tmpRoot, "repos", "r.git")} cat-file`, () => ({ code: 1, stdout: "", stderr: "" })]]);
  assert.throws(() => core.mirrorRepos(cfg), /pinned commit a{40} is not in the mirror/);
});

test("constants the docs depend on", () => {
  assert.deepEqual([...core.NFT_TABLE], ["inet", "sdrr_bench"]);
  assert.equal(core.NFT_MARKER, "sdrr-bench v2");
  assert.equal(core.CONTAINER_NODE, "/opt/node22/bin/node");
});

test("installSignalCleanup: Ctrl-C removes live containers and scratch, exits 130", () => {
  const scratch = join(tmpRoot, "scratch", "live");
  mkdirSync(scratch, { recursive: true });
  const log = join(tmpRoot, "cmds.txt");
  const script = `
    const core = await import(${JSON.stringify(join(core.BENCH_DIR, "lib", "core.ts"))});
    const fs = await import("node:fs");
    core.deps.sh = (cmd) => { fs.appendFileSync(${JSON.stringify(log)}, cmd.join(" ") + "\\n"); return { code: 0, stdout: "", stderr: "" }; };
    core.live.containers.add("cid-live");
    core.live.scratch.add(${JSON.stringify(scratch)});
    core.installSignalCleanup();
    core.installSignalCleanup(); // idempotent
    process.kill(process.pid, "SIGINT");
    setTimeout(() => {}, 5000);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 130, r.stderr);
  assert.match(r.stderr, /SIGINT: removed 1 container\(s\) and 1 scratch dir\(s\)/);
  assert.equal(readFileSync(log, "utf8"), "docker rm -f cid-live\n");
  assert.ok(!existsSync(scratch));
});
