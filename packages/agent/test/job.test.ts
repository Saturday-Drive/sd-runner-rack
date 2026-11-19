import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JitResponse } from "@sdrr/shared";
import { containerArgsProblems, rackDaemonConfig } from "@sdrr/isolation";
import { Docker } from "../src/docker.ts";
import { ImageManager } from "../src/images.ts";
import { flavorFor, runOneJob, type JobConfig, type JobDeps } from "../src/job.ts";
import { newRegistry } from "../src/registry.ts";
import { listSpool } from "../src/spool.ts";
import { spec } from "../../isolation/test/fixtures.ts";
import { FIXTURE_BRIDGE, FIXTURE_INET } from "../../isolation/test/listing-fixtures.ts";
import { BASE_IMAGE, NODE_IMAGE, RACK_NETWORKS, fakeHost, isolatedIO, rackNet, type HostKnobs } from "./fakehost.ts";
import { quietLog, withTmp } from "./helpers.ts";

const GIB = 2 ** 30;
const JIT: JitResponse = { runner_name: "sdrr-abcdefghij-0-7", labels: ["self-hosted", "sd-rack", "linux", "x64"], encoded_jit_config: "eyJqaXQiOjF9", expires_at: "2026-11-19T12:00:00Z" };

const CONFIG: JobConfig = {
  runtime: "gvisor", runnerDeadline: null, probeNode: "/usr/local/bin/node", dnsIp: "10.214.0.53",
  mirrors: spec().mirrors, resolvers: spec().resolvers, limits: { memory: "5.5g", cpus: "4", pids: 4096 },
  diskFloorBytes: 10 * GIB, jobMaxMs: 3_600_000, spec: spec(),
};

/** The rack engine's daemon.json as enroll writes it, in the test dir. */
function writeDaemonJson(dir: string, over: Record<string, unknown> = {}): string {
  const p = join(dir, "daemon.json");
  writeFileSync(p, JSON.stringify({ ...rackDaemonConfig({ runtime: "gvisor", paths: { runsc: "/opt/sdrr/runtimes/gvisor/runsc" } }), ...over }));
  return p;
}

/** Wire a job environment on a temp dir. */
async function setup(dir: string, k: HostKnobs = {}, over: Partial<JobDeps> & { jit?: () => Promise<JitResponse>; free?: () => number } = {}) {
  const host = fakeHost(k);
  const docker = new Docker(host.exec);
  const log = quietLog();
  const images = new ImageManager(docker, log);
  images.want({ base: BASE_IMAGE, node: NODE_IMAGE });
  await images.refresh();
  const jitCalls: number[] = [];
  let n = 0;
  const d: JobDeps = {
    exec: host.exec, docker, registry: newRegistry(), images,
    broker: { jit: async (slot) => { jitCalls.push(slot); return (over.jit ?? (async () => JIT))(); } },
    scratch: { root: join(dir, "scratch"), chown: null, log },
    paths: { rulesFile: join(dir, "sdrr.nft"), spoolDir: join(dir, "spool"), probeDir: "/opt/sdrr/probe", engineConfig: writeDaemonJson(dir) },
    host: async () => ({ gatewayIp: "10.213.0.1", router: "192.168.77.1", hostLanIp: "192.168.77.20", lanHosts: [], sweep: [], hostMacs: [], hostIps: ["192.168.77.20"], hostKernel: "6.18.0-host", lanNames: ["s5"], wan4: [] }),
    controls: async (_ip, ports) => (ports ? [...ports].slice(0, 1) : [22]),
    freeBytes: over.free ?? (() => 100 * GIB),
    isPaused: () => false,
    now: () => Date.parse("2026-11-19T10:00:00Z"),
    newId: () => `id${++n}x`,
    log,
    preflightLock: (fn) => fn(),
    diskPollMs: 5,
    ...over,
  };
  return { d, host, jitCalls, log };
}

