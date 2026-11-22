import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BROKER_ERROR_CODES, ERROR_HTTP_STATUS, isRetryableBrokerError, type HeartbeatRequest, type HeartbeatResponse, type RunnerJit, runnerJitOf } from "@sdrr/shared";
import {
  Agent, BACKOFF_MIN_MS, PAUSED_POLL_MS, REFUSED_POLL_MS, REFUSED_RETRY_MS, SLOT_OUT_OF_RANGE, WAITING_POLL_MS, afterOutcome, brokerErrorAction, jittered, type AgentDeps,
} from "../src/agent.ts";
import { MirrorsBusy } from "../src/mirrors.ts";
import { RUNNER_IDLE_MAX_MS, preflight } from "../src/job.ts";
import { jobStarted } from "../src/scratch.ts";
import { symlinkSync } from "node:fs";
import { BrokerError } from "../src/broker.ts";
import type { Status } from "../src/state.ts";
import { containerArgsProblems, rackDaemonConfig } from "@sdrr/isolation";
import { Docker } from "../src/docker.ts";
import { ImageManager } from "../src/images.ts";
import { flavorFor, labelledFlavors, runOneJob, type JobConfig, type JobDeps } from "../src/job.ts";
import { newRegistry } from "../src/registry.ts";
import { TRASH_DIR, scratchTrashIdle } from "../src/scratch.ts";
import { listSpool } from "../src/spool.ts";
import { spec } from "../../isolation/test/fixtures.ts";
import { FIXTURE_BRIDGE, FIXTURE_INET } from "../../isolation/test/listing-fixtures.ts";
import { BASE_IMAGE, DOCKER_FORWARD_DROP, MIRROR_IMAGES, NODE_IMAGE, RACK_NETWORKS, fakeHost, isolatedIO, nftChains, rackNet, type HostKnobs } from "./fakehost.ts";
import { decideForwardDrop } from "../src/forward.ts";
import { readFileSync } from "node:fs";
import { FOREIGN_FORWARD_DROP } from "@sdrr/isolation";
import { TEST_VERSIONS, dockerCalls, fakeExec, fakeJitConfig, manifestWith, quietLog, withTmp } from "./helpers.ts";

const GIB = 2 ** 30;
const JIT: RunnerJit = runnerJitOf({ runner_name: "sdrr-abcdefghij-0-7", labels: ["self-hosted", "sd-rack", "linux", "x64"], encoded_jit_config: fakeJitConfig(), expires_at: "2026-11-19T12:00:00Z" });

const CONFIG: JobConfig = {
  runtime: "gvisor", runnerDeadline: null, probeNode: "/usr/local/bin/node", dnsIp: "10.214.0.53",
  mirrors: spec().mirrors, resolvers: spec().resolvers, limits: { memory: "5.5g", cpus: "4", pids: 4096 },
  diskFloorBytes: 10 * GIB, jobMaxMs: 3_600_000, spec: spec(), rackLabel: "sd-rack", ramGib: 7.1,
};

/** The rack engine's daemon.json as enroll writes it, in the test dir. */
function writeDaemonJson(dir: string, over: Record<string, unknown> = {}): string {
  const p = join(dir, "daemon.json");
  writeFileSync(p, JSON.stringify({ ...rackDaemonConfig({ runtime: "gvisor", paths: { runsc: "/opt/sdrr/runtimes/gvisor/runsc" } }), ...over }));
  return p;
}

/** mkdir -p, returning the path. */
const mkd = (p: string) => { mkdirSync(p, { recursive: true }); return p; };

/** What is left under a scratch root once background deletions finished: its entries, and whatever is still in .trash (B5). */
async function scratchLeft(root: string): Promise<string[]> {
  await scratchTrashIdle();
  if (!existsSync(root)) return [];
  const trash = join(root, TRASH_DIR);
  return [...readdirSync(root).filter((e) => e !== TRASH_DIR), ...(existsSync(trash) ? readdirSync(trash).map((e) => `${TRASH_DIR}/${e}`) : [])];
}

/** Wire a job environment on a temp dir. */
async function setup(dir: string, k: HostKnobs = {}, over: Partial<JobDeps> & { jit?: (slot: number) => Promise<RunnerJit>; free?: () => number } = {}) {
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
    broker: { jit: async (slot) => { jitCalls.push(slot); return (over.jit ?? (async () => JIT))(slot); } },
    scratch: { root: join(dir, "scratch"), chown: null, log },
    paths: { rulesFile: join(dir, "sdrr.nft"), spoolDir: join(dir, "spool"), probeDir: "/opt/sdrr/probe", engineConfig: writeDaemonJson(dir) },
    host: async () => ({ gatewayIp: "10.213.0.1", router: "192.168.77.1", hostLanIp: "192.168.77.20", lanHosts: [], sweep: [], hostMacs: [], hostIps: ["192.168.77.20"], hostKernel: "6.18.0-host", lanNames: ["s5"], wan4: [] }),
    controls: async (_ip, ports) => (ports ? [...ports].slice(0, 1) : [22]),
    freeBytes: over.free ?? (() => 100 * GIB),
    fsType: () => 0xef53, // ext4
    isPaused: () => false,
    now: () => Date.parse("2026-11-19T10:00:00Z"),
    newId: () => `id${++n}x`,
    log,
    preflightLock: (fn) => fn(),
    diskPollMs: 5,
    ...over,
    jobEnv: over.jobEnv ?? (() => ({})),
    ensureMirrors: over.ensureMirrors ?? (async () => []),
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
  assert.ok(job[1].includes(BASE_IMAGE));
  // #40: the runner found its three config files in _cfg (0600), and its command is the listener, no --jitconfig.
  const cfg = host.runnerConfigs.get(job[0])!;
  assert.deepEqual(Object.keys(cfg).sort(), [".credentials", ".credentials_rsaparams", ".runner"]);
  for (const [f, { mode }] of Object.entries(cfg)) assert.equal(mode, 0o600, f);
  assert.match(cfg[".credentials_rsaparams"]!.text, /fake-rsa-private-part/);
  assert.deepEqual(job[1].slice(job[1].indexOf(BASE_IMAGE) + 1), ["/home/runner/bin/Runner.Listener", "run"]);
  // The self-test ran BEFORE the job, in its own container, with the probe mounted read-only.
  const names = [...host.containers.keys()];
  assert.ok(names[0]!.startsWith("sdrr-job-st-") && names[1] === job[0]);
  assert.ok(host.containers.get(names[0]!)!.includes("/opt/sdrr/probe:/sdrr-probe:ro"));
  // Every container removed, every scratch dir gone, nothing registered.
  const removed = host.exec.calls.filter((c) => c.args[2] === "rm").map((c) => c.args[4]);
  assert.deepEqual(removed.sort(), names.sort());
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), []);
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
  assert.deepEqual(await runOneJob(down.d, CONFIG, 0), { kind: "broker_error", error: "broker 503 unavailable", code: null, status: null });
  const busy = await setup(dir, {}, { jit: async () => { throw new BrokerError(409, "slot_busy", "still registered"); } });
  assert.deepEqual(await runOneJob(busy.d, CONFIG, 0), { kind: "broker_error", error: "broker 409 slot_busy: still registered", code: "slot_busy", status: 409 });
  assert.equal(busy.host.containers.size, 1, "only the self-test container ever ran");
  const two = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-node", "img-php"] }) });
  const r2 = await runOneJob(two.d, CONFIG, 0);
  // node + php is one chain: php serves it, but php isn't ready here.
  assert.ok(r2.kind === "refused" && /img-php, but that image isn't ready here/.test(r2.problems[0]!), JSON.stringify(r2));
  const php = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-php"] }) });
  const r3 = await runOneJob(php.d, CONFIG, 0);
  assert.ok(r3.kind === "refused" && /img-php/.test(r3.problems[0]!));
  for (const s of [down, two, php]) assert.ok(![...s.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")));
}));

