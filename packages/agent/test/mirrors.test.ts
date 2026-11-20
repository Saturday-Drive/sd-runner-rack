/**
 * The agent's mirror side (mirrors.ts): the jobs' registry overrides and the
 * quota watchdog for mirrors without their own size limit, against a fake
 * rack engine (docker volume inspect / stop / rm / run) and a fake `du`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { PATHS } from "@sdrr/shared";
import { containerArgsProblems, jobContainerArgs, registryEnvProblem } from "@sdrr/isolation";
import { AGENT_ENFORCED_QUOTAS, JOB_ENV, mirrorCatalog, notRunnable, purgePlan, volumeName, type MirrorSpec } from "@sdrr/mirrors";
import { Agent, type AgentDeps } from "../src/agent.ts";
import { Docker } from "../src/docker.ts";
import { ENFORCED_BY_AGENT, MirrorManager, QUOTA_POLL_MS, SMALL_TIER_MIRRORS, checkQuota, measureVolume, mirrorOptions, type MirrorDeps } from "../src/mirrors.ts";
import { TEST_VERSIONS, dockerCalls, fakeExec, quietLog, type Call } from "./helpers.ts";

const GiB = 2 ** 30;
const DATA = PATHS.dockerDataDir;
const pin = (m: MirrorSpec): MirrorSpec => ({ ...m, image: { ...m.image, digest: `sha256:${"c".repeat(64)}` } });
const catalog = () => mirrorCatalog().map(pin);
const npm = () => catalog().find((m) => m.name === "npm")!;

interface Knobs {
  /** ALLOCATED bytes (`du -B1`) per volume name. */
  used?: Record<string, number>;
  /** Apparent bytes (`du -b`) per volume name: what the old, wrong measurement saw. Default: = used. */
  apparent?: Record<string, number>;
  /** Inodes (`du --inodes`) per volume name (default 1000). */
  inodes?: Record<string, number>;
  /** Overrides any call (return a result to replace the default). */
  fail?: (c: Call) => { code: number; stdout?: string; stderr?: string } | undefined;
  /** What the isolation rules check answers (default: loaded as generated). */
  rules?: () => Promise<{ ok: boolean; problems: string[] }>;
}

/** A fake rack engine + du. Volumes live where the rack engine keeps them. */
function fakeEngine(k: Knobs = {}) {
  const exec = fakeExec((c) => {
    const f = k.fail?.(c);
    if (f) return f;
    if (c.cmd === "du") {
      const path = c.args.at(-1)!;
      const vol = path.split("/").at(-2)!;
      const n = c.args.includes("--inodes") ? (k.inodes?.[vol] ?? 1000)
        : c.args.includes("-b") ? (k.apparent?.[vol] ?? k.used?.[vol] ?? 0)
        : c.args.includes("-B1") ? (k.used?.[vol] ?? 0) : NaN;
      return Number.isNaN(n) ? { code: 1, stderr: "fake du: unexpected flags" } : { stdout: `${n}\t${path}\n` };
    }
    if (c.cmd === "docker") {
      const a = c.args.slice(2);
      if (a[0] === "volume" && a[1] === "inspect") return { stdout: `${DATA}/volumes/${a.at(-1)}/_data\n` };
    }
    return undefined;
  });
  const log = quietLog();
  const rulesChecks: number[] = [];
  const rulesOk = async () => { rulesChecks.push(1); return k.rules ? await k.rules() : { ok: true, problems: [] }; };
  const d: MirrorDeps = { exec, docker: new Docker(exec), log, options: mirrorOptions("gvisor", 7.1), dockerDataDir: DATA, rulesOk };
  return { exec, d, log, rulesChecks };
}

// ---------------------------------------------------------------- the catalog declaration is real

