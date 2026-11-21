import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { TRASH_DIR, removeScratch, scratchTrashIdle } from "../src/scratch.ts";
import { join } from "node:path";
import { generateMachineKey, looksLikeSecret } from "@sdrr/shared";
import { Agent, BACKOFF_MAX_MS, BACKOFF_MIN_MS, afterOutcome, nextBackoff, type AgentDeps } from "../src/agent.ts";
import { loadMachineKey, parseAgentConfig, rulesetSpec } from "../src/config.ts";
import { Docker } from "../src/docker.ts";
import { collectHostFacts, lanNamesFor, parseDefaultRoute, parseHostIps, parsePrefix, sweepList, hostControlPorts, jobLimits } from "../src/hostfacts.ts";
import { ImageManager, digestOf, runnerExpired } from "../src/images.ts";
import { cleanupAll, installSignalCleanup, newRegistry, sweepLeftovers } from "../src/registry.ts";
import { defaultPaths, isPaused, pathsUnder, pause, readStatus, resume, writeStatus } from "../src/state.ts";
import { BASE_IMAGE, fakeHost } from "./fakehost.ts";
import { TEST_VERSIONS, fakeExec, fakeKeyFile, quietLog, withTmp } from "./helpers.ts";

// ---------------------------------------------------------------- loop decisions

test("backoff doubles from 30 s and caps at 10 min; done goes straight on", () => {
  assert.equal(nextBackoff(0), BACKOFF_MIN_MS);
  assert.equal(nextBackoff(BACKOFF_MIN_MS), 60_000);
  assert.equal(nextBackoff(BACKOFF_MAX_MS), BACKOFF_MAX_MS);
  assert.deepEqual(afterOutcome({ kind: "done", runner: "x", exit: 0, disk: false, spooled: true }, 120_000), { waitMs: 0, backoff: 0, state: "cleaning" });
  assert.equal(afterOutcome({ kind: "unhealthy", problems: [] }, 0).waitMs, BACKOFF_MIN_MS);
  assert.equal(afterOutcome({ kind: "broker_error", error: "x", code: null, status: null }, 240_000, () => 1).waitMs, 480_000);
  assert.equal(afterOutcome({ kind: "paused" }, 240_000).backoff, 0);
});

function agentWith(heartbeat: AgentDeps["heartbeat"], statuses: unknown[] = []) {
  const host = fakeHost();
  const docker = new Docker(host.exec);
  const log = quietLog();
  const jit: number[] = [];
  const d = {
    exec: host.exec, docker, registry: newRegistry(), images: new ImageManager(docker, log),
    broker: { jit: async (s: number) => { jit.push(s); throw new Error("should not be called"); } },
    scratch: { root: "/nonexistent/scratch", chown: null, log },
    paths: { rulesFile: "/nonexistent/sdrr.nft", spoolDir: "/nonexistent/spool", probeDir: "/opt/sdrr/probe" },
    host: async () => { throw new Error("not used"); }, controls: async () => [], freeBytes: () => 1e12,
    isPaused: () => false, now: () => Date.parse("2026-11-19T10:00:00Z"), newId: () => "x1", log,
    preflightLock: <T>(fn: () => Promise<T>) => fn(),
    heartbeat, uploadEntry: async () => ({}), writeStatus: (s: unknown) => { statuses.push(s); }, sleep: async () => undefined,
  } as unknown as AgentDeps;
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 2, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: {} as never });
  agent.isolation = "ok"; // as after the first preflight: heartbeats go out from here on
  return { agent, jit, log };
}

test("heartbeat: pending / revoked / watchdog pause HOLD the machine; approved releases it; unreachable keeps the last answer", async () => {
  let answer: { status: string; paused_by_watchdog: boolean } | Error = { status: "pending", paused_by_watchdog: false };
  const { agent } = agentWith(async () => { if (answer instanceof Error) throw answer; return answer as never; });
  assert.ok(agent.brokerHold, "held until the first heartbeat");
  await agent.heartbeatOnce();
  assert.match(agent.brokerHold!, /pending/);
  answer = { status: "approved", paused_by_watchdog: true };
  await agent.heartbeatOnce();
  assert.match(agent.brokerHold!, /watchdog/);
  answer = { status: "approved", paused_by_watchdog: false };
  await agent.heartbeatOnce();
  assert.equal(agent.brokerHold, null);
  answer = new Error("ECONNREFUSED");
  assert.equal(await agent.heartbeatOnce(), null);
  assert.equal(agent.brokerHold, null, "a failed heartbeat doesn't change the hold");
  answer = { status: "revoked", paused_by_watchdog: false };
  await agent.heartbeatOnce();
  assert.match(agent.brokerHold!, /revoked/);
});