test("img-wp: refused while the rack has no wp image (its digest isn't pinned yet), never falls back to another image", () => withTmp(async (dir) => {
  assert.equal(flavorFor(["img-wp"]), "wp");
  // The images wanted here are base and node only (setup), like a rack whose draft has no wp.
  const wp = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-wp"] }) });
  const r = await runOneJob(wp.d, CONFIG, 0);
  assert.ok(r.kind === "refused" && /img-wp, but that image isn't ready here/.test(r.problems[0]!), JSON.stringify(r));
  assert.ok(![...wp.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no job container started");
}));

test("img-wp-e2e: refused while the rack has no wp-e2e image (its digest isn't pinned yet), never falls back to wp or base", () => withTmp(async (dir) => {
  assert.equal(flavorFor(["img-wp-e2e"]), "wp-e2e");
  assert.equal(flavorFor(["img-wp", "img-wp-e2e"]), "wp-e2e", "wp-e2e contains wp");
  const e2e = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-wp-e2e"] }) });
  const r = await runOneJob(e2e.d, CONFIG, 0);
  assert.ok(r.kind === "refused" && /img-wp-e2e, but that image isn't ready here/.test(r.problems[0]!), JSON.stringify(r));
  assert.ok(![...e2e.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no job container started");
}));

test("img-wp-e2e: refused on LIVE RAM below the 8 GB class even with the image ready; runs from the class", () => withTmp(async (dir) => {
  const E2E_IMAGE = `ghcr.io/saturday-drive/sdrr-wp-e2e@sha256:${"e".repeat(64)}`;
  const withE2e = async () => {
    const host = fakeHost({ presentImages: [BASE_IMAGE, NODE_IMAGE, E2E_IMAGE, ...MIRROR_IMAGES] });
    const images = new ImageManager(new Docker(host.exec), quietLog());
    images.want({ base: BASE_IMAGE, "wp-e2e": E2E_IMAGE });
    await images.refresh();
    assert.equal(images.ready("wp-e2e"), E2E_IMAGE, "the image is ready: only the RAM floor can refuse");
    return await setup(dir, { presentImages: [BASE_IMAGE, NODE_IMAGE, E2E_IMAGE, ...MIRROR_IMAGES] }, { images, jit: async () => ({ ...JIT, labels: [...JIT.labels, "img-wp-e2e"] }) });
  };
  for (const ramGib of [6.6, 5.9, Number.NaN]) {
    const s = await withE2e();
    const r = await runOneJob(s.d, { ...CONFIG, ramGib }, 0);
    assert.ok(r.kind === "refused" && /img-wp-e2e\) needs the 8 GB RAM class.*no runner started/.test(r.problems[0]!), `${ramGib} GiB: ${JSON.stringify(r)}`);
    assert.ok(![...s.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no job container started");
  }
  for (const ramGib of [6.7, 7.1, 15.6]) {
    const s = await withE2e();
    const r = await runOneJob(s.d, { ...CONFIG, ramGib }, 0);
    assert.equal(r.kind, "done", `${ramGib} GiB: ${JSON.stringify(r)}`);
    assert.ok([...s.host.containers.values()].some((a) => a.includes(E2E_IMAGE)), "the wp-e2e image ran");
  }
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
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), []);
  assert.equal(d.registry.containers.size + d.registry.scratch.size, 0);
}));

test("#40: the JIT config is in no argv and no environment; the runner gets it only as its three files in _cfg", () => withTmp(async (dir) => {
  const marker = "rsa-secret-marker-0123456789";
  const secret = fakeJitConfig(marker);
  const rj = runnerJitOf({ runner_name: JIT.runner_name, labels: JIT.labels, expires_at: JIT.expires_at, encoded_jit_config: secret });
  const { d, host } = await setup(dir, {}, { jit: async () => rj });
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  // No argument or env value of ANY command the agent ran contains the config, a recognisable part of it, or a file from it.
  for (const c of host.exec.calls) {
    for (const a of [c.cmd, ...c.args, ...Object.values(c.opts?.env ?? {}).map(String)]) {
      assert.ok(!a.includes(secret.slice(10, 40)) && !a.includes(marker), `${c.cmd} leaks it: ${a.slice(0, 80)}`);
    }
    assert.ok(!Object.keys(c.opts?.env ?? {}).includes("SDRR_JIT_CONFIG"), `${c.cmd} gets SDRR_JIT_CONFIG`);
  }
  // The runner did get it: the files as decoded, owned by the runner, 0600.
  const job = [...host.runnerConfigs.keys()].find((n) => !n.startsWith("sdrr-job-st-"))!;
  assert.match(host.runnerConfigs.get(job)![".credentials_rsaparams"]!.text, new RegExp(marker));
  // Nothing logged carries it, and the scratch (with _cfg) is gone afterwards.
  assert.ok(!(d.log as ReturnType<typeof quietLog>).lines.some((l) => l.includes(marker) || l.includes(secret.slice(10, 40))));
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), []);
}));

test("#40 review: writing the runner config failing is unhealthy: no job container, no scratch left (negative case)", () => withTmp(async (dir) => {
  const chown = (p: string) => { if (p.includes("/cfg/")) throw new Error("EPERM: chown failed"); };
  const { d, host } = await setup(dir, {}, { scratch: { root: join(dir, "scratch"), chown, log: quietLog() } });
  const r = await runOneJob(d, CONFIG, 0);
  assert.equal(r.kind, "unhealthy");
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /couldn't run: EPERM/.test(p)), JSON.stringify(r));
  assert.ok(![...host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no job container was started");
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), []);
  assert.equal(d.registry.containers.size + d.registry.scratch.size, 0);
}));

test("#40: root checks only the runner config's IPC shape; a bad one starts no runner: unhealthy, before any scratch or container (negative cases)", () => withTmp(async (dir) => {
  const cfg = JIT.runner_config;
  for (const [what, bad] of [
    ["an extra name", { ...cfg, ".env": "e30=" }],
    ["a missing name", { ".runner": cfg[".runner"], ".credentials": cfg[".credentials"] }],
    ["an oversize blob", { ...cfg, ".runner": Buffer.alloc(8193, 0x41).toString("base64") }],
    ["not bytes (a number)", { ...cfg, ".credentials": 5 }],
    ["not canonical base64", { ...cfg, ".credentials": "leak-marker-zz" }],
    ["an empty blob", { ...cfg, ".credentials": "" }],
  ] as const) {
    const sub = join(dir, what.replace(/[^a-z]+/g, "-"));
    mkdirSync(sub);
    const { d, host } = await setup(sub, {}, { jit: async () => ({ ...JIT, runner_config: bad as unknown as RunnerJit["runner_config"] }) });
    const r = await runOneJob(d, CONFIG, 0);
    assert.equal(r.kind, "unhealthy", what);
    assert.ok(r.kind === "unhealthy" && /no runner started/.test(r.problems[0]!) && !r.problems[0]!.includes("leak-marker"), `${what}: ${JSON.stringify(r)}`);
    assert.ok(![...host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), `${what}: a job container was started`);
    assert.deepEqual(await scratchLeft(join(sub, "scratch")), [], what);
  }
  // The blobs are written unread: content that is no JSON at all still lands byte for byte (root never parses it).
  const raw = Buffer.from([0xff, 0x00, 0x7b]).toString("base64");
  mkdirSync(join(dir, "raw-bytes"));
  const { d, host } = await setup(join(dir, "raw-bytes"), {}, { jit: async () => ({ ...JIT, runner_config: { ...cfg, ".runner": raw } }) });
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  const job = [...host.runnerConfigs.keys()].find((n) => !n.startsWith("sdrr-job-st-"))!;
  assert.deepEqual([...host.runnerConfigs.get(job)![".runner"]!.bytes], [0xff, 0x00, 0x7b]);
}));

test("#40: a JIT config the net side refused (bad_jit_config) is a fault: unhealthy, no runner", () => withTmp(async (dir) => {
  const { JitConfigError } = await import("@sdrr/shared");
  const { d, host } = await setup(dir, {}, { jit: async () => { throw new JitConfigError("the JIT config must hold exactly .runner, .credentials, .credentials_rsaparams; 1 other file(s)"); } });
  const r = await runOneJob(d, CONFIG, 0);
  assert.equal(r.kind, "broker_error");
  assert.ok(r.kind === "broker_error" && r.code === "bad_jit_config" && r.status === null, JSON.stringify(r));
  assert.equal(brokerErrorAction("bad_jit_config", null), "fault");
  assert.ok(![...host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")));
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

// ---------------------------------------------------------------- S2: removal is verified; scratch only after

test("S2: a container that can't be removed stays registered, keeps its scratch, and blocks jobs until a retry succeeds", () => withTmp(async (dir) => {
  let busy = true;
  const { d, host, jitCalls } = await setup(dir, { rmFails: (n) => busy && !n.startsWith("sdrr-job-st-") });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /container sdrr-job-0-id2x couldn't be removed/.test(p)), JSON.stringify(r));
  assert.ok(d.registry.containers.has("sdrr-job-0-id2x") && d.registry.stuck.has("sdrr-job-0-id2x"), "still registered, and stuck");
  assert.ok(existsSync(join(dir, "scratch", "0-id2x")), "the scratch of a possibly live container is NOT deleted");
  assert.equal(listSpool(join(dir, "spool")).length, 0, "its logs aren't read either");
  // Next round: preflight retries, still busy: no JIT request at all.
  const again = await runOneJob(d, CONFIG, 0);
  assert.ok(again.kind === "unhealthy" && /couldn't be removed/.test(again.problems[0]!), JSON.stringify(again));
  assert.deepEqual(jitCalls, [0], "no second /jit while a container is stuck");
  // Once it goes away, its scratch goes too and jobs resume.
  busy = false;
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  assert.ok(!existsSync(join(dir, "scratch", "0-id2x")));
  assert.equal(d.registry.stuck.size + d.registry.containers.size + d.registry.scratch.size, 0);
  assert.deepEqual(jitCalls, [0, 0]);
  assert.equal(host.alive.size, 0);
}));

test("S2: Docker.remove is true only when rm worked AND ps no longer lists the exact name", async () => {
  const mk = (h: (a: string[]) => { code?: number; stdout?: string; stderr?: string } | undefined) => new Docker(fakeExec((c) => h(c.args.slice(2))));
  assert.equal(await mk(() => undefined).remove("sdrr-job-0-a1b"), true);
  assert.equal(await mk((a) => (a[0] === "rm" ? { code: 1, stderr: "Error: No such container: sdrr-job-0-a1b" } : undefined)).remove("sdrr-job-0-a1b"), true, "already gone (--rm) is gone");
  assert.equal(await mk((a) => (a[0] === "rm" ? { code: 1, stderr: "device or resource busy" } : undefined)).remove("sdrr-job-0-a1b"), false);
  assert.equal(await mk((a) => (a[0] === "ps" ? { stdout: "sdrr-job-0-a1b\n" } : undefined)).remove("sdrr-job-0-a1b"), false, "still listed");
  assert.equal(await mk((a) => (a[0] === "ps" ? { stdout: "sdrr-job-0-a1bc\n" } : undefined)).remove("sdrr-job-0-a1b"), true, "another name isn't this one");
  assert.equal(await mk((a) => (a[0] === "ps" ? { code: 1, stderr: "Cannot connect" } : undefined)).remove("sdrr-job-0-a1b"), false, "can't list: not gone (fail closed)");
  const ex = fakeExec();
  await new Docker(ex).remove("sdrr-job-0-a1b");
  assert.deepEqual(dockerCalls(ex.calls)[1], ["ps", "-a", "--filter", "name=^sdrr-job-0-a1b$", "--format", "{{.Names}}"]);
});

test("S2: on the time limit the container is removed BEFORE its _diag is read (no symlink swap while it lives)", () => withTmp(async (dir) => {
  const spoolAtRm: number[] = [];
  const { d } = await setup(dir, {
    jobTimesOut: true,
    onRm: (n) => { if (!n.startsWith("sdrr-job-st-")) spoolAtRm.push(listSpool(join(dir, "spool")).length); },
  });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "done" && r.exit === "timeout" && r.spooled, JSON.stringify(r));
  assert.equal(spoolAtRm[0], 0, "nothing was spooled while the timed-out container still existed");
  assert.equal(listSpool(join(dir, "spool")).length, 1, "then the logs were spooled");
}));

// ---------------------------------------------------------------- S3: a throw never kills a slot

test("S3: `docker run` failing after /jit is an unhealthy outcome (not a throw); nothing is left behind", () => withTmp(async (dir) => {
  const { d, host, jitCalls } = await setup(dir, { jobRunFails: true });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && /job sdrr-job-0-id2x couldn't run: docker run failed/.test(r.problems[0]!), JSON.stringify(r));
  assert.deepEqual(jitCalls, [0]);
  assert.equal(host.alive.size, 0, "the created container was removed");
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), []);
  assert.equal(d.registry.containers.size + d.registry.scratch.size + d.registry.stuck.size, 0);
}));

test("S3: makeScratch throwing (job or self-test) is an unhealthy outcome, not a throw", () => withTmp(async (dir) => {
  // The job's scratch dir already exists (makeScratch refuses to reuse one: EEXIST).
  const job = await setup(dir, {}, { newId: () => "dup1" });
  mkdirSync(join(dir, "scratch", "0-dup1"), { recursive: true });
  const r = await runOneJob(job.d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && /couldn't run: EEXIST/.test(r.problems[0]!), JSON.stringify(r));
  assert.ok(existsSync(join(dir, "scratch", "0-dup1")), "a dir we didn't create isn't deleted");
  // The self-test's scratch can't be made: a failed self-test, no /jit.
  rmSync(join(dir, "scratch"), { recursive: true, force: true });
  const st = await setup(dir, {}, { newId: () => "dup2" });
  mkdirSync(join(dir, "scratch", "st-dup2"), { recursive: true });
  const r2 = await runOneJob(st.d, CONFIG, 0);
  assert.ok(r2.kind === "unhealthy" && r2.problems.some((p) => /self-test: self-test couldn't run: EEXIST/.test(p)), JSON.stringify(r2));
  assert.deepEqual(st.jitCalls, []);
}));

// ---------------------------------------------------------------- S4: rules re-checked during jobs

test("S4: the table disappears mid-job: every job container is killed, the outcome is unhealthy, no job until rules verify again", () => withTmp(async (dir) => {
  const knobs: HostKnobs = {};
  knobs.duringJob = async () => { knobs.listing = { inet: "", bridge: FIXTURE_BRIDGE }; await new Promise((r) => setTimeout(r, 60)); };
  const { d, host, jitCalls } = await setup(dir, knobs, { rulesPollMs: 5 });
  d.registry.containers.add("sdrr-job-1-otherjob"); // another slot's job
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /^rules: table inet sdrr is missing/.test(p)), JSON.stringify(r));
  assert.ok(host.killed.includes("sdrr-job-0-id2x") && host.killed.includes("sdrr-job-1-otherjob"), `every job killed: ${host.killed}`);
  assert.ok(d.registry.halt);
  // The rules are still broken: preflight refuses, no /jit.
  knobs.duringJob = undefined;
  const again = await runOneJob(d, CONFIG, 0);
  assert.ok(again.kind === "unhealthy" && again.problems.some((p) => /^rules:/.test(p)));
  assert.deepEqual(jitCalls, [0]);
  // Restored (nft -f worked and the listing verifies): jobs resume, the halt is cleared.
  knobs.listing = undefined;
  d.registry.containers.delete("sdrr-job-1-otherjob");
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  assert.equal(d.registry.halt, null);
}));

test("S4: a weakened (not missing) table mid-job also stops the job", () => withTmp(async (dir) => {
  const knobs: HostKnobs = {};
  knobs.duringJob = async () => { knobs.listing = { inet: FIXTURE_INET.replace("1.1.1.2, 9.9.9.9", "1.1.1.2, 8.8.8.8, 9.9.9.9"), bridge: FIXTURE_BRIDGE }; await new Promise((r) => setTimeout(r, 60)); };
  const { d, host } = await setup(dir, knobs, { rulesPollMs: 5 });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /rules: set resolvers4 differs/.test(p)), JSON.stringify(r));
  assert.ok(host.killed.includes("sdrr-job-0-id2x"));
}));

// ---------------------------------------------------------------- preflight odds and ends

test("preflight: 0 bytes free is below the floor (not 'unknown'); a RAM-backed scratch is refused", () => withTmp(async (dir) => {
  const zero = await setup(dir, {}, { free: () => 0 });
  const r = await runOneJob(zero.d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /free disk 0 GiB is below twice/.test(p)), JSON.stringify(r));
  assert.deepEqual(zero.jitCalls, []);
  for (const magic of [0x01021994, 0x858458f6]) {
    const ram = await setup(dir, {}, { fsType: () => magic });
    const r2 = await runOneJob(ram.d, CONFIG, 0);
    assert.ok(r2.kind === "unhealthy" && r2.problems.some((p) => /RAM filesystem/.test(p)), JSON.stringify(r2));
    assert.deepEqual(ram.jitCalls, []);
  }
  const unreadable = await setup(dir, {}, { fsType: () => { throw new Error("ENOENT"); } });
  const r3 = await runOneJob(unreadable.d, CONFIG, 0);
  assert.ok(r3.kind === "unhealthy" && r3.problems.some((p) => /can't read the scratch filesystem type/.test(p)));
}));

test("mirror overrides: the job container gets the registry env the mirrors say; a bad one never starts a job", () => withTmp(async (dir) => {
  const env = { NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/", PIP_TRUSTED_HOST: "" };
  const { d, host } = await setup(dir, {}, { jobEnv: () => env });
  assert.equal((await runOneJob(d, CONFIG, 0)).kind, "done");
  const job = [...host.containers].find(([n]) => !n.startsWith("sdrr-job-st-"))![1];
  assert.equal(job[job.indexOf("NPM_CONFIG_REGISTRY=https://registry.npmjs.org/") - 1], "-e");
  assert.ok(job.includes("PIP_TRUSTED_HOST="));
  // The self-test container doesn't get them (it runs no package manager).
  const st = [...host.containers].find(([n]) => n.startsWith("sdrr-job-st-"))![1];
  assert.ok(!st.some((a) => a.startsWith("NPM_CONFIG_REGISTRY=")));
  // Something that isn't a registry override: the job never starts (fail closed).
  const bad = await setup(dir, {}, { jobEnv: () => ({ NODE_OPTIONS: "--require /tmp/x.js" }) });
  const r = await runOneJob(bad.d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /NODE_OPTIONS isn't one of the job's fixed or registry variables/.test(p)), JSON.stringify(r));
  assert.ok(![...bad.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "only the self-test ran");
}));

// ---------------------------------------------------------------- broker errors on /jit (shared contract)

/** An Agent over the job setup: a real preflight against the fake host, /jit answering `jit`. */
async function agentOver(dir: string, jit: (slot: number) => Promise<RunnerJit>, heartbeat: (r: HeartbeatRequest) => Promise<HeartbeatResponse> = async () => ({ status: "approved", paused_by_watchdog: false }), over: Partial<JobDeps> = {}, k: HostKnobs = {}) {
  const s = await setup(dir, k, { jit, ...over });
  const statuses: Status[] = [];
  const beats: HeartbeatRequest[] = [];
  const d: AgentDeps = {
    ...s.d, heartbeat: async (r) => { beats.push(r); return heartbeat(r); }, uploadEntry: async () => ({}),
    writeStatus: (st) => { statuses.push(st); }, sleep: async () => undefined, random: () => 0.5,
    mirrors: { checkQuotas: async () => [] },
  };
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 2, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: CONFIG });
  assert.equal(await agent.startup(), true); // sweep, first preflight, first heartbeat (approved: no hold)
  if (agent.waitingFor === null) assert.equal(agent.brokerHold, null); // (still waiting for an image: no heartbeat yet, B3)
  return { ...s, agent, statuses, beats };
}

/** The broker's health transitions on /heartbeat (broker/src/app.ts), recorded. */
function brokerHealth() {
  let status: "approved" | "unhealthy" = "approved";
  const flips: string[] = [];
  const heartbeat = async (r: HeartbeatRequest): Promise<HeartbeatResponse> => {
    const healthy = r.healthy && r.isolation === "ok";
    if (healthy && status === "unhealthy") { status = "approved"; flips.push("unhealthy->approved"); }
    else if (!healthy && status === "approved") { status = "unhealthy"; flips.push("approved->unhealthy"); }
    return { status, paused_by_watchdog: false };
  };
  return { heartbeat, flips, status: () => status };
}

test("start-up: the first heartbeat waits for the first preflight and carries its real result; the broker never flaps", () => withTmp(async (dir) => {
  const b = brokerHealth();
  const s = await setup(dir);
  const beats: HeartbeatRequest[] = [];
  const d: AgentDeps = {
    ...s.d, heartbeat: async (r) => { beats.push(r); return b.heartbeat(r); }, uploadEntry: async () => ({}), writeStatus: () => undefined,
    sleep: async () => undefined, random: () => 0.5, mirrors: { checkQuotas: async () => [] },
  };
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 1, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: CONFIG });
  // Before anything is checked, the heartbeat loop sends nothing.
  assert.equal(await agent.heartbeatOnce(), null);
  assert.equal(beats.length, 0);
  assert.equal(await agent.startup(), true);
  assert.equal(beats.length, 1);
  assert.deepEqual([beats[0]!.healthy, beats[0]!.isolation], [true, "ok"], "the first heartbeat is the real preflight result");
  assert.ok(s.host.containers.size >= 1, "the self-test ran before that heartbeat");
  // The first job goes straight through: no 403 from a self-inflicted "unhealthy".
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "done");
  await agent.heartbeatOnce();
  assert.deepEqual(b.flips, [], "never approved -> unhealthy -> approved");
}));

test("start-up: a machine whose first preflight fails says so in its first heartbeat (negative case)", () => withTmp(async (dir) => {
  const b = brokerHealth();
  const knobs: HostKnobs = { listing: { inet: FIXTURE_INET.replace("1.1.1.2, 9.9.9.9", "1.1.1.2, 8.8.8.8, 9.9.9.9"), bridge: FIXTURE_BRIDGE } };
  const s = await setup(dir, knobs);
  const beats: HeartbeatRequest[] = [];
  const d: AgentDeps = {
    ...s.d, heartbeat: async (r) => { beats.push(r); return b.heartbeat(r); }, uploadEntry: async () => ({}), writeStatus: () => undefined,
    sleep: async () => undefined, mirrors: { checkQuotas: async () => [] },
  };
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 1, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: CONFIG });
  await agent.startup();
  assert.deepEqual([beats[0]!.healthy, beats[0]!.isolation], [false, "failed"]);
  assert.match(beats[0]!.detail, /rules: set resolvers4 differs/);
  assert.deepEqual(s.jitCalls, []);
  assert.deepEqual(b.flips, ["approved->unhealthy"], "a real problem is reported, once");
}));