test("happy path: rules + self-test pass, one JIT, hardened container, diag spooled, nothing left behind", () => withTmp(async (dir) => {
  const { d, host, jitCalls } = await setup(dir);
  const r = await runOneJob(d, CONFIG, 0);
  assert.deepEqual(r, { kind: "done", runner: JIT.runner_name, exit: 0, disk: false, spooled: true });
  assert.deepEqual(jitCalls, [0]);
  const job = [...host.containers].find(([n]) => !n.startsWith("sdrr-job-st-"))!;
  assert.deepEqual(containerArgsProblems(job[1], { scratchRoot: join(dir, "scratch"), dnsIp: CONFIG.dnsIp }), []);
  assert.ok(job[1].includes(BASE_IMAGE) && job[1].includes("SDRR_JIT_CONFIG"));
  // The self-test ran BEFORE the job, in its own container, with the probe mounted read-only.
  const names = [...host.containers.keys()];
  assert.ok(names[0]!.startsWith("sdrr-job-st-") && names[1] === job[0]);
  assert.ok(host.containers.get(names[0]!)!.includes("/opt/sdrr/probe:/sdrr-probe:ro"));
  // Every container removed, every scratch dir gone, nothing registered.
  const removed = host.exec.calls.filter((c) => c.args[2] === "rm").map((c) => c.args[4]);
  assert.deepEqual(removed.sort(), names.sort());
  assert.deepEqual(readdirSync(join(dir, "scratch")), []);
  assert.equal(d.registry.containers.size + d.registry.scratch.size, 0);
  assert.equal(listSpool(join(dir, "spool")).length, 1);
  // The rules were applied before the job (nft -f, then list + verify).
  assert.deepEqual(host.exec.calls.filter((c) => c.cmd === "nft").map((c) => c.args[0]), ["-f", "list", "list"]);
}));

// ---------------------------------------------------------------- fail closed: never ask for a job