test("a held machine never runs checks or asks for a job; the status file says paused and carries no secrets", async () => {
  const statuses: unknown[] = [];
  const { agent, jit } = agentWith(async () => ({ status: "pending", paused_by_watchdog: false }), statuses);
  await agent.heartbeatOnce();
  const r = await agent.slotOnce(0, 0);
  assert.deepEqual(r.outcome, { kind: "paused" });
  assert.deepEqual(jit, []);
  const s = statuses.at(-1) as { paused: boolean; slots: Array<{ state: string }> };
  assert.equal(s.paused, true);
  assert.equal(s.slots[0]!.state, "paused");
  assert.doesNotMatch(JSON.stringify(statuses), /jit|private|token/i);
});

// ---------------------------------------------------------------- registry & signals

test("cleanup: registered containers and scratch are removed; leftovers swept at start", () => withTmp(async (dir) => {
  const log = quietLog();
  // Only the prefix listing shows leftovers; the per-name check after rm -f finds each one gone.
  const exec = fakeExec((c) => (c.args[2] === "ps" && c.args.includes("name=^sdrr-job-") ? { stdout: "sdrr-job-0-old\nsdrr-job-st-x\nsdrr-jobber\n" } : undefined));
  const docker = new Docker(exec);
  const reg = newRegistry();
  mkdirSync(join(dir, "s1"));
  reg.containers.add("sdrr-job-1-abc");
  reg.scratch.add(join(dir, "s1"));
  assert.deepEqual(await cleanupAll(reg, docker, log), { containers: 1, scratch: 1 });
  assert.ok(!existsSync(join(dir, "s1")));
  mkdirSync(join(dir, "scratch", "0-old"), { recursive: true });
  const swept = await sweepLeftovers(docker, join(dir, "scratch"), log);
  assert.deepEqual(swept.containers, ["sdrr-job-0-old", "sdrr-job-st-x"], "exact prefix: sdrr-jobber isn't ours");
  assert.equal(swept.scratch.length, 1);
}));

test("SIGHUP (the ssh session dropping) removes everything, then exits 129", async () => {
  const exec = fakeExec();
  const reg = newRegistry();
  reg.containers.add("sdrr-job-0-live");
  let code: number | null = null;
  const done = new Promise<void>((resolve) => {
    const off = installSignalCleanup(reg, new Docker(exec), () => undefined, (c) => { code = c; off(); resolve(); });
  });
  process.emit("SIGHUP" as never);
  await done;
  assert.equal(code, 129);
  assert.ok(exec.calls.some((c) => c.args.slice(2).join(" ") === "rm -f sdrr-job-0-live"));
});

// ---------------------------------------------------------------- config

const CFG = {
  broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor",
  images: { base: BASE_IMAGE }, runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
  network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
  mirrors: [{ name: "verdaccio", ip: "10.214.0.10", ports: [4873], upstreams: ["registry.npmjs.org"] }],
  lan: { hosts: [], names: ["s5"] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
  disk_floor_gib: 10, job_max_hours: 6,
};

test("config: a good one parses and yields the ruleset spec; every bad field is refused (negative cases)", () => {
  const r = parseAgentConfig(JSON.stringify(CFG));
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (r.ok) assert.equal(rulesetSpec(r.value).dnsCacheIp, "10.214.0.53");
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ runtime: "runc" }, /runtime/],
    [{ broker_url: "http://broker.example.org" }, /broker_url/],
    [{ images: { base: "ghcr.io/x/y:latest" } }, /images/],
    [{ slots: 17 }, /slots/],
    [{ extra: 1 }, /unknown field "extra"/],
    [{ network: { ...CFG.network, resolvers: ["192.168.1.1"] } }, /resolver 192\.168\.1\.1 must be a public/],
    [{ network: { ...CFG.network, job_subnet: "203.0.113.0/24" } }, /inside the lan-deny/],
    [{ mirrors: [{ name: "x", ip: "10.213.0.9", ports: [1], upstreams: ["a.org"] }] }, /svcSubnet/],
  ];
  for (const [over, want] of bad) {
    const b = parseAgentConfig(JSON.stringify({ ...CFG, ...over }));
    assert.ok(!b.ok && want.test(b.error), `${JSON.stringify(over)} -> ${b.ok ? "accepted" : b.error}`);
  }
  assert.ok(!parseAgentConfig("{not json").ok);
});