test("brokerErrorAction follows isRetryableBrokerError for every code in the shared contract", () => {
  // The agent's sticky slot code is the broker's own (#42), with its status.
  assert.ok((BROKER_ERROR_CODES as string[]).includes(SLOT_OUT_OF_RANGE));
  assert.equal(ERROR_HTTP_STATUS[SLOT_OUT_OF_RANGE], 409);
  assert.equal(brokerErrorAction(SLOT_OUT_OF_RANGE, 409), "slot");
  for (const code of BROKER_ERROR_CODES) {
    // slot_out_of_range (#40 B2) joins the contract with the broker fix: sticky for that slot, whatever its retryability.
    const want = (code as string) === SLOT_OUT_OF_RANGE ? "slot" : code === "unauthorized" || code === "forbidden" ? "refused" : code === "outdated" ? "outdated" : isRetryableBrokerError(code) ? "retry" : "fault";
    assert.equal(brokerErrorAction(code, ERROR_HTTP_STATUS[code]), want, code);
  }
  // The ones the agent must handle, spelled out (not only derived).
  for (const c of ["slot_busy", "rack_paused", "rack_full", "rate_limited", "github_error", "storage_error", "internal"]) assert.equal(brokerErrorAction(c, 503), "retry", c);
  for (const c of ["unauthorized", "forbidden"]) assert.equal(brokerErrorAction(c, 401), "refused", c);
  assert.equal(brokerErrorAction("outdated", 409), "outdated", "not retried like slot_busy, not a refusal of the machine");
  for (const c of ["bad_request", "not_configured", "not_found", "conflict"]) assert.equal(brokerErrorAction(c, 400), "fault", c);
  // No HTTP answer: the network or the broker is down.
  assert.equal(brokerErrorAction(null, null), "retry");
  // Client-side codes: an edge 5xx / 429 page is upstream trouble, anything else a fault.
  assert.equal(brokerErrorAction("bad_json", 502), "retry");
  assert.equal(brokerErrorAction("http_error", 429), "retry");
  assert.equal(brokerErrorAction("bad_response", 200), "fault");
  assert.equal(brokerErrorAction("bad_json", 404), "fault");
});