const NEVER_ASKS: Array<[string, HostKnobs, Partial<JobConfig>, RegExp]> = [
  ["the rules don't load (e.g. no nftables bridge family)", { nftLoadFails: true }, {}, /rules: nft -f failed/],
  ["the loaded table is weakened (extra resolver)", { listing: { inet: FIXTURE_INET.replace("1.1.1.2, 9.9.9.9", "1.1.1.2, 8.8.8.8, 9.9.9.9"), bridge: FIXTURE_BRIDGE } }, {}, /rules: set resolvers4 differs/],
  ["the bridge table is missing", { listing: { inet: FIXTURE_INET, bridge: "" } }, {}, /rules: table bridge sdrr is missing/],
  ["the self-test sees the LAN", { probeIO: isolatedIO({ tcp: async (ip) => (ip === "192.168.77.1" ? "connected" : "blocked") }) }, {}, /self-test: check tcp:router failed/],
  ["the self-test sees the host kernel (a runc-like sandbox)", { probeIO: isolatedIO({ kernel: () => "6.18.0-host" }) }, {}, /self-test: check kernel_identity failed/],
  ["the self-test can't reach GitHub", { probeIO: isolatedIO({ fetchStatus: async () => { throw new Error("ENETUNREACH"); } }) }, {}, /github_reachable failed/],
  ["the runner version is past GitHub's deadline", {}, { runnerDeadline: "2026-01-01T00:00:00Z" }, /past GitHub's deadline/],
  ["the base image isn't there", { presentImages: [] }, {}, /base image isn't pulled/],
];

for (const [what, knobs, cfg, want] of NEVER_ASKS) {
  test(`fail closed: no JIT request when ${what}`, () => withTmp(async (dir) => {
    const { d, jitCalls, host } = await setup(dir, knobs);
    const r = await runOneJob(d, { ...CONFIG, ...cfg }, 0);
    assert.equal(r.kind, "unhealthy");
    assert.ok(r.kind === "unhealthy" && r.problems.some((p) => want.test(p)), JSON.stringify(r));
    assert.deepEqual(jitCalls, [], "/jit is never called");
    assert.ok(![...host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no job container ever started");
    assert.equal(d.registry.containers.size + d.registry.scratch.size, 0);
  }));
}

test("fail closed: an unwritable rules file is a problem, not a crash", () => withTmp(async (dir) => {
  const { d, jitCalls } = await setup(dir, {}, { paths: { rulesFile: join(dir, "missing-dir", "sdrr.nft"), spoolDir: join(dir, "spool"), probeDir: "/opt/sdrr/probe", engineConfig: writeDaemonJson(dir) } });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /rules: couldn't write/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
}));

test("fail closed: low disk before a job, and paused", () => withTmp(async (dir) => {
  const low = await setup(dir, {}, { free: () => 12 * GIB });
  const r = await runOneJob(low.d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /below twice/.test(p)));
  assert.deepEqual(low.jitCalls, []);
  const paused = await setup(dir, {}, { isPaused: () => true });
  assert.deepEqual(await runOneJob(paused.d, CONFIG, 0), { kind: "paused" });
  assert.deepEqual(paused.jitCalls, []);
}));

test("the disk watchdog stops a job that fills the disk", () => withTmp(async (dir) => {
  let free = 100 * GIB;
  const { d, host } = await setup(dir, { duringJob: async () => { free = 5 * GIB; await new Promise((r) => setTimeout(r, 40)); } }, { free: () => free });
  const r = await runOneJob(d, CONFIG, 1);
  assert.ok(r.kind === "done" && r.disk === true && r.exit === 137, JSON.stringify(r));
  assert.equal(host.killed.length, 1);
}));

test("broker errors, impossible flavors and missing images never start a container", () => withTmp(async (dir) => {
  const down = await setup(dir, {}, { jit: async () => { throw new Error("broker 503 unavailable"); } });
  assert.deepEqual(await runOneJob(down.d, CONFIG, 0), { kind: "broker_error", error: "broker 503 unavailable" });
  const two = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-node", "img-php"] }) });
  const r2 = await runOneJob(two.d, CONFIG, 0);
  assert.ok(r2.kind === "refused" && /several image flavors/.test(r2.problems[0]!));
  const php = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-php"] }) });
  const r3 = await runOneJob(php.d, CONFIG, 0);
  assert.ok(r3.kind === "refused" && /img-php/.test(r3.problems[0]!));
  for (const s of [down, two, php]) assert.ok(![...s.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")));
}));

test("img-node labels run the node image", () => withTmp(async (dir) => {
  const { d, host } = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-node"] }) });
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  assert.ok([...host.containers.values()].some((a) => a.includes(NODE_IMAGE)));
  assert.equal(flavorFor(["linux"]), "base");
  assert.equal(flavorFor(["img-php"]), "php");
}));

test("a docker run that fails half-way still removes the container name and the scratch", () => withTmp(async (dir) => {
  const { d, host } = await setup(dir, { dockerRunFails: true });
  // The self-test's own docker run fails too: that's an unhealthy machine, never a job.
  const r = await runOneJob(d, CONFIG, 0);
  assert.equal(r.kind, "unhealthy");
  assert.ok(host.exec.calls.some((c) => c.args[2] === "rm"));
  assert.ok(!existsSync(join(dir, "scratch")) || readdirSync(join(dir, "scratch")).length === 0);
  assert.equal(d.registry.containers.size + d.registry.scratch.size, 0);
}));

test("B1: the JIT config is never in any argv; it reaches only the docker CLI child's environment", () => withTmp(async (dir) => {
  const secret = "eyJqaXQiOiJzZWNyZXQtdmFsdWUtMTIzNDU2In0";
  const { d, host } = await setup(dir, {}, { jit: async () => ({ ...JIT, encoded_jit_config: secret }) });
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  // No argument of ANY command the agent ran contains the value (or a recognisable part of it).
  for (const c of host.exec.calls) {
    for (const a of [c.cmd, ...c.args]) assert.ok(!a.includes(secret) && !a.includes(secret.slice(5, 25)), `${c.cmd} argv leaks it: ${a}`);
  }
  // The job's docker run names it with a bare -e, and the value is in that child's env only.
  const run = host.exec.calls.find((c) => c.cmd === "docker" && c.args[2] === "run" && !c.args.includes("sdrr-job-st-id1x"))!;
  assert.equal(run.args[run.args.indexOf("SDRR_JIT_CONFIG") - 1], "-e");
  assert.equal(run.opts?.env?.SDRR_JIT_CONFIG, secret);
  // No other command's environment gets it.
  assert.equal(host.exec.calls.filter((c) => c.opts?.env?.SDRR_JIT_CONFIG !== undefined).length, 1);
  // Nothing logged carries it.
  assert.ok(!(d.log as ReturnType<typeof quietLog>).lines.some((l) => l.includes(secret)));
}));

test("B1: Docker.raw refuses to start if a secret value would land on the command line", async () => {
  const exec = (await import("./helpers.ts")).fakeExec();
  const docker = new Docker(exec);
  await assert.rejects(docker.run(["run", "-e", "SDRR_JIT_CONFIG=abc123secret", "img"], { SDRR_JIT_CONFIG: "abc123secret" }), /secret env value is on the command line/);
  assert.equal(exec.calls.length, 0, "nothing ran");
});

// ---------------------------------------------------------------- S6: the engine is re-checked before every job

const ENGINE_BAD: Array<[string, HostKnobs, RegExp]> = [
  ["the engine's default runtime is runc", { engineInfo: '{"runsc":{},"runc":{}}\t"runc"\n' }, /engine: the rack engine's default runtime is "runc": never runc/],
  ["the configured runtime isn't registered", { engineInfo: '{"runc":{}}\t"runsc"\n' }, /engine: the rack engine doesn't have the runsc runtime/],
  ["docker info is unreadable", { engineInfo: "garbage" }, /engine: the rack engine doesn't have the runsc runtime/],
  ["sdrr0 is missing", { networks: { "sdrr-svc": RACK_NETWORKS["sdrr-svc"] } }, /engine: network sdrr0 is missing/],
  ["sdrr0 has ICC on", { networks: { ...RACK_NETWORKS, sdrr0: rackNet("sdrr0", "10.213.0.0/24", { Options: { "com.docker.network.bridge.name": "sdrr0", "com.docker.network.bridge.enable_icc": "true" } }) } }, /engine: sdrr0: inter-container traffic/],
  ["sdrr0 has IPv6", { networks: { ...RACK_NETWORKS, sdrr0: rackNet("sdrr0", "10.213.0.0/24", { EnableIPv6: true }) } }, /engine: sdrr0: IPv6 is enabled/],
];
for (const [what, knobs, want] of ENGINE_BAD) {
  test(`S6 fail closed: no JIT request when ${what}`, () => withTmp(async (dir) => {
    const { d, jitCalls } = await setup(dir, knobs);
    const r = await runOneJob(d, CONFIG, 0);
    assert.ok(r.kind === "unhealthy" && r.problems.some((p) => want.test(p)), JSON.stringify(r));
    assert.deepEqual(jitCalls, []);
  }));
}

test("S6 fail closed: an unsafe or missing daemon.json on disk stops jobs", () => withTmp(async (dir) => {
  for (const [over, want] of [[{ "default-runtime": "runc" }, /engine: daemon\.json: default-runtime must be a rack runtime/], [{ iptables: true }, /engine: daemon\.json: iptables must be false/], [{ "default-runtime": "kata-qemu" }, /default-runtime must be the configured runsc/]] as const) {
    const { d, jitCalls } = await setup(dir);
    d.paths.engineConfig = writeDaemonJson(dir, over);
    const r = await runOneJob(d, CONFIG, 0);
    assert.ok(r.kind === "unhealthy" && r.problems.some((p) => want.test(p)), JSON.stringify(r));
    assert.deepEqual(jitCalls, []);
  }
  const { d, jitCalls } = await setup(dir);
  d.paths.engineConfig = join(dir, "nope.json");
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /engine: can't read/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
}));

// ---------------------------------------------------------------- self-test inputs (G2, G8)

test("G2 fail closed: no JIT request when the host's LAN address can't be found", () => withTmp(async (dir) => {
  const { d, jitCalls } = await setup(dir);
  const facts = await d.host();
  d.host = async () => ({ ...facts, hostLanIp: null, router: null });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /self-test: the host's LAN address is unknown/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
}));

test("G8: the self-test tries to resolve its own name AND every live job's; a resolving name stops jobs", () => withTmp(async (dir) => {
  const seen: string[][] = [];
  const { d, jitCalls } = await setup(dir, { probeIO: isolatedIO({ lookup: async (n) => { if (n.startsWith("sdrr-job-")) seen.push([n]); if (n === "sdrr-job-1-livejob1") return ["10.213.0.5"]; throw new Error("ENOTFOUND"); } }) });
  d.registry.containers.add("sdrr-job-1-livejob1"); // another slot's running job
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(seen.flat().includes("sdrr-job-st-id1x") && seen.flat().includes("sdrr-job-1-livejob1"), JSON.stringify(seen));
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /dns_container_name:sdrr-job-1-livejob1 failed/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
}));