test("config: a wp-e2e image is accepted by digest only, next to wp; an unknown flavor key is refused", () => {
  const digest = BASE_IMAGE.slice(BASE_IMAGE.indexOf("@"));
  const ok = parseAgentConfig(JSON.stringify({ ...CFG, images: { base: BASE_IMAGE, wp: `ghcr.io/saturday-drive/sdrr-wp${digest}`, "wp-e2e": `ghcr.io/saturday-drive/sdrr-wp-e2e${digest}` } }));
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  for (const images of [{ base: BASE_IMAGE, "wp-e2e": "ghcr.io/saturday-drive/sdrr-wp-e2e:latest" }, { base: BASE_IMAGE, wp_e2e: `ghcr.io/saturday-drive/sdrr-wp-e2e${digest}` }]) {
    const b = parseAgentConfig(JSON.stringify({ ...CFG, images }));
    assert.ok(!b.ok && /images/.test(b.error), `${JSON.stringify(images)} -> ${b.ok ? "accepted" : b.error}`);
  }
});

test("machine key: must be root-only; a world-readable key is refused (fail closed)", () => withTmp(async (dir) => {
  const k = await generateMachineKey();
  const p = join(dir, "machine.key");
  writeFileSync(p, JSON.stringify({ machine_id: "abcdefghij", public_key: k.publicKey, private_key: k.privateKey }), { mode: 0o600 });
  assert.equal(loadMachineKey(p).machine_id, "abcdefghij");
  assert.throws(() => loadMachineKey(p, undefined, fakeKeyFile(p, 0o100644, 0)), /readable by others/);
  writeFileSync(join(dir, "bad.key"), JSON.stringify({ machine_id: "UPPER", public_key: k.publicKey, private_key: k.privateKey }), { mode: 0o600 });
  assert.throws(() => loadMachineKey(join(dir, "bad.key")), /machine_id/);
}));

// ---------------------------------------------------------------- host facts, images, state

test("host facts: default route, prefix, host IPs, sweep never wider than /24, limits", async () => {
  const routes = JSON.stringify([{ dst: "default", gateway: "192.168.77.1", dev: "wlp2s0", metric: 600 }, { dst: "default", gateway: "10.0.0.1", dev: "eth9", metric: 900 }]);
  const addr = JSON.stringify([{ ifname: "wlp2s0", addr_info: [{ family: "inet", local: "192.168.77.20", prefixlen: 16 }] }]);
  assert.deepEqual(parseDefaultRoute(routes, () => addr), ["wlp2s0", "192.168.77.1", "192.168.77.20"]);
  assert.deepEqual(parseDefaultRoute("garbage", () => ""), [null, null, null]);
  assert.equal(parsePrefix(addr, "192.168.77.20"), 16);
  assert.deepEqual(parseHostIps(addr), ["192.168.77.20"]);
  const sweep = sweepList("192.168.77.20", 16);
  assert.equal(sweep.length, 254);
  assert.equal(sweep[0], "192.168.77.1");
  assert.deepEqual(sweepList(null, 24), []);
  const ctl = await hostControlPorts("10.0.0.1", [22, 80, 443], async (_ip, p) => p !== 80);
  assert.deepEqual(ctl, [22, 443]);
  assert.deepEqual(jobLimits({ memory: "auto", cpus: "auto", reserve_gib: 1.5 }, 1, 7.1, 4), { memory: "5.6g", cpus: "4" });
  assert.deepEqual(jobLimits({ memory: "auto", cpus: "auto", reserve_gib: 1.5 }, 2, 15.5, 8), { memory: "7g", cpus: "4" });
  assert.deepEqual(jobLimits({ memory: "3g", cpus: "2", reserve_gib: 1.5 }, 1, 64, 32), { memory: "3g", cpus: "2" });
});