test("afterOutcome: retryable broker errors back off with jitter (between half and all of the step), refusals pause", () => {
  const be = (code: string | null, status: number | null = null) => ({ kind: "broker_error" as const, error: "x", code, status });
  const lo = afterOutcome(be("rack_full", 503), 240_000, () => 0);
  const hi = afterOutcome(be("rack_full", 503), 240_000, () => 0.999999);
  assert.deepEqual([lo.backoff, lo.state], [480_000, "backoff"]);
  assert.equal(lo.waitMs, 240_000);
  assert.ok(hi.waitMs > 479_000 && hi.waitMs <= 480_000);
  assert.equal(jittered(1000, () => 7), 1000, "random clamped");
  assert.deepEqual(afterOutcome(be("forbidden", 403), 240_000, () => 0.5), { waitMs: PAUSED_POLL_MS, backoff: 0, state: "paused" });
  assert.equal(afterOutcome(be("bad_request", 400), 0, () => 1).state, "unhealthy");
});

for (const [code, status] of [["slot_busy", 409], ["rack_paused", 503], ["rack_full", 503], ["rate_limited", 429], ["github_error", 502], ["storage_error", 502], ["internal", 500]] as const) {
  test(`agent: /jit ${code} backs off with jitter and the machine stays healthy`, () => withTmp(async (dir) => {
    const { agent, jitCalls, statuses } = await agentOver(dir, async () => { throw new BrokerError(status, code, "try later"); });
    const r = await agent.slotOnce(0, 0);
    assert.equal(r.outcome.kind, "broker_error");
    assert.deepEqual([r.backoff, r.waitMs], [BACKOFF_MIN_MS, BACKOFF_MIN_MS * 0.75], "30 s step, jitter 0.5");
    assert.equal(agent.brokerRefusal, null);
    const st = statuses.at(-1)!;
    assert.equal(st.health, "healthy");
    assert.deepEqual(st.problems, []);
    assert.equal(st.slots[0]!.state, "backoff");
    // The next try asks again.
    await agent.slotOnce(0, r.backoff);
    assert.deepEqual(jitCalls, [0, 0]);
  }));
}

test("agent: no HTTP answer from the broker is retryable too (network down)", () => withTmp(async (dir) => {
  const { agent, statuses } = await agentOver(dir, async () => { throw new TypeError("fetch failed"); });
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind === "broker_error" && r.outcome.code, null);
  assert.equal(statuses.at(-1)!.health, "healthy");
  assert.equal(statuses.at(-1)!.slots[0]!.state, "backoff");
}));

for (const [code, status] of [["unauthorized", 401], ["forbidden", 403]] as const) {
  test(`agent: /jit ${code} stops every slot asking for jobs and reports it until the broker status changes`, () => withTmp(async (dir) => {
    let answer: HeartbeatResponse = { status: "approved", paused_by_watchdog: false };
    const { agent, jitCalls, statuses, beats } = await agentOver(dir, async () => { throw new BrokerError(status, code, "machine is suspended"); }, async () => answer);
    const r = await agent.slotOnce(0, 0);
    assert.deepEqual([r.waitMs, r.backoff], [PAUSED_POLL_MS, 0]);
    assert.ok(agent.brokerRefusal);
    // Neither this slot nor the other one asks again.
    assert.deepEqual((await agent.slotOnce(0, 0)).outcome, { kind: "paused" });
    assert.deepEqual((await agent.slotOnce(1, 0)).outcome, { kind: "paused" });
    assert.deepEqual(jitCalls, [0]);
    // Reported: status file and heartbeat detail.
    const st = statuses.at(-1)!;
    assert.equal(st.paused, true);
    assert.ok(st.problems.some((p) => new RegExp(`refused this machine \\(${code}\\)`).test(p)), JSON.stringify(st.problems));
    await agent.heartbeatOnce(); // same status: the refusal stands
    assert.ok(agent.brokerRefusal);
    assert.match(beats.at(-1)!.detail, new RegExp(code));
    // ...but it isn't a health problem: reporting unhealthy would make the
    // broker refuse /jit for THAT, and the two would hold each other up forever.
    assert.equal(beats.at(-1)!.healthy, true);
    assert.equal(st.health, "healthy");
    // A changed status lifts it.
    answer = { status: "unhealthy", paused_by_watchdog: false };
    await agent.heartbeatOnce();
    assert.equal(agent.brokerRefusal, null);
  }));
}