test("every mirror the catalog says the agent enforces is watched by the agent's quota watchdog", () => {
  assert.equal(ENFORCED_BY_AGENT, AGENT_ENFORCED_QUOTAS);
  const { d } = fakeEngine();
  const mm = new MirrorManager(d, catalog());
  const watched = new Set(mm.watched().map((m) => m.name));
  for (const name of AGENT_ENFORCED_QUOTAS) {
    const m = catalog().find((x) => x.name === name)!;
    assert.equal(m.eviction, "agent", `${name} is declared agent-enforced`);
    assert.ok(watched.has(name), `${name} is enabled and pinned: the watchdog must watch it`);
  }
  // And it watches every running "agent" mirror, not only the declared ones (apt, turned on explicitly).
  const opts = mirrorOptions("gvisor", 7.1);
  const withApt = new MirrorManager({ ...d, options: (m) => ({ ...opts(m), enabled: m.name === "apt" ? true : undefined }) }, catalog());
  assert.ok(withApt.watched().some((m) => m.name === "apt"));
  // Mirrors with their own eviction (lru) aren't measured.
  assert.ok(!mm.watched().some((m) => m.eviction === "lru"));
});

// ---------------------------------------------------------------- measuring

test("measureVolume: du on exactly the rack engine's volume dir: allocated bytes (-B1, never -b) and inodes", async () => {
  const { d, exec } = fakeEngine({ used: { [volumeName(npm())]: 1234567 }, inodes: { [volumeName(npm())]: 42 } });
  assert.deepEqual(await measureVolume(d, npm()), { bytes: 1234567, inodes: 42 });
  const du = exec.calls.filter((c) => c.cmd === "du").map((c) => c.args);
  const p = `${DATA}/volumes/sdrr-mirror-npm-data/_data`;
  assert.deepEqual(du, [["-s", "-B1", "-x", "--", p], ["-s", "--inodes", "-x", "--", p]]);
  assert.deepEqual(dockerCalls(exec.calls)[0], ["volume", "inspect", "--format", "{{.Mountpoint}}", "sdrr-mirror-npm-data"]);
});

test("measureVolume refuses odd answers (negative cases): never du a path the engine made up", async () => {
  // [fake answer, expected error, whether du may have run]
  const cases: Array<[Knobs["fail"], RegExp, boolean]> = [
    [(c) => (c.cmd === "docker" ? { code: 1, stderr: "Error: no such volume" } : undefined), /volume inspect .* failed/, false],
    [(c) => (c.cmd === "docker" ? { code: 0, stdout: "/home/owner\n" } : undefined), /is at "\/home\/owner", expected \/var\/lib\/sdrr\/docker\/volumes/, false],
    [(c) => (c.cmd === "docker" ? { code: 0, stdout: `${DATA}/volumes/sdrr-mirror-npm-data/_data/../../..\n` } : undefined), /, expected \//, false],
    [(c) => (c.cmd === "du" ? { code: 1, stderr: "du: cannot access" } : undefined), /du .* failed/, true],
    [(c) => (c.cmd === "du" ? { code: 0, stdout: "4.0K\tx\n" } : undefined), /unexpected output/, true],
    [(c) => (c.cmd === "du" ? { code: 0, stdout: "" } : undefined), /unexpected output/, true],
    // Unparseable: not exactly one "<n>TAB<our path>" line.
    [(c) => (c.cmd === "du" ? { code: 0, stdout: `12\t/elsewhere\n` } : undefined), /unexpected output/, true],
    [(c) => (c.cmd === "du" ? { code: 0, stdout: `12\t${c.args.at(-1)}\n13\t${c.args.at(-1)}\n` } : undefined), /unexpected output/, true],
    [(c) => (c.cmd === "du" ? { code: 0, stdout: `-5\t${c.args.at(-1)}\n` } : undefined), /unexpected output/, true],
    [(c) => (c.cmd === "du" ? { code: 0, stdout: `99999999999999999999\t${c.args.at(-1)}\n` } : undefined), /unreadable number/, true],
    // Only the inode count fails: still a failed measurement.
    [(c) => (c.cmd === "du" && c.args.includes("--inodes") ? { code: 1, stderr: "du: unrecognized option '--inodes'" } : undefined), /du inodes .* failed/, true],
  ];
  for (const [fail, want, duRan] of cases) {
    const { d, exec } = fakeEngine({ fail });
    await assert.rejects(measureVolume(d, npm()), want);
    assert.equal(exec.calls.some((c) => c.cmd === "du"), duRan, `${want}: du only on the rack's own volume dir`);
  }
});

// ---------------------------------------------------------------- the three outcomes

test("quota: under the quota, nothing happens", async () => {
  const { d, exec } = fakeEngine({ used: { "sdrr-mirror-npm-data": 14 * GiB } });
  assert.deepEqual(await checkQuota(d, npm()), { kind: "ok", mirror: "npm", used: 14 * GiB, quota: 15 * GiB, inodes: 1000, quotaInodes: 2_000_000 });
  assert.deepEqual(dockerCalls(exec.calls).map((a) => a.slice(0, 2).join(" ")), ["volume inspect"], "only measured");
  // Exactly at the quota is still fine.
  const at = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB } });
  assert.equal((await checkQuota(at.d, npm())).kind, "ok");
});