test("images: digest-pinned only; ready only after a completed pull with the right digest; swaps keep the old one until then", async () => {
  assert.equal(digestOf(BASE_IMAGE), `sha256:${"b".repeat(64)}`);
  assert.equal(digestOf("ghcr.io/x/y:latest"), null);
  const host = fakeHost({ presentImages: [] });
  const log = quietLog();
  const m = new ImageManager(new Docker(host.exec), log);
  assert.throws(() => m.want({ base: "ghcr.io/x/y:latest" }), /not pinned by digest/);
  m.want({ base: BASE_IMAGE });
  await m.refresh();
  assert.equal(m.ready("base"), null, "the pull 'completed' but the digest isn't there: not ready");
  host.present.add(BASE_IMAGE);
  await m.refresh();
  assert.equal(m.ready("base"), BASE_IMAGE);
  const next = BASE_IMAGE.replace(/b{64}/, "d".repeat(64));
  m.want({ base: next });
  assert.equal(m.ready("base"), BASE_IMAGE, "still the old image until the new pull finishes");
  host.present.add(next);
  await m.refresh();
  assert.equal(m.ready("base"), next);
  const refused = new ImageManager(new Docker(fakeHost().exec), log, async () => false);
  refused.want({ base: BASE_IMAGE });
  await refused.refresh();
  assert.equal(refused.ready("base"), null, "a failed signature check never becomes ready");
  assert.ok(runnerExpired("2026-01-01T00:00:00Z", new Date("2026-11-19T00:00:00Z")));
  assert.ok(!runnerExpired(null, new Date()));
});