test("agent: a non-retryable broker error (bad_request) is reported unhealthy and backed off", () => withTmp(async (dir) => {
  const { agent, statuses, jitCalls } = await agentOver(dir, async () => { throw new BrokerError(400, "bad_request", "slot 1 is beyond this machine's 1 slot(s)"); });
  const r = await agent.slotOnce(1, 0);
  assert.equal(r.backoff, BACKOFF_MIN_MS);
  assert.equal(agent.brokerRefusal, null, "not a refusal: it keeps trying, slowly");
  const st = statuses.at(-1)!;
  assert.equal(st.health, "unhealthy");
  assert.ok(st.problems.some((p) => /bad_request/.test(p)));
  assert.equal(st.slots[1]!.state, "unhealthy");
  await agent.slotOnce(1, r.backoff);
  assert.deepEqual(jitCalls, [1, 1]);
}));

test("preflight re-decides the foreign-forward drop every time: Docker's FORWARD drop goes away -> the drop comes back (fail closed)", () => withTmp(async (dir) => {
  const k: HostKnobs = { chains: nftChains([DOCKER_FORWARD_DROP]) };
  let record = "1";
  const { d, host, log } = await setup(dir, k);
  d.forwardDrop = () => decideForwardDrop(host.exec, () => manifestWith(record));
  const c: JobConfig = { ...CONFIG, spec: spec() };
  const rules = () => readFileSync(join(dir, "sdrr.nft"), "utf8");
  // "1" + Docker's FORWARD policy drop: no drop loaded, and the verifier expects none.
  assert.equal((await runOneJob(d, c, 0)).kind, "done");
  assert.equal(c.spec.dropForeignForward, false);
  assert.ok(!rules().includes(FOREIGN_FORWARD_DROP));
  assert.ok(log.lines.some((l) => /foreign forwarding: now left alone .*ip filter FORWARD/.test(l)));
  // The owner uninstalls Docker: no other drop policy. The next preflight puts the drop back.
  k.chains = nftChains();
  assert.equal((await runOneJob(d, c, 0)).kind, "done");
  assert.equal(c.spec.dropForeignForward, true);
  assert.ok(rules().includes(FOREIGN_FORWARD_DROP));
  // The ruleset can't be read: drop.
  k.chains = nftChains([DOCKER_FORWARD_DROP]);
  assert.equal((await runOneJob(d, c, 0)).kind, "done");
  assert.equal(c.spec.dropForeignForward, false);
  k.chainsFail = true;
  assert.equal((await runOneJob(d, c, 0)).kind, "done");
  assert.equal(c.spec.dropForeignForward, true);
  // "0": drop, even with Docker's policy.
  k.chainsFail = false;
  record = "0";
  assert.equal((await runOneJob(d, c, 0)).kind, "done");
  assert.equal(c.spec.dropForeignForward, true);
  // A decision that throws, or none wired: drop.
  record = "1";
  d.forwardDrop = async () => { throw new Error("boom"); };
  await runOneJob(d, { ...c, spec: spec({ dropForeignForward: false }) }, 0).then((r) => assert.equal(r.kind, "done"));
  delete d.forwardDrop;
  const c2: JobConfig = { ...CONFIG, spec: spec({ dropForeignForward: false }) };
  assert.equal((await runOneJob(d, c2, 0)).kind, "done");
  assert.equal(c2.spec.dropForeignForward, true);
}));

test("preflight: rules loaded without the drop, but the decision now says drop -> verified against the decision (negative case)", () => withTmp(async (dir) => {
  // nft -f "loads" but the listing stays the one WITHOUT the drop (e.g. a stale table): verification must fail.
  const { FIXTURE_INET_NO_DROP } = await import("./fakehost.ts");
  const k: HostKnobs = { chains: nftChains(), listing: { inet: FIXTURE_INET_NO_DROP, bridge: FIXTURE_BRIDGE } };
  const { d, host, jitCalls } = await setup(dir, k);
  d.forwardDrop = () => decideForwardDrop(host.exec, () => manifestWith("1"));
  const r = await runOneJob(d, { ...CONFIG, spec: spec({ dropForeignForward: false }) }, 0);
  assert.equal(r.kind, "unhealthy");
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /^rules: .*chain forward lacks/.test(p)));
  assert.deepEqual(jitCalls, [], "never asks for a job");
}));

test("a runner whose rack label isn't this machine's live tier is never started (both ways)", () => withTmp(async (dir) => {
  // Enrolled as standard (broker mints sd-rack), but the RAM now makes it small.
  const drift = await setup(dir, {}, { jit: async () => JIT });
  const r = await runOneJob(drift.d, { ...CONFIG, rackLabel: "sd-rack-small" }, 0);
  assert.ok(r.kind === "refused" && /labelled sdrr-abcdefghij-0-7 sd-rack, but this machine's RAM now makes it sd-rack-small: no runner started/.test(r.problems[0]!), JSON.stringify(r));
  // Enrolled as small, measured standard now: still refused (small-tier settings vs what the label promises).
  const up = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: ["self-hosted", "sd-rack-small", "linux", "x64"] }) });
  const r2 = await runOneJob(up.d, CONFIG, 0);
  assert.ok(r2.kind === "refused" && /sd-rack-small, but this machine's RAM now makes it sd-rack/.test(r2.problems[0]!), JSON.stringify(r2));
  // No rack label at all.
  const none = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: ["self-hosted", "linux", "x64"] }) });
  const r3 = await runOneJob(none.d, CONFIG, 0);
  assert.ok(r3.kind === "refused" && /without a rack label/.test(r3.problems[0]!), JSON.stringify(r3));
  for (const s of [drift, up, none]) assert.ok(![...s.host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "only the self-test ran");
  // Matching small tier: the job runs.
  const ok = await setup(dir, {}, { jit: async () => ({ ...JIT, labels: ["self-hosted", "sd-rack-small", "linux", "x64"] }) });
  const r4 = await runOneJob(ok.d, { ...CONFIG, rackLabel: "sd-rack-small" }, 0);
  assert.equal(r4.kind, "done", JSON.stringify(r4));
}));