test("quota: over it, the mirror is purged (stop, rm, volume rm, fresh start) with the cache-purge plan", async () => {
  const { d, exec, log } = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB + 1 } });
  const o = await checkQuota(d, npm());
  assert.deepEqual(o, { kind: "purged", mirror: "npm", used: 15 * GiB + 1, quota: 15 * GiB, inodes: 1000, quotaInodes: 2_000_000 });
  const calls = dockerCalls(exec.calls).slice(1);
  assert.deepEqual(calls.slice(0, 3), [["stop", "--time", "10", "sdrr-mirror-npm"], ["rm", "-f", "sdrr-mirror-npm"], ["volume", "rm", "-f", "sdrr-mirror-npm-data"]]);
  const run = calls[3]!;
  assert.equal(run[0], "run");
  // Restarted hardened, under the rack runtime, from its pinned image, with a fresh volume.
  for (const want of ["--runtime runsc", "--read-only", "--cap-drop ALL", "--network sdrr-svc", "type=volume,src=sdrr-mirror-npm-data,dst=/verdaccio/storage",
    "type=bind,src=/var/lib/sdrr/mirrors/npm/config.yaml,dst=/verdaccio/conf/config.yaml,readonly", `@sha256:${"c".repeat(64)}`]) {
    assert.ok(run.join(" ").includes(want), want);
  }
  assert.ok(log.lines.some((l) => /over its quota \(15\.0 GiB of 15\.0 GiB, 1000 of 2000000 files\): purging it/.test(l)));
});

test("quota: over it with the isolation rules NOT loaded -> stopped, never purged or restarted (task 4: like cache purge)", async () => {
  const cases: Array<[string, Knobs["rules"]]> = [
    ["rules differ", async () => ({ ok: false, problems: ["table inet sdrr is missing"] })],
    ["the check throws", async () => { throw new Error("nft: permission denied"); }],
  ];
  for (const [name, rules] of cases) {
    const { d, exec, rulesChecks } = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB + 1 }, rules });
    const o = await checkQuota(d, npm());
    assert.equal(o.kind, "stopped", name);
    assert.ok(o.kind === "stopped" && /isolation rules aren't loaded as generated/.test(o.reason) && /not restarting it/.test(o.reason), `${name}: ${JSON.stringify(o)}`);
    assert.equal(rulesChecks.length, 1, `${name}: asked once, before the purge`);
    const docker = dockerCalls(exec.calls);
    assert.ok(!docker.some((a) => a[0] === "run"), `${name}: never started again`);
    assert.ok(!docker.some((a) => a[0] === "volume" && a[1] === "rm"), `${name}: its cache isn't purged either (no restart without the rules)`);
    assert.ok(docker.some((a) => a[0] === "stop" && a.at(-1) === "sdrr-mirror-npm"), `${name}: stopped`);
  }
  // Under quota the rules aren't asked at all (nothing is started).
  const under = fakeEngine({ used: { "sdrr-mirror-npm-data": 1 * GiB }, rules: async () => ({ ok: false, problems: ["x"] }) });
  assert.equal((await checkQuota(under.d, npm())).kind, "ok");
  assert.equal(under.rulesChecks.length, 0);
});