test("state: status file is world-readable and atomic; pause survives as a root-only flag", () => withTmp((dir) => {
  const p = pathsUnder(dir);
  writeStatus(p.statusFile, { schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "healthy", isolation: "ok", problems: [], paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base"], slots: [] });
  assert.equal(statSync(p.statusFile).mode & 0o777, 0o644);
  assert.equal(readStatus(p.statusFile)?.machine_id, "abcdefghij");
  assert.equal(readStatus(join(dir, "nope")), null);
  assert.ok(!isPaused(p));
  pause(p);
  assert.ok(isPaused(p) && (statSync(p.pauseFile).mode & 0o777) === 0o600);
  resume(p);
  assert.ok(!isPaused(p));
}));

test("G2: host facts fall back to `ip route get` when the main table has no usable default; both failing leaves hostLanIp null", async () => {
  const addr = JSON.stringify([{ ifname: "wlp2s0", addr_info: [{ family: "inet", local: "192.168.77.20", prefixlen: 24 }] }]);
  const routeGet = JSON.stringify([{ dst: "1.1.1.1", gateway: "192.168.77.1", dev: "wlp2s0", prefsrc: "192.168.77.20" }]);
  const answer = (over: Record<string, { code?: number; stdout?: string }>) => fakeExec((c) => {
    const k = c.args.slice(2).join(" ");
    return over[k] ?? (k === "addr show dev wlp2s0" ? { stdout: addr } : k === "addr" ? { stdout: addr } : { stdout: "[]" });
  });
  // Policy routing (WireGuard/Tailscale): no default in the main table.
  const vpn = answer({ "route show default": { stdout: "[]" }, "route get 1.1.1.1": { stdout: routeGet } });
  const f = await collectHostFacts(vpn, "10.213.0.1", { hosts: [], names: [] }, { hostname: "S5", wan4: ["203.0.113.99"] });
  assert.equal(f.hostLanIp, "192.168.77.20");
  assert.equal(f.router, "192.168.77.1");
  assert.ok(vpn.calls.some((c) => c.args.join(" ") === "-j -4 route get 1.1.1.1"));
  assert.deepEqual(f.wan4, ["203.0.113.99"]);
  // G3: no names recorded at enrollment: the hostname and its home-router suffixes.
  assert.deepEqual(f.lanNames, ["s5", "s5.lan", "s5.local", "s5.home"]);
  // A failing `ip` (exit 1) is not parsed as data, and both lookups failing leaves null (the gate refuses it).
  const broken = answer({ "route show default": { code: 1, stdout: routeGet }, "route get 1.1.1.1": { code: 2 } });
  const g = await collectHostFacts(broken, "10.213.0.1", { hosts: [], names: ["s5"] }, { hostname: "s5" });
  assert.equal(g.hostLanIp, null);
  assert.deepEqual(g.lanNames, ["s5"], "recorded names win");
  // The normal case doesn't need the fallback.
  const normal = answer({ "route show default": { stdout: JSON.stringify([{ dst: "default", gateway: "192.168.77.1", dev: "wlp2s0" }]) } });
  assert.equal((await collectHostFacts(normal, "10.213.0.1", { hosts: [], names: [] }, { hostname: "s5" })).hostLanIp, "192.168.77.20");
  assert.ok(!normal.calls.some((c) => c.args.includes("get")));
  assert.deepEqual(lanNamesFor([], ""), []);
});

// ---------------------------------------------------------------- S2 / S3 at the agent level

test("S2: a start-up sweep that can't list containers keeps scratch and leaves the machine unhealthy until it can", () => withTmp(async (dir) => {
  const log = quietLog();
  let psDown = true;
  const exec = fakeExec((c) => (c.args[2] === "ps" && psDown ? { code: 1, stderr: "Cannot connect to the Docker daemon" } : undefined));
  const docker = new Docker(exec);
  mkdirSync(join(dir, "scratch", "0-live"), { recursive: true });
  const r = await sweepLeftovers(docker, join(dir, "scratch"), log);
  assert.equal(r.ok, false);
  assert.match(r.problems[0]!, /couldn't list leftover containers/);
  assert.ok(existsSync(join(dir, "scratch", "0-live")), "never delete scratch a live container may still use");
  // A leftover that can't be removed keeps ITS scratch; the others go.
  psDown = false;
  mkdirSync(join(dir, "scratch", "1-dead"), { recursive: true });
  const stuck = fakeExec((c) => {
    const a = c.args.slice(2);
    if (a[0] === "ps" && a.includes("name=^sdrr-job-")) return { stdout: "sdrr-job-0-live\nsdrr-job-1-dead\n" };
    if (a[0] === "rm" && a[2] === "sdrr-job-0-live") return { code: 1, stderr: "device or resource busy" };
    if (a[0] === "ps" && a.includes("name=^sdrr-job-0-live$")) return { stdout: "sdrr-job-0-live\n" };
    return undefined;
  });
  const r2 = await sweepLeftovers(new Docker(stuck), join(dir, "scratch"), log);
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.problems, ["leftover container sdrr-job-0-live couldn't be removed"]);
  assert.ok(existsSync(join(dir, "scratch", "0-live")) && !existsSync(join(dir, "scratch", "1-dead")));
}));

test("S2: Agent.run starts no slot (no /jit) until the start-up sweep succeeds; the status says why", async () => {
  const statuses: Array<{ health: string; problems: string[] }> = [];
  const { agent, jit } = agentWith(async () => ({ status: "approved", paused_by_watchdog: false }), statuses);
  let tries = 0;
  (agent.d.docker as unknown as { jobContainers: () => Promise<string[]> }).jobContainers = async () => {
    if (++tries < 3) throw new Error("Cannot connect to the Docker daemon");
    agent.stopped = true; // the third try works; stop before any slot runs a job
    return [];
  };
  const sleeps: number[] = [];
  agent.d.sleep = async (ms) => { sleeps.push(ms); };
  assert.equal(await agent.sweepUntilClean(), true);
  assert.equal(tries, 3);
  assert.deepEqual(sleeps, [BACKOFF_MIN_MS, 2 * BACKOFF_MIN_MS], "backs off between tries");
  assert.ok(statuses.some((s) => s.health === "unhealthy" && /start-up sweep failed: couldn't list leftover containers/.test(s.problems[0] ?? "")), JSON.stringify(statuses.at(-1)));
  assert.deepEqual(jit, []);
  assert.deepEqual(agent.lastProblems, [], "cleared once the sweep worked");
});

test("S3: an exception inside a slot becomes an unhealthy outcome with the reason; the slot lives on", async () => {
  const statuses: Array<{ health: string; problems: string[]; slots: Array<{ state: string }> }> = [];
  const { agent } = agentWith(async () => ({ status: "approved", paused_by_watchdog: false }), statuses);
  await agent.heartbeatOnce();
  agent.d.preflightLock = async () => { throw new TypeError("boom: something unexpected"); };
  const r = await agent.slotOnce(0, 0);
  assert.deepEqual(r.outcome, { kind: "unhealthy", problems: ["internal error: boom: something unexpected"] });
  assert.equal(r.waitMs, BACKOFF_MIN_MS);
  const s = statuses.at(-1)!;
  assert.equal(s.health, "unhealthy");
  assert.equal(s.slots[0]!.state, "unhealthy");
  // And it reports unhealthy to the broker.
  let sent: { healthy: boolean } | null = null;
  agent.d.heartbeat = async (req) => { sent = req; return { status: "approved", paused_by_watchdog: false } as never; };
  await agent.heartbeatOnce();
  assert.equal(sent!.healthy, false);
});

test("status: its own world-readable dir (not the root-only /run/sdrr), modes survive UMask=0077, problems redacted", () => withTmp((dir) => {
  const d = defaultPaths();
  assert.equal(d.statusFile, "/run/sdrr-status/status.json");
  assert.ok(!d.statusFile.startsWith(`${d.runDir}/`), "never inside the engine's socket dir");
  const p = pathsUnder(dir);
  // Fake token-shaped strings, built at runtime (never a literal credential in the repo).
  const fakeGh = ["ghs", "x".repeat(36)].join("_");
  const fakeJit = "eyJ".padEnd(300, "A");
  const old = process.umask(0o077); // the agent unit's UMask
  try {
    writeStatus(p.statusFile, { schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "unhealthy", isolation: "failed",
      problems: [`broker said: Bearer ${fakeGh}`, `SDRR_JIT_CONFIG=${fakeJit}`, `token ${fakeGh}`],
      paused: false, broker_status: "approved", runtime: "gvisor", flavors: [], slots: [] });
  } finally { process.umask(old); }
  assert.equal(statSync(join(dir, "run/sdrr-status")).mode & 0o777, 0o755);
  assert.equal(statSync(p.statusFile).mode & 0o777, 0o644);
  const text = readFileSync(p.statusFile, "utf8");
  assert.ok(!text.includes(fakeGh) && !text.includes(fakeJit.slice(0, 40)), text);
  assert.match(text, /REDACTED/);
}));

test("heartbeat detail is redacted like the status file: planted tokens, a PEM header, a line that still looks secret is withheld", async () => {
  const beats: Array<{ detail: string }> = [];
  const { agent } = agentWith(async (r) => { beats.push(r as never); return { status: "approved", paused_by_watchdog: false }; });
  // Token-shaped strings built at runtime (never a literal credential in the repo).
  const gho = ["gho", "Hb".repeat(18)].join("_");
  const sticky = `ghp_${"Z".repeat(24)}_tail`; // redact() misses it (no word boundary); looksLikeSecret catches it
  const pem = ["-----BEGIN EC", "PRIVATE KEY-----"].join(" ");
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ4eXoifQ", "c2lnbmF0dXJlLXZhbHVl"].join(".");
  agent.lastProblems = [`broker: 401 Bearer ${gho}`, `docker: ${pem}`, `odd: ${sticky}`, `engine: ACTIONS_RUNTIME_TOKEN=${jwt}`, "rules: chain forward lacks: x"];
  await agent.heartbeatOnce();
  const detail = beats.at(-1)!.detail;
  for (const secret of [gho, sticky.slice(4, 20), "BEGIN EC", jwt]) assert.ok(!detail.includes(secret), `${secret.slice(0, 8)} leaked: ${detail}`);
  assert.ok(!looksLikeSecret(detail), detail);
  assert.match(detail, /broker: 401 Bearer \[REDACTED:github-token\]; docker: \[REDACTED:private-key\]; problem withheld \(looked like a credential\); engine: ACTIONS_RUNTIME_TOKEN=\[REDACTED:env\]; rules: chain forward lacks: x/);
  assert.ok(detail.length <= 500);
});

// ---------------------------------------------------------------- #40 B5: scratch removal never blocks the root event loop

test("B5: removeScratch moves the dir into <root>/.trash at once (same filesystem) and deletes it in the background, never synchronously", () => withTmp(async (dir) => {
  const root = join(dir, "scratch");
  const job = join(root, "0-abc123");
  mkdirSync(join(job, "work", "deep", "er"), { recursive: true });
  for (let i = 0; i < 50; i++) writeFileSync(join(job, "work", "deep", "er", `f${i}`), "x".repeat(1000));
  assert.equal(removeScratch(job, quietLog()), true);
  // Synchronously after the call: gone from its place, but still being deleted under .trash (it was moved, not rmSync'ed).
  assert.equal(existsSync(job), false);
  const trash = join(root, TRASH_DIR);
  const moved = readdirSync(trash);
  assert.equal(moved.length, 1);
  assert.match(moved[0]!, /^0-abc123-[0-9a-f]{8}$/);
  assert.equal(statSync(trash).dev, statSync(root).dev, "same filesystem as the scratch root (never tmpfs: preflight checks that root)");
  assert.equal(statSync(trash).mode & 0o777, 0o700);
  await scratchTrashIdle();
  assert.deepEqual(readdirSync(trash), [], "then deleted in the background");
  // Already gone counts as gone; a dir that can't be moved is reported, not thrown.
  assert.equal(removeScratch(job, quietLog()), true);
  const log = quietLog();
  writeFileSync(join(dir, "plainfile"), "");
  assert.equal(removeScratch(join(dir, "plainfile", "child"), log), false);
  assert.ok(log.lines.some((l) => /couldn't remove/.test(l)), log.lines.join("\n"));
}));

test("B5: the start-up sweep deletes what an earlier run left in .trash and never takes .trash for a job's scratch", () => withTmp(async (dir) => {
  const root = join(dir, "scratch");
  mkdirSync(join(root, TRASH_DIR, "0-old-deadbeef", "work"), { recursive: true });
  writeFileSync(join(root, TRASH_DIR, "0-old-deadbeef", "work", "f"), "x");
  mkdirSync(join(root, "1-left"), { recursive: true });
  const exec = fakeExec((c) => (c.args[2] === "ps" ? { stdout: "" } : undefined));
  const r = await sweepLeftovers(new Docker(exec), root, quietLog());
  assert.equal(r.ok, true);
  assert.deepEqual(r.scratch, [join(root, "1-left")], ".trash is not a job scratch dir");
  await scratchTrashIdle();
  assert.deepEqual(readdirSync(join(root, TRASH_DIR)), [], "the earlier run's leftovers are deleted");
  assert.equal(existsSync(join(root, "1-left")), false);
}));

test("review: on SIGTERM the agent exits only after the background scratch deletes finished (bounded), so a job's _work doesn't outlive it", () => withTmp(async (dir) => {
  const root = join(dir, "scratch");
  const job = join(root, "0-live1");
  mkdirSync(join(job, "work", "repo", ".git"), { recursive: true });
  for (let i = 0; i < 300; i++) writeFileSync(join(job, "work", "repo", `f${i}`), "x".repeat(4096));
  writeFileSync(join(job, "work", "repo", ".git", "config"), "[http] extraheader = AUTHORIZATION: basic xyz\n");
  const reg = newRegistry();
  reg.containers.add("sdrr-job-0-live1");
  reg.scratch.add(job);
  const exec = fakeExec((c) => (c.args[2] === "ps" ? { stdout: "" } : undefined));
  let leftAtExit: string[] | null = null;
  const done = new Promise<void>((resolve) => {
    const off = installSignalCleanup(reg, new Docker(exec), () => undefined, () => {
      leftAtExit = existsSync(join(root, TRASH_DIR)) ? readdirSync(join(root, TRASH_DIR)) : [];
      off();
      resolve();
    });
  });
  process.emit("SIGTERM" as never);
  await done;
  assert.equal(existsSync(job), false);
  assert.deepEqual(leftAtExit, [], "nothing of the job's scratch left when the process exits");
}));