test("#25: the DNS cache not running stops jobs before the self-test and before any /jit; mirrors are ensured only after the rules verify", () => withTmp(async (dir) => {
  const order: string[] = [];
  const down = await setup(dir, {}, { ensureMirrors: async () => { order.push("ensure"); return ["the rack DNS cache isn't running: couldn't start it: boom"]; } });
  const r = await runOneJob(down.d, CONFIG, 0);
  assert.deepEqual(r, { kind: "unhealthy", problems: ["mirrors: the rack DNS cache isn't running: couldn't start it: boom"] });
  assert.deepEqual(down.jitCalls, [], "no /jit");
  assert.equal(down.host.containers.size, 0, "not even the self-test container ran");
  // ensure() throwing is a problem too (fail closed), never a crash.
  const boom = await setup(dir, {}, { ensureMirrors: async () => { throw new Error("engine went away"); } });
  const r2 = await runOneJob(boom.d, CONFIG, 0);
  assert.ok(r2.kind === "unhealthy" && /mirrors: couldn't check them: engine went away/.test(r2.problems[0]!), JSON.stringify(r2));
  assert.deepEqual(boom.jitCalls, []);
  // The rules don't load: no mirror is (re)started at all.
  const norules = await setup(dir, { nftLoadFails: true }, { ensureMirrors: async () => { order.push("ensure-without-rules"); return []; } });
  const r3 = await runOneJob(norules.d, CONFIG, 0);
  assert.equal(r3.kind, "unhealthy");
  assert.deepEqual(order, ["ensure"], "ensure never runs before the rules are verified");
  // All mirrors fine: the job runs as before.
  const ok = await setup(dir, {}, { ensureMirrors: async () => [] });
  assert.equal((await runOneJob(ok.d, CONFIG, 0)).kind, "done");
}));

// ---------------------------------------------------------------- the flavor chain (several img-* labels on one runner)

const PHP_IMAGE = `ghcr.io/saturday-drive/sdrr-php@sha256:${"d".repeat(64)}`;
const WP_IMAGE = `ghcr.io/saturday-drive/sdrr-wp@sha256:${"a".repeat(64)}`;
const E2E_IMAGE_C = `ghcr.io/saturday-drive/sdrr-wp-e2e@sha256:${"e".repeat(64)}`;
const CHAIN_IMAGES = { base: BASE_IMAGE, node: NODE_IMAGE, php: PHP_IMAGE, wp: WP_IMAGE, "wp-e2e": E2E_IMAGE_C } as const;

/** A job setup whose ImageManager wants every chain image; only those in `present` become ready. */
async function chainSetup(dir: string, present: string[], labels: string[]) {
  const host = fakeHost({ presentImages: [...present, ...MIRROR_IMAGES] });
  const images = new ImageManager(new Docker(host.exec), quietLog());
  images.want({ ...CHAIN_IMAGES });
  // Pulls of images not in `present` fail in the fake (digest never appears): not ready.
  await images.refresh();
  return await setup(dir, { presentImages: [...present, ...MIRROR_IMAGES] }, { images, jit: async () => ({ ...JIT, labels: [...JIT.labels, ...labels] }) });
}
const jobImage = (host: { containers: Map<string, string[]> }) =>
  [...host.containers].filter(([n]) => !n.startsWith("sdrr-job-st-")).map(([, a]) => Object.values(CHAIN_IMAGES).find((i) => a.includes(i)));

test("several chain flavors on one runner: the richest ready image runs (it contains every lower flavor)", () => withTmp(async (dir) => {
  const all = Object.values(CHAIN_IMAGES);
  const cases: Array<[string[], string, number]> = [
    [["img-node", "img-php"], PHP_IMAGE, 7.1],
    [["img-php", "img-wp"], WP_IMAGE, 7.1],
    [["img-wp", "img-php", "img-node"], WP_IMAGE, 7.1], // order doesn't matter
    [["img-node", "img-php", "img-wp", "img-wp-e2e"], E2E_IMAGE_C, 7.1], // 8 GB class: what deriveLabels gives with all five ready
    [["img-node", "img-php", "img-wp"], WP_IMAGE, 3.5], // below the wp-e2e floor deriveLabels never adds img-wp-e2e: the richest is wp
  ];
  for (const [labels, want, ramGib] of cases) {
    const s = await chainSetup(dir, all, labels);
    const r = await runOneJob(s.d, { ...CONFIG, ramGib }, 0);
    assert.equal(r.kind, "done", `${labels}: ${JSON.stringify(r)}`);
    assert.deepEqual(jobImage(s.host), [want], `${labels}`);
  }
}));

test("chain flavors fail closed: richest not ready, a lower labelled flavor not ready, unknown or off-chain flavors", () => withTmp(async (dir) => {
  const cases: Array<[string[], string[], RegExp]> = [
    // The richest (wp) isn't ready: never falls back to php, which is.
    [[BASE_IMAGE, NODE_IMAGE, PHP_IMAGE], ["img-php", "img-wp"], /img-wp, but that image isn't ready here/],
    // The richest is ready but a lower labelled one (node) isn't: the broker and the machine disagree.
    [[BASE_IMAGE, PHP_IMAGE, WP_IMAGE], ["img-node", "img-php", "img-wp"], /runner labels ask for img-node, but that image isn't ready here \(the broker labels from the last heartbeat\)/],
    [[BASE_IMAGE, NODE_IMAGE, WP_IMAGE], ["img-php", "img-wp"], /runner labels ask for img-php, but that image isn't ready/],
    // A flavor that isn't on the chain (a future android image, or anything unknown): refused, whatever else is labelled.
    [Object.values(CHAIN_IMAGES), ["img-android"], /img-android is not a rack image flavor/],
    [Object.values(CHAIN_IMAGES), ["img-wp", "img-android"], /img-android is not a rack image flavor/],
    [Object.values(CHAIN_IMAGES), ["img-constructor"], /img-constructor is not a rack image flavor/],
  ];
  for (const [present, labels, re] of cases) {
    const s = await chainSetup(dir, present, labels);
    const r = await runOneJob(s.d, CONFIG, 0);
    assert.ok(r.kind === "refused" && re.test(r.problems[0]!), `${labels}: ${JSON.stringify(r)}`);
    assert.deepEqual(jobImage(s.host), [], `${labels}: no job container started`);
  }
}));

test("flavorFor: the richest labelled chain flavor; base with none; labelledFlavors drops duplicates", () => {
  assert.equal(flavorFor(["self-hosted", "sd-rack", "linux"]), "base");
  assert.equal(flavorFor(["img-node", "img-php"]), "php");
  assert.equal(flavorFor(["img-php", "img-php", "img-node"]), "php");
  assert.equal(flavorFor(["img-node", "img-php", "img-wp", "img-wp-e2e"]), "wp-e2e");
  assert.ok("error" in (flavorFor(["img-php", "img-bogus"]) as object));
  assert.deepEqual(labelledFlavors(["linux", "img-php", "img-node", "img-php"]), ["php", "node"]);
});

// ---------------------------------------------------------------- #40 B1: the job limit counts the job, not the warm runner's idle time

const MIN = 60_000, HOUR = 3_600_000;
const T0 = Date.parse("2026-11-19T10:00:00Z");
const WORKER_LOG = "Worker_20261119-100000-utc.log";

/**
 * One warm runner on a FAKE clock. The fake `docker wait` calls duringJob,
 * which steps the clock by `stepMs` and, at `jobStartsAfter` (from the
 * container start), writes the runner's Worker_*.log as a real job start
 * would. After each step it waits until the phase watchdog has looked at
 * that time (it reads d.now()), so the clock and the watchdog stay in step
 * under any CI load. Returns when the container was killed (killedAfter =
 * fake time from its start) or after `until`.
 */
async function clockedJob(dir: string, cfg: Partial<JobConfig>, o: { stepMs: number; jobStartsAfter: number | null; until: number }, k: HostKnobs = {}) {
  let clock = T0;
  let looks = 0;
  let host: ReturnType<typeof fakeHost> | null = null;
  let killedAfter: number | null = null;
  let watchdogSeen = true;
  const duringJob = async () => {
    const name = [...host!.containers.keys()].find((n) => !n.startsWith("sdrr-job-st-"))!;
    const diag = host!.containers.get(name)!.find((a) => a.endsWith(":/home/runner/_diag"))!.split(":")[0]!;
    const warm = clock;
    while (clock - warm < o.until) {
      clock += o.stepMs;
      if (o.jobStartsAfter !== null && clock - warm >= o.jobStartsAfter && !existsSync(join(diag, WORKER_LOG))) writeFileSync(join(diag, WORKER_LOG), "worker\n");
      const seen = looks;
      // Without a phase watchdog nothing reads the clock: stop waiting for one after the first miss.
      const end = Date.now() + (watchdogSeen ? 2000 : 0);
      while (looks === seen && Date.now() < end) await new Promise((r) => setTimeout(r, 1));
      if (looks === seen) watchdogSeen = false;
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the kill it may have sent
      if (host!.killed.includes(name) || !host!.alive.has(name)) { killedAfter = clock - warm; return; } // killed, or force-removed
    }
  };
  const s = await setup(dir, { ...k, duringJob }, { now: () => { looks++; return clock; }, phasePollMs: 1 });
  host = s.host;
  const r = await runOneJob(s.d, { ...CONFIG, ...cfg }, 0);
  return { r, killedAfter: killedAfter as number | null, s };
}

test("B1: an idle warm runner reaches the idle cap and is recycled (stopped, no job killed); the next one gets a fresh preflight and self-test", () => withTmp(async (dir) => {
  const { r, killedAfter, s } = await clockedJob(dir, { jobMaxMs: 6 * HOUR }, { stepMs: MIN, jobStartsAfter: null, until: 2 * HOUR });
  assert.equal(killedAfter, RUNNER_IDLE_MAX_MS, "stopped exactly at the idle cap (45 min), not at the 6 h job limit");
  assert.equal(RUNNER_IDLE_MAX_MS, 45 * MIN);
  assert.ok(r.kind === "done" && r.exit === "idle", JSON.stringify(r));
  assert.deepEqual(afterOutcome(r, 0), { waitMs: 0, backoff: 0, state: "cleaning" }, "straight to the next warm runner");
  assert.deepEqual(await scratchLeft(join(dir, "scratch")), [], "its container and scratch are gone");
  // Recycling = a new runOneJob: the whole preflight again, with a new self-test container.
  const selftests = () => [...s.host.containers.keys()].filter((n) => n.startsWith("sdrr-job-st-")).length;
  const before = selftests();
  const nftBefore = s.host.exec.calls.filter((c) => c.cmd === "nft" && c.args[0] === "-f").length;
  s.host.killed.length = 0;
  await runOneJob(s.d, { ...CONFIG, idleMaxMs: 10 * MIN, jobMaxMs: 6 * HOUR }, 0); // (the fake clock no longer moves: this one exits 0)
  assert.equal(selftests(), before + 1, "a fresh self-test before the next runner");
  assert.equal(s.host.exec.calls.filter((c) => c.cmd === "nft" && c.args[0] === "-f").length, nftBefore + 1, "the rules re-applied");
}));

test("B1: a job that starts at 5h50m of idle gets its FULL job limit, counted from its start (not from the container start)", () => withTmp(async (dir) => {
  // An idle cap as long as the job limit, so the 5h50m start of the issue can happen at all.
  const { r, killedAfter } = await clockedJob(dir, { idleMaxMs: 6 * HOUR, jobMaxMs: 6 * HOUR }, { stepMs: 10 * MIN, jobStartsAfter: 5 * HOUR + 50 * MIN, until: 14 * HOUR });
  assert.equal(killedAfter, 5 * HOUR + 50 * MIN + 6 * HOUR, "not at 6 h after the container start (10 min into the job): 6 h after the job began");
  assert.ok(r.kind === "done" && r.exit === "timeout", JSON.stringify(r));
}));

test("B1: with the default idle cap, a job starting at 44 min idle runs its full limit; a job that ends on its own is never killed", () => withTmp(async (dir) => {
  const late = await clockedJob(dir, { jobMaxMs: 2 * HOUR }, { stepMs: MIN, jobStartsAfter: 44 * MIN, until: 4 * HOUR });
  assert.equal(late.killedAfter, 44 * MIN + 2 * HOUR, "the idle cap doesn't touch a job that started before it");
  assert.ok(late.r.kind === "done" && late.r.exit === "timeout");
  const ends = await clockedJob(mkd(join(dir, "b")), { jobMaxMs: 2 * HOUR }, { stepMs: MIN, jobStartsAfter: 30 * MIN, until: 90 * MIN });
  assert.equal(ends.killedAfter, null);
  assert.ok(ends.r.kind === "done" && ends.r.exit === 0, JSON.stringify(ends.r));
}));

test("B1: jobStarted is true only for a runner Worker_*.log in a real diag dir (negative cases: none, Runner_ only, odd names, a symlinked diag)", () => withTmp(async (dir) => {
  const log = quietLog();
  const scratch = join(dir, "s");
  mkdirSync(scratch);
  assert.equal(jobStarted(scratch, log), false, "no diag dir");
  mkdirSync(join(scratch, "diag"));
  writeFileSync(join(scratch, "diag", "Runner_20261119-100000-utc.log"), "listening\n");
  assert.equal(jobStarted(scratch, log), false, "the listener alone is idle");
  writeFileSync(join(scratch, "diag", "Worker_ x.log"), "");
  mkdirSync(join(scratch, "diag", "Worker_dir"));
  assert.equal(jobStarted(scratch, log), false, "names the runner never writes don't count");
  writeFileSync(join(scratch, "diag", WORKER_LOG), "");
  assert.equal(jobStarted(scratch, log), true);
  // diag replaced by a symlink to a dir that has a Worker log: refused, never followed.
  const other = join(dir, "other");
  mkdirSync(join(other, "diag"), { recursive: true });
  writeFileSync(join(other, "diag", WORKER_LOG), "");
  const linked = join(dir, "l");
  mkdirSync(linked);
  symlinkSync(join(other, "diag"), join(linked, "diag"));
  assert.equal(jobStarted(linked, log), false);
}));

// ---------------------------------------------------------------- #40 B2: refusals after a mint are sticky


/** The broker's side of the old loop: heartbeats move approved <-> unhealthy (an alert each time), /jit is forbidden while unhealthy, mints are counted. */
function brokerLoop(answer: (slot: number) => RunnerJit | Error) {
  const b = brokerHealth();
  const mints: number[] = [];
  const jit = async (slot: number): Promise<RunnerJit> => {
    if (b.status() !== "approved") throw new BrokerError(403, "forbidden", `machine is ${b.status()}; only approved machines get JIT configs`);
    const a = answer(slot);
    if (a instanceof Error) throw a;
    mints.push(slot);
    return a;
  };
  return { ...b, jit, mints };
}

test("B2: a runner refused after its mint (labels for another RAM tier) holds its slot: no health flap, no alert storm, no runner minted every minute", () => withTmp(async (dir) => {
  let clock = T0;
  const small: RunnerJit = { ...JIT, labels: ["self-hosted", "sd-rack-small", "linux", "x64"] }; // enrolled small, now measured sd-rack
  const loop = brokerLoop(() => small);
  const { agent, statuses, beats, host } = await agentOver(dir, loop.jit, loop.heartbeat, { now: () => clock });
  const jobRuns = () => [...host.containers.keys()].filter((n) => !n.startsWith("sdrr-job-st-")).length;
  // Ten rounds of the slot loop and the heartbeat loop (what used to be an alert and a wasted runner every round or two).
  for (let i = 0; i < 10; i++) {
    const r = await agent.slotOnce(0, 0);
    if (i === 0) assert.equal(r.outcome.kind, "refused");
    else assert.deepEqual(r.outcome, { kind: "paused" }, `round ${i}: the slot holds`);
    assert.equal(r.waitMs, REFUSED_POLL_MS);
    clock += r.waitMs;
    await agent.heartbeatOnce();
  }
  assert.deepEqual(loop.mints, [0], "one runner minted, not one per round");
  assert.deepEqual(loop.flips, [], "never approved -> unhealthy -> approved (each flip was an admin alert)");
  assert.ok(beats.every((b) => b.healthy && b.isolation === "ok"), "the machine itself is fine");
  assert.match(beats.at(-1)!.detail, /REFUSED \(slot 0, no jobs until it changes\): the broker labelled .* sd-rack-small, but this machine's RAM now makes it sd-rack/);
  const st = statuses.at(-1)!;
  assert.equal(st.health, "healthy");
  assert.equal(st.slots[0]!.state, "paused");
  assert.ok(st.problems.some((p) => /^REFUSED \(slot 0/.test(p)), JSON.stringify(st.problems));
  assert.equal(jobRuns(), 0, "no runner container ever started");
  // Something relevant changes: an image becomes ready -> it asks again (once).
  agent.d.images.want({ wp: WP_IMAGE });
  host.present.add(WP_IMAGE);
  await agent.d.images.refresh();
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "refused");
  assert.deepEqual(loop.mints, [0, 0]);
  assert.deepEqual((await agent.slotOnce(0, 0)).outcome, { kind: "paused" });
  // Nothing changes for REFUSED_RETRY_MS: one more try, then it holds again.
  clock += REFUSED_RETRY_MS;
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "refused");
  assert.deepEqual(loop.mints, [0, 0, 0]);
  assert.deepEqual(loop.flips, []);
}));

test("B2: /jit slot_out_of_range is sticky for THAT slot only; the other slot keeps running jobs and the machine stays healthy", () => withTmp(async (dir) => {
  const loop = brokerLoop((slot) => (slot === 1 ? new BrokerError(409, SLOT_OUT_OF_RANGE, "slot 1 is beyond this machine's 1 slot(s)") : JIT));
  const asked: number[] = [];
  const { agent, statuses, beats } = await agentOver(dir, async (slot) => { asked.push(slot); return loop.jit(slot); }, loop.heartbeat);
  for (let i = 0; i < 5; i++) {
    const r1 = await agent.slotOnce(1, 0);
    assert.equal(r1.waitMs, REFUSED_POLL_MS);
    assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "done", `round ${i}: slot 0 still serves jobs`);
    await agent.heartbeatOnce();
  }
  assert.equal(asked.filter((s) => s === 1).length, 1, "slot 1 asked once");
  assert.equal(asked.filter((s) => s === 0).length, 5);
  assert.deepEqual(loop.flips, []);
  assert.ok(beats.every((b) => b.healthy));
  const st = statuses.at(-1)!;
  assert.equal(st.health, "healthy");
  assert.equal(st.paused, false, "one slot of two holds: the machine isn't paused");
  assert.ok(st.problems.some((p) => /^REFUSED \(slot 1, .*broker counts fewer slots .*re-enroll/.test(p)), JSON.stringify(st.problems));
  assert.equal(brokerErrorAction(SLOT_OUT_OF_RANGE, 409), "slot");
  assert.deepEqual(afterOutcome({ kind: "broker_error", error: "x", code: SLOT_OUT_OF_RANGE, status: 409 }, 0), { waitMs: REFUSED_POLL_MS, backoff: 0, state: "paused" });
}));

test("B2: every post-mint refusal kind holds (flavor not ready, off-chain labels); a real fault is still unhealthy and backs off (negative case)", () => withTmp(async (dir) => {
  for (const [what, labels] of [["image-not-ready", ["self-hosted", "sd-rack", "linux", "x64", "img-php"]], ["off-chain", ["self-hosted", "sd-rack", "linux", "x64", "img-android"]]] as const) {
    const loop = brokerLoop(() => ({ ...JIT, labels: [...labels] }));
    const { agent } = await agentOver(mkd(join(dir, what)), loop.jit, loop.heartbeat);
    for (let i = 0; i < 4; i++) { await agent.slotOnce(0, 0); await agent.heartbeatOnce(); }
    assert.deepEqual(loop.mints, [0], what);
    assert.deepEqual(loop.flips, [], what);
  }
  const fault = brokerLoop(() => new BrokerError(400, "bad_request", "nope"));
  const { agent } = await agentOver(mkd(join(dir, "fault")), fault.jit, fault.heartbeat);
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.backoff, BACKOFF_MIN_MS);
  assert.equal(agent.refusals.size, 0, "not sticky: a fault isn't a refusal");
  assert.equal(agent.status().health, "unhealthy");
}));

// ---------------------------------------------------------------- #40 B3: image refresh before the first preflight; "not ready" is waiting

test("B3: start-up awaits the image round already pulling before its first preflight: the first heartbeat is healthy, never a missing-image flap", () => withTmp(async (dir) => {
  const b = brokerHealth();
  const s = await setup(dir, { presentImages: [NODE_IMAGE, ...MIRROR_IMAGES] });
  // The base image arrives 40 ms into its pull (run() starts the image loop next to start-up).
  const inner = s.host.exec.run.bind(s.host.exec);
  s.host.exec.run = async (cmd, args, o) => {
    if (cmd === "docker" && args[2] === "pull" && args.at(-1) === BASE_IMAGE) { await new Promise((r) => setTimeout(r, 40)); s.host.present.add(BASE_IMAGE); return { code: 0, stdout: "", stderr: "" }; }
    return inner(cmd, args, o);
  };
  const beats: HeartbeatRequest[] = [];
  const d: AgentDeps = {
    ...s.d, heartbeat: async (r) => { beats.push(r); return b.heartbeat(r); }, uploadEntry: async () => ({}), writeStatus: () => undefined,
    sleep: async () => undefined, random: () => 0.5, mirrors: { checkQuotas: async () => [] },
  };
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 1, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: CONFIG });
  const background = agent.d.images.refresh(); // the background loop's first round, already running
  assert.equal(await agent.startup(), true);
  await background;
  assert.equal(agent.d.images.ready("base"), BASE_IMAGE);
  assert.deepEqual([beats[0]!.healthy, beats[0]!.isolation], [true, "ok"], beats[0]!.detail);
  assert.deepEqual(b.flips, []);
}));

test("B3: a base image not ready is a waiting state with a short poll: no rules load, no /jit, never `isolation: failed` or unhealthy", () => withTmp(async (dir) => {
  const { agent, beats, statuses, jitCalls, host } = await agentOver(dir, async () => JIT, undefined, {}, { presentImages: [NODE_IMAGE, ...MIRROR_IMAGES], pullFails: (ref) => ref === BASE_IMAGE });
  const WAIT_RE = /^the base image isn't pulled and verified yet \(last pull failed: .*TLS handshake timeout; retried\)$/;
  assert.match(agent.waitingFor ?? "", WAIT_RE, "start-up's preflight already waits (a network failure is retried, not a fault)");
  const nftLoads = () => host.exec.calls.filter((c) => c.cmd === "nft" && c.args[0] === "-f").length;
  for (let i = 0; i < 3; i++) {
    const r = await agent.slotOnce(0, 0);
    assert.ok(r.outcome.kind === "waiting" && WAIT_RE.test(r.outcome.reason), JSON.stringify(r.outcome));
    assert.deepEqual([r.waitMs, r.backoff], [WAITING_POLL_MS, 0], "short poll, no growing backoff");
  }
  assert.deepEqual(jitCalls, []);
  assert.equal(nftLoads(), 0);
  assert.notEqual(agent.isolation, "failed");
  assert.deepEqual(agent.lastProblems, []);
  await agent.heartbeatOnce();
  assert.ok(!beats.some((b) => b.isolation === "failed" || !b.healthy), JSON.stringify(beats));
  const st = statuses.at(-1)!;
  assert.notEqual(st.health, "unhealthy");
  assert.equal(st.slots[0]!.state, "paused");
  assert.ok(st.problems.some((p) => p.startsWith("waiting: ") && WAIT_RE.test(p.slice("waiting: ".length))), JSON.stringify(st.problems));
  // The image arrives: the next poll runs the full preflight and sends the
  // first heartbeat (a real result now), which lifts the first-heartbeat hold...
  host.present.add(BASE_IMAGE);
  await agent.d.images.refresh();
  const lift = await agent.slotOnce(0, 0);
  assert.deepEqual([lift.outcome.kind, lift.waitMs], ["paused", 0]);
  assert.equal(agent.waitingFor, null);
  assert.equal(agent.brokerHold, null);
  assert.deepEqual([beats.at(-1)!.healthy, beats.at(-1)!.isolation], [true, "ok"]);
  assert.deepEqual(jitCalls, [], "still no /jit while it was held");
  // ...and the slot goes straight on to its first job.
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "done");
}));