test("quota: the manager remembers a mirror stopped for missing rules; jobs then use the public registry", async () => {
  const { d } = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB + 1 }, rules: async () => ({ ok: false, problems: ["chain sdrr-fwd differs"] }) });
  const mm = new MirrorManager(d, catalog());
  const out = await mm.checkQuotas();
  assert.ok(out.some((o) => o.kind === "stopped" && o.mirror === "npm"));
  assert.ok(mm.stopped.has("npm"));
  assert.equal(mm.isUp(npm()), false);
});

test("quota: millions of tiny files (apparent size small, allocated over quota) -> purged", async () => {
  // A million 1-byte files: about 1 MB apparent, but each takes a 4 KiB block (and a 16 GiB allocation here).
  const { d } = fakeEngine({ used: { "sdrr-mirror-npm-data": 16 * GiB }, apparent: { "sdrr-mirror-npm-data": 1_000_000 }, inodes: { "sdrr-mirror-npm-data": 1_000_000 } });
  const o = await checkQuota(d, npm());
  assert.equal(o.kind, "purged", JSON.stringify(o));
});

test("quota: over the inode limit, under the byte limit -> purged; exactly at it is fine", async () => {
  const over = fakeEngine({ used: { "sdrr-mirror-npm-data": 1 * GiB }, inodes: { "sdrr-mirror-npm-data": 2_000_001 } });
  const o = await checkQuota(over.d, npm());
  assert.deepEqual(o, { kind: "purged", mirror: "npm", used: 1 * GiB, quota: 15 * GiB, inodes: 2_000_001, quotaInodes: 2_000_000 });
  assert.ok(dockerCalls(over.exec.calls).some((a) => a.join(" ") === "volume rm -f sdrr-mirror-npm-data"));
  const at = fakeEngine({ used: { "sdrr-mirror-npm-data": 1 * GiB }, inodes: { "sdrr-mirror-npm-data": 2_000_000 } });
  assert.equal((await checkQuota(at.d, npm())).kind, "ok");
});

test("quota: unparseable du output stops the mirror (fail closed), never purges or keeps it running", async () => {
  for (const stdout of ["4.0K\tx\n", "", "garbage", "12 /var/lib/sdrr/docker/volumes/sdrr-mirror-npm-data/_data\n"]) {
    const { d, exec } = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 0, stdout } : undefined) });
    const o = await checkQuota(d, npm());
    assert.ok(o.kind === "stopped" && /can't measure its volume.*unexpected output/.test(o.reason), JSON.stringify(o));
    assert.deepEqual(dockerCalls(exec.calls).at(-1), ["stop", "--time", "10", "sdrr-mirror-npm"]);
    assert.ok(!dockerCalls(exec.calls).some((a) => a[0] === "run" || a[1] === "rm"), "neither purged nor restarted");
  }
});

test("catalog: every mirror has a reasonable inode quota", () => {
  for (const m of mirrorCatalog()) assert.ok(Number.isSafeInteger(m.quotaInodes) && m.quotaInodes >= 1000 && m.quotaInodes <= 10_000_000, m.name);
  assert.equal(npm().quotaInodes, 2_000_000);
});

test("quota: measurement failure stops the mirror (fail closed)", async () => {
  const { d, exec } = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "du: Input/output error" } : undefined) });
  const o = await checkQuota(d, npm());
  assert.ok(o.kind === "stopped" && /can't measure its volume.*Input\/output error/.test(o.reason), JSON.stringify(o));
  assert.deepEqual(dockerCalls(exec.calls).at(-1), ["stop", "--time", "10", "sdrr-mirror-npm"]);
  assert.ok(!dockerCalls(exec.calls).some((a) => a[0] === "run"), "not restarted");
});