test("B3: a missing base image next to a real problem is still unhealthy, with both listed (negative case)", () => withTmp(async (dir) => {
  const { d, jitCalls } = await setup(dir, { presentImages: [NODE_IMAGE], pullFails: (ref) => ref === BASE_IMAGE }, { free: () => 12 * GIB });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /below twice/.test(p)) && r.problems.some((p) => /base image isn't pulled/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
}));

// ---------------------------------------------------------------- #40 B4: mirrors busy is waiting, not a fault

test("B4: a preflight whose mirror check gave up (MirrorsBusy) takes no job and waits briefly; the self-test and /jit never run", () => withTmp(async (dir) => {
  const { d, jitCalls, host } = await setup(dir, {}, { ensureMirrors: async () => { throw new MirrorsBusy("another mirror task (a quota round or a purge) is still running after 10 s: retrying soon"); } });
  const pf = await preflight(d, CONFIG);
  assert.equal(pf.ok, false, "fail closed: the DNS cache wasn't checked");
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "waiting" && /^mirrors: another mirror task .* retrying soon$/.test(r.reason), JSON.stringify(r));
  assert.deepEqual(afterOutcome(r, 120_000), { waitMs: WAITING_POLL_MS, backoff: 0, state: "paused" });
  assert.deepEqual(jitCalls, []);
  assert.equal(host.containers.size, 0, "no self-test container either");
}));