test("quota: a purge that fails stops the mirror; a stop that fails falls back to rm -f", async () => {
  const failRm = fakeEngine({ used: { "sdrr-mirror-npm-data": 20 * GiB }, fail: (c) => (c.args[2] === "volume" && c.args[3] === "rm" ? { code: 1, stderr: "volume is in use" } : undefined) });
  const o = await checkQuota(failRm.d, npm());
  assert.ok(o.kind === "stopped" && /purge failed \(rm-volume: volume is in use\)/.test(o.reason), JSON.stringify(o));
  // Stop fails: rm -f.
  const stuck = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "x" } : c.args[2] === "stop" ? { code: 1, stderr: "daemon busy" } : undefined) });
  const o2 = await checkQuota(stuck.d, npm());
  assert.equal(o2.kind, "stopped");
  assert.deepEqual(dockerCalls(stuck.exec.calls).at(-1), ["rm", "-f", "sdrr-mirror-npm"]);
  // Both fail: still "stopped" as a report, and it says so.
  const dead = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "x" } : c.args[2] === "stop" || c.args[2] === "rm" ? { code: 1, stderr: "dead" } : undefined) });
  const o3 = await checkQuota(dead.d, npm());
  assert.ok(o3.kind === "stopped" && /stopping it failed too/.test(o3.reason));
  // A purge plan that can't even be built (bad runtime) stops it too.
  const bad = fakeEngine({ used: { "sdrr-mirror-npm-data": 20 * GiB } });
  const o4 = await checkQuota({ ...bad.d, options: (m) => ({ ...mirrorOptions("gvisor", 7.1)(m), runtime: "runc" }) }, npm());
  assert.ok(o4.kind === "stopped" && /never allowed/.test(o4.reason), JSON.stringify(o4));
});

// ---------------------------------------------------------------- MirrorManager + job env

test("job env: a mirror that's up keeps the baked mirror URL; one that isn't, or that the watchdog stopped, goes upstream", async () => {
  const { d } = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "x" } : undefined) });
  const mm = new MirrorManager(d, catalog());
  assert.deepEqual(mm.jobEnv(), {}, "npm and pypi up (pinned here): no overrides");
  await mm.checkQuotas(); // can't measure npm: stopped
  assert.ok(mm.stopped.has("npm"));
  const env = mm.jobEnv();
  for (const k of ["NPM_CONFIG_REGISTRY", "YARN_REGISTRY", "YARN_NPM_REGISTRY_SERVER", "COREPACK_NPM_REGISTRY"]) assert.equal(env[k], "https://registry.npmjs.org/");
  assert.equal(env.PIP_INDEX_URL, undefined, "pypi is still up");
  // A stopped mirror is still watched: someone may start it again.
  assert.deepEqual(mm.watched().map((m) => m.name), ["npm"]);
  // The shipped catalog pins npm (OUR_IMAGE_DIGESTS): it keeps the mirror URL.
  const shipped = new MirrorManager(d, mirrorCatalog());
  assert.equal(notRunnable(mirrorCatalog().find((m) => m.name === "npm")!), null);
  assert.equal(shipped.jobEnv().NPM_CONFIG_REGISTRY, undefined);
  // Without its digest (as before the publish): npm goes upstream from the start.
  const unpinned = new MirrorManager(d, mirrorCatalog().map((m) => (m.name === "npm" ? { ...m, image: { ...m.image, digest: null } } : m)));
  assert.equal(unpinned.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/");
  // Every override is a key the image bakes, and one the container checker accepts.
  const all = new MirrorManager({ ...d, options: (m) => ({ ...mirrorOptions("gvisor", 7.1)(m), enabled: false }) }, catalog()).jobEnv();
  assert.ok(Object.keys(all).length >= 6);
  for (const [k, v] of Object.entries(all)) {
    assert.ok(k in JOB_ENV, k);
    assert.equal(registryEnvProblem(k, v), null, `${k}=${v}`);
  }
  const args = jobContainerArgs({
    name: "sdrr-job-0-abc123", runtime: "gvisor", image: `ghcr.io/saturday-drive/sdrr-base@sha256:${"a".repeat(64)}`, scratchRoot: "/var/lib/sdrr/scratch",
    memory: "4g", cpus: "2", pidsLimit: 4096, dnsIp: "10.214.0.53", passEnv: ["SDRR_JIT_CONFIG"], registryEnv: all, cmd: ["true"],
  });
  assert.deepEqual(containerArgsProblems(args, { scratchRoot: "/var/lib/sdrr/scratch", dnsIp: "10.214.0.53" }), []);
});

test("a stopped mirror stays stopped (and watched) until it's running again AND under quota; one restarted over quota is purged", async () => {
  let running = "false";
  let duFails = true;
  let used = 1 * GiB;
  const { d, exec } = fakeEngine({
    fail: (c) => {
      if (c.cmd === "du") return duFails ? { code: 1, stderr: "x" } : { code: 0, stdout: `${c.args.includes("--inodes") ? 10 : used}\t${c.args.at(-1)}\n` };
      if (c.args[2] === "container" && c.args[3] === "inspect") return { code: 0, stdout: `${running}\n` };
      return undefined;
    },
  });
  const mm = new MirrorManager(d, catalog());
  assert.equal((await mm.checkQuotas())[0]!.kind, "stopped");
  // Measurable again, but its container is still stopped: it stays stopped, and says so.
  duFails = false;
  const r2 = await mm.checkQuotas();
  assert.ok(r2[0]!.kind === "stopped" && /can't measure/.test(r2[0]!.reason), JSON.stringify(r2));
  assert.ok(mm.stopped.has("npm"));
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/");
  // Someone restarted it (sdrr cache purge) and it's over quota: purged, never unwatched.
  running = "true";
  used = 16 * GiB;
  const before = exec.calls.length;
  const r3 = await mm.checkQuotas();
  assert.equal(r3[0]!.kind, "purged");
  assert.ok(dockerCalls(exec.calls.slice(before)).some((a) => a[0] === "volume" && a[1] === "rm"));
  assert.ok(!mm.stopped.has("npm"), "running and purged: up again");
  assert.deepEqual(mm.jobEnv(), {});
  // Running and under quota from a stop: up again too.
  duFails = true;
  await mm.checkQuotas();
  duFails = false; used = 1 * GiB; running = "true";
  assert.equal((await mm.checkQuotas())[0]!.kind, "ok");
  assert.ok(!mm.stopped.has("npm"));
});

test("agent: the quota round reports purges and stops in the status file and heartbeat detail, without making the machine unhealthy", async () => {
  let round: Array<Awaited<ReturnType<MirrorManager["checkQuotas"]>>[number]> = [{ kind: "purged", mirror: "npm", used: 16 * GiB, quota: 15 * GiB, inodes: 10, quotaInodes: 2_000_000 }];
  const statuses: Array<{ problems: string[]; health: string }> = [];
  const beats: Array<{ healthy: boolean; detail: string }> = [];
  const d = {
    images: { readyFlavors: () => [] }, isPaused: () => false, now: () => Date.parse("2026-11-19T10:00:00Z"), log: quietLog(),
    writeStatus: (s: never) => { statuses.push(s); },
    heartbeat: async (r: never) => { beats.push(r); return { status: "approved", paused_by_watchdog: false }; },
    mirrors: { checkQuotas: async () => round },
  } as unknown as AgentDeps;
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 1, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: { runtime: "gvisor" } as never });
  await agent.quotaOnce();
  assert.ok(statuses.at(-1)!.problems.some((p) => /mirror npm was over its quota \(16\.0 GiB of 15\.0 GiB, 10 of 2000000 files\): purged and restarted/.test(p)));
  round = [{ kind: "ok", mirror: "npm", used: 1 * GiB, quota: 15 * GiB, inodes: 10, quotaInodes: 2_000_000 }];
  await agent.quotaOnce();
  assert.deepEqual(statuses.at(-1)!.problems, [], "cleared once it's under quota again");
  round = [{ kind: "stopped", mirror: "npm", reason: "can't measure its volume (x)" }];
  await agent.quotaOnce();
  assert.ok(statuses.at(-1)!.problems.some((p) => /mirror npm stopped by the quota watchdog: can't measure/.test(p)));
  agent.isolation = "ok";
  await agent.heartbeatOnce();
  assert.match(beats.at(-1)!.detail, /mirror npm stopped/);
  assert.equal(beats.at(-1)!.healthy, true, "jobs still run safely (public registry): not a health problem");
  assert.equal(QUOTA_POLL_MS, 600_000);
});

// ---------------------------------------------------------------- low-memory tier (HARDWARE "Low-memory machines")

test("small machine (3.2 GiB): only the DNS cache may run; every package mirror is off, unwatched, and jobs go upstream", () => {
  const { d } = fakeEngine();
  const small = mirrorOptions("gvisor", 3.2);
  for (const m of mirrorCatalog()) {
    if (m.name === "dns") assert.equal(small(m).enabled, undefined, "dns keeps its catalog default (on): rule 4");
    else assert.equal(small(m).enabled, false, `${m.name} must be off on a small machine`);
  }
  assert.ok(SMALL_TIER_MIRRORS.has("dns") && SMALL_TIER_MIRRORS.size === 1);
  const mm = new MirrorManager({ ...d, options: small }, mirrorCatalog());
  assert.deepEqual(mm.watched(), [], "nothing for the quota watchdog to measure");
  assert.equal(mm.isUp(mirrorCatalog().find((m) => m.name === "dns")!), true, "the DNS cache stays up");
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/", "npm goes straight to the public registry");
  // The purge (sdrr cache purge, the watchdog) stops every mirror but starts only dns.
  const starts = purgePlan([...mirrorCatalog()], small).filter((s) => s.kind === "start").map((s) => (s as { mirror: string }).mirror);
  assert.deepEqual(starts, ["dns"]);
});

test("standard machines keep the catalog defaults: the tier never turns a mirror on or off there", () => {
  for (const gib of [3.4, 3.8, 7.1, 31.2]) {
    const o = mirrorOptions("gvisor", gib);
    for (const m of mirrorCatalog()) assert.equal(o(m).enabled, undefined, `${gib} GiB, ${m.name}`);
  }
  // RAM is rounded like slotCount (one decimal): 3.3349 GiB reads as 3.3, a small machine.
  assert.equal(mirrorOptions("gvisor", 3.3349)(npm()).enabled, false);
});

test("a package mirror left running on a machine that is now small is stopped by the next quota round; dns and standard machines are left alone", async () => {
  // Every mirror container answers "running".
  const running = (c: Call) => (c.cmd === "docker" && c.args.includes("inspect") && c.args.includes("{{.State.Running}}") ? { code: 0, stdout: "true\n" } : undefined);
  const small = fakeEngine({ fail: running });
  const mm = new MirrorManager({ ...small.d, options: mirrorOptions("gvisor", 3.2) }, mirrorCatalog());
  await mm.checkQuotas();
  const stops = dockerCalls(small.exec.calls).filter((a) => a[0] === "stop").map((a) => a.at(-1));
  const off = mirrorCatalog().filter((m) => m.name !== "dns").map((m) => `sdrr-mirror-${m.name}`);
  assert.deepEqual(stops.sort(), off.sort(), "every package mirror stopped");
  assert.ok(!stops.includes("sdrr-mirror-dns"), "the DNS cache keeps running (rule 4)");
  assert.match(small.log.lines.join("\n"), /mirror npm: turned off on this machine: stopped/);
  // A stop that fails (stop and rm both) is reported, never silently left running.
  const stuck = fakeEngine({ fail: (c) => running(c) ?? (c.cmd === "docker" && (c.args.includes("stop") || c.args.includes("rm")) ? { code: 1, stderr: "daemon busy" } : undefined) });
  const out = await new MirrorManager({ ...stuck.d, options: mirrorOptions("gvisor", 3.2) }, mirrorCatalog()).checkQuotas();
  assert.ok(out.some((o) => o.kind === "stopped" && o.mirror === "npm" && /couldn't|still running/.test(o.reason)), JSON.stringify(out));
  // Standard machine: nothing is stopped for being "off".
  const std = fakeEngine({ fail: running });
  await new MirrorManager({ ...std.d, options: mirrorOptions("gvisor", 7.1) }, mirrorCatalog()).checkQuotas();
  assert.ok(!std.log.lines.some((l) => /turned off on this machine/.test(l)));
});