// ---------------------------------------------------------------- #40 review (rack-security-reviewer) follow-ups

test("review: container args the checker refuses are UNHEALTHY (an isolation check failing), never a sticky healthy notice", () => withTmp(async (dir) => {
  const loop = brokerLoop(() => JIT);
  const { agent, statuses, host } = await agentOver(dir, loop.jit, loop.heartbeat, { argsProblems: () => ["--privileged is not allowed"] });
  const r = await agent.slotOnce(0, 0);
  assert.ok(r.outcome.kind === "unhealthy" && r.outcome.problems.includes("container args: --privileged is not allowed"), JSON.stringify(r.outcome));
  assert.equal(r.backoff, BACKOFF_MIN_MS);
  assert.equal(agent.refusals.size, 0, "not a sticky refusal");
  assert.equal(statuses.at(-1)!.health, "unhealthy");
  await agent.heartbeatOnce();
  assert.deepEqual(loop.flips, ["approved->unhealthy"], "reported to the broker (an admin alert)");
  assert.ok(![...host.containers.keys()].some((n) => !n.startsWith("sdrr-job-st-")), "no runner container started");
}));

test("review: a base image that arrived but FAILED ITS CHECK (digest mismatch) is a problem, never 'waiting'", () => withTmp(async (dir) => {
  // The pull "completes" but the image isn't there under its digest: ImageManager says digest mismatch.
  const { d, jitCalls } = await setup(dir, { presentImages: [NODE_IMAGE, ...MIRROR_IMAGES] });
  assert.deepEqual(d.images.failure("base"), { error: "digest mismatch after pull", check: true });
  const r = await runOneJob(d, CONFIG, 0);
  assert.ok(r.kind === "unhealthy" && r.problems.some((p) => /^the base image failed its check: digest mismatch after pull$/.test(p)), JSON.stringify(r));
  assert.deepEqual(jitCalls, []);
  // A network failure is the other kind: retried, so waiting.
  const net = await setup(mkd(join(dir, "net")), { presentImages: [NODE_IMAGE, ...MIRROR_IMAGES], pullFails: (ref) => ref === BASE_IMAGE });
  assert.equal(net.d.images.failure("base")?.check, false);
  assert.equal((await runOneJob(net.d, CONFIG, 0)).kind, "waiting");
}));

test("review: a waiting round leaves earlier problems and the isolation result as they were (nothing was checked)", () => withTmp(async (dir) => {
  let busy = false;
  const { agent, statuses } = await agentOver(dir, async () => JIT, undefined, {
    ensureMirrors: async () => { if (busy) throw new MirrorsBusy("another mirror task (a quota round or a purge) is still running after 10 s: retrying soon"); return ["the rack DNS cache isn't running: boom"]; },
  });
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "unhealthy");
  const before = [...agent.lastProblems];
  busy = true;
  assert.equal((await agent.slotOnce(1, 0)).outcome.kind, "waiting");
  assert.deepEqual(agent.lastProblems, before, "the mirror problem stands");
  assert.equal(statuses.at(-1)!.health, "unhealthy", "never flips to healthy without a passing preflight");
}));

test("review: a kill that doesn't take is retried every 30 s, and the container is force-removed 2 min after its stop", () => withTmp(async (dir) => {
  const { r, killedAfter, s } = await clockedJob(dir, { jobMaxMs: 6 * HOUR }, { stepMs: 30_000, jobStartsAfter: null, until: 2 * HOUR }, { killFails: () => true });
  const host = s.host;
  assert.equal(killedAfter, RUNNER_IDLE_MAX_MS + 2 * MIN, "force-removed at the idle cap + 2 min, not at the 6 h 55 min docker wait backstop");
  const name = [...host.containers.keys()].find((n) => !n.startsWith("sdrr-job-st-"))!;
  const kills = host.exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "kill" && c.args[3] === name).length;
  assert.ok(kills >= 4, `kill retried (${kills} attempts)`);
  assert.ok(r.kind === "done" && r.exit === "idle", JSON.stringify(r));
}));
