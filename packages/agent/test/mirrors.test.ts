/**
 * The agent's mirror side (mirrors.ts): the jobs' registry overrides and the
 * quota watchdog for mirrors without their own size limit, against a fake
 * rack engine (docker volume inspect / stop / rm / run) and a fake `du`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { PATHS } from "@sdrr/shared";
import { containerArgsProblems, jobContainerArgs, registryEnvProblem } from "@sdrr/isolation";
import { AGENT_ENFORCED_QUOTAS, DEFAULT_NETWORK, JOB_ENV, mirrorArgsProblems, mirrorCatalog, mirrorRunArgs, notRunnable, purgePlan, renderConfig, volumeName, type MirrorSpec } from "@sdrr/mirrors";
import { Agent, type AgentDeps } from "../src/agent.ts";
import { Docker } from "../src/docker.ts";
import { ENFORCED_BY_AGENT, MirrorManager, MirrorsBusy, QUOTA_POLL_MS, SMALL_TIER_MIRRORS, checkQuota, measureVolume, mirrorOptions, mirrorSpecHash, realMirrorFiles, startMirror, type MirrorDeps, type MirrorFiles } from "../src/mirrors.ts";
import { TEST_VERSIONS, dockerCalls, fakeExec, memLockFs, quietLog, withTmp, type Call } from "./helpers.ts";
import { MirrorLock } from "../src/mirror-lock.ts";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const GiB = 2 ** 30;
const DATA = PATHS.dockerDataDir;
const pin = (m: MirrorSpec): MirrorSpec => ({ ...m, image: { ...m.image, digest: `sha256:${"c".repeat(64)}` } });
const catalog = () => mirrorCatalog().map(pin);
const npm = () => catalog().find((m) => m.name === "npm")!;
/** The restart a MirrorManager gives checkQuota: the one start path, its image pulled now. */
const restartWith = (d: MirrorDeps) => (m: MirrorSpec) => startMirror(d, m, d.options(m), mirrorCatalog(), "now");

interface Knobs {
  /** Pinned images present (default: all mirror images). */
  images?: string[];
  /** Mirror containers already running: name -> sdrr.spec label. */
  running?: Record<string, string>;
  /** Mirror config files already on disk (path -> content). */
  files?: Record<string, string>;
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


/** In-memory MirrorFiles: what ensure() wrote, and a switch to make writes fail. */
function memFiles(seed: Record<string, string> = {}) {
  const store = new Map(Object.entries(seed));
  const writes: string[] = [];
  let failWrites = false;
  const f: MirrorFiles & { store: Map<string, string>; writes: string[]; failWrites(on: boolean): void } = {
    store, writes,
    read: (p) => store.get(p) ?? null,
    write: (p, c) => { if (failWrites) throw new Error("EROFS: read-only file system"); writes.push(p); store.set(p, c); },
    failWrites: (on) => { failWrites = on; },
  };
  return f;
}
/** A fake rack engine + du. Volumes live where the rack engine keeps them. */
function fakeEngine(k: Knobs = {}) {
  /** Pinned images present locally (default: every mirror image, as after enroll). */
  const images = new Set(k.images ?? mirrorCatalog().filter((m) => m.image.digest).map((m) => `${m.image.ref.replace(/:[^/]*$/, "")}@${m.image.digest}`));
  /** Running mirror containers: name -> their sdrr.spec label. */
  const running = new Map<string, string>(Object.entries(k.running ?? {}));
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
      // Mirror containers and images (#25): a tiny stateful engine.
      if (a[0] === "image" && a[1] === "inspect") {
        const ref = a.at(-1)!;
        return images.has(ref) ? { stdout: JSON.stringify([ref]) } : { code: 1, stderr: `Error: No such image: ${ref}` };
      }
      if (a[0] === "pull") { images.add(a.at(-1)!); return {}; }
      if (a[0] === "container" && a[1] === "inspect" && a[3]!.includes("sdrr.spec")) {
        const label = running.get(a.at(-1)!);
        return label === undefined ? { code: 1, stderr: "Error: No such container" } : { stdout: `true ${label}\n` };
      }
      if (a[0] === "rm" && a[1] === "-f") { running.delete(a[2]!); return {}; }
      if (a[0] === "run") {
        const name = a[a.indexOf("--name") + 1]!;
        const label = a[a.indexOf("--label") + 1]?.replace(/^sdrr\.spec=/, "") ?? "";
        running.set(name, label);
        return { stdout: "cid\n" };
      }
    }
    return undefined;
  });
  const log = quietLog();
  const rulesChecks: number[] = [];
  const rulesOk = async () => { rulesChecks.push(1); return k.rules ? await k.rules() : { ok: true, problems: [] }; };
  const files = memFiles(k.files);
  const lockFs = memLockFs();
  const lock = new MirrorLock({ fs: lockFs, path: "/run/sdrr/mirrors.lock", what: "the agent", log, pid: 4242, sleep: async () => {} });
  const d: MirrorDeps = { exec, docker: new Docker(exec), log, options: mirrorOptions("gvisor", 7.1), dockerDataDir: DATA, rulesOk, net: DEFAULT_NETWORK, files, lock, lockWaitMs: 0 };
  return { exec, d, log, rulesChecks, files, images, running, lockFs };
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
  assert.deepEqual(await checkQuota(d, npm(), restartWith(d)), { kind: "ok", mirror: "npm", used: 14 * GiB, quota: 15 * GiB, inodes: 1000, quotaInodes: 2_000_000 });
  assert.deepEqual(dockerCalls(exec.calls).map((a) => a.slice(0, 2).join(" ")), ["volume inspect"], "only measured");
  // Exactly at the quota is still fine.
  const at = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB } });
  assert.equal((await checkQuota(at.d, npm(), restartWith(at.d))).kind, "ok");
});

test("quota: over it, the mirror is purged (stop, rm, volume rm, fresh start) with the cache-purge plan", async () => {
  const { d, exec, log } = fakeEngine({ used: { "sdrr-mirror-npm-data": 15 * GiB + 1 } });
  const o = await checkQuota(d, npm(), restartWith(d));
  assert.deepEqual(o, { kind: "purged", mirror: "npm", used: 15 * GiB + 1, quota: 15 * GiB, inodes: 1000, quotaInodes: 2_000_000 });
  const calls = dockerCalls(exec.calls).slice(1);
  assert.deepEqual(calls.slice(0, 3), [["stop", "--time", "10", "sdrr-mirror-npm"], ["rm", "-f", "sdrr-mirror-npm"], ["volume", "rm", "-f", "sdrr-mirror-npm-data"]]);
  // Restarted the one way (#27): its config, the spec label, then run.
  const run = calls.find((a) => a[0] === "run")!;
  assert.ok(calls.indexOf(run) > 2, "after the wipe");
  assert.match(run.join(" "), /^run -d --label sdrr\.spec=[0-9a-f]{64} /);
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
    const o = await checkQuota(d, npm(), restartWith(d));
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
  assert.equal((await checkQuota(under.d, npm(), restartWith(under.d))).kind, "ok");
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
  const o = await checkQuota(d, npm(), restartWith(d));
  assert.equal(o.kind, "purged", JSON.stringify(o));
});

test("quota: over the inode limit, under the byte limit -> purged; exactly at it is fine", async () => {
  const over = fakeEngine({ used: { "sdrr-mirror-npm-data": 1 * GiB }, inodes: { "sdrr-mirror-npm-data": 2_000_001 } });
  const o = await checkQuota(over.d, npm(), restartWith(over.d));
  assert.deepEqual(o, { kind: "purged", mirror: "npm", used: 1 * GiB, quota: 15 * GiB, inodes: 2_000_001, quotaInodes: 2_000_000 });
  assert.ok(dockerCalls(over.exec.calls).some((a) => a.join(" ") === "volume rm -f sdrr-mirror-npm-data"));
  const at = fakeEngine({ used: { "sdrr-mirror-npm-data": 1 * GiB }, inodes: { "sdrr-mirror-npm-data": 2_000_000 } });
  assert.equal((await checkQuota(at.d, npm(), restartWith(at.d))).kind, "ok");
});

test("quota: unparseable du output stops the mirror (fail closed), never purges or keeps it running", async () => {
  for (const stdout of ["4.0K\tx\n", "", "garbage", "12 /var/lib/sdrr/docker/volumes/sdrr-mirror-npm-data/_data\n"]) {
    const { d, exec } = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 0, stdout } : undefined) });
    const o = await checkQuota(d, npm(), restartWith(d));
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
  const o = await checkQuota(d, npm(), restartWith(d));
  assert.ok(o.kind === "stopped" && /can't measure its volume.*Input\/output error/.test(o.reason), JSON.stringify(o));
  assert.deepEqual(dockerCalls(exec.calls).at(-1), ["stop", "--time", "10", "sdrr-mirror-npm"]);
  assert.ok(!dockerCalls(exec.calls).some((a) => a[0] === "run"), "not restarted");
});

test("quota: a purge that fails stops the mirror; a stop that fails falls back to rm -f", async () => {
  const failRm = fakeEngine({ used: { "sdrr-mirror-npm-data": 20 * GiB }, fail: (c) => (c.args[2] === "volume" && c.args[3] === "rm" ? { code: 1, stderr: "volume is in use" } : undefined) });
  const o = await checkQuota(failRm.d, npm(), restartWith(failRm.d));
  assert.ok(o.kind === "stopped" && /purge failed \(rm-volume: volume is in use\)/.test(o.reason), JSON.stringify(o));
  // Stop fails: rm -f.
  const stuck = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "x" } : c.args[2] === "stop" ? { code: 1, stderr: "daemon busy" } : undefined) });
  const o2 = await checkQuota(stuck.d, npm(), restartWith(stuck.d));
  assert.equal(o2.kind, "stopped");
  assert.deepEqual(dockerCalls(stuck.exec.calls).at(-1), ["rm", "-f", "sdrr-mirror-npm"]);
  // Both fail: still "stopped" as a report, and it says so.
  const dead = fakeEngine({ fail: (c) => (c.cmd === "du" ? { code: 1, stderr: "x" } : c.args[2] === "stop" || c.args[2] === "rm" ? { code: 1, stderr: "dead" } : undefined) });
  const o3 = await checkQuota(dead.d, npm(), restartWith(dead.d));
  assert.ok(o3.kind === "stopped" && /stopping it failed too/.test(o3.reason));
  // A purge plan that can't even be built (bad runtime) stops it too.
  const bad = fakeEngine({ used: { "sdrr-mirror-npm-data": 20 * GiB } });
  const runcD: MirrorDeps = { ...bad.d, options: (m) => ({ ...mirrorOptions("gvisor", 7.1)(m), runtime: "runc" }) };
  const o4 = await checkQuota(runcD, npm(), restartWith(runcD));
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
    memory: "4g", cpus: "2", pidsLimit: 4096, dnsIp: "10.214.0.53", registryEnv: all, cmd: ["true"],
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

// ---------------------------------------------------------------- ensure(): mirrors exist and run (issue #25)

const OPTS = mirrorOptions("gvisor", 7.1);
const specOf = (name: string) => mirrorCatalog().find((m) => m.name === name)!;
const runnableNames = (opts = OPTS) =>
  mirrorCatalog().filter((m) => notRunnable(m, opts(m).enabled ?? m.enabledByDefault) === null).map((m) => m.name);
const runCalls = (calls: Call[]) => dockerCalls(calls).filter((a) => a[0] === "run");
const runOf = (calls: Call[], name: string) => runCalls(calls).find((a) => a.includes(`sdrr-mirror-${name}`));
const ranNames = (calls: Call[]) => runCalls(calls).map((a) => a[a.indexOf("--name") + 1]!.replace("sdrr-mirror-", ""));
const confPath = (name: string) => OPTS(specOf(name)).configHostPath;
/** A manager whose first quota round has run (as on a machine up for a while). */
async function settled(d: MirrorDeps) { const mm = new MirrorManager(d, mirrorCatalog()); await mm.checkQuotas(); return mm; }

test("ensure on a fresh machine: writes each runnable mirror's config, then starts it with its spec label; the DNS cache always", async () => {
  const { d, exec, files } = fakeEngine();
  const mm = await settled(d);
  assert.deepEqual(await mm.ensure(), []);
  const names = runnableNames();
  assert.ok(names.includes("dns"));
  assert.deepEqual(ranNames(exec.calls).sort(), [...names].sort(), "exactly the runnable mirrors start");
  for (const name of names) {
    const m = specOf(name);
    const config = renderConfig(m, DEFAULT_NETWORK, mirrorCatalog());
    assert.equal(files.store.get(confPath(name)), config, `${name}: generated config written`);
    const run = runOf(exec.calls, name)!;
    assert.ok(run.includes(`type=bind,src=${confPath(name)},dst=${m.configPath},readonly`), `${name} mounts the file just written`);
    assert.ok(run.includes("runsc") && !run.includes("runc"), "the rack runtime, never runc");
    // The label is the hash of exactly the hardened args (what mirrorRunArgs builds) and the config.
    assert.equal(run[run.indexOf("--label") + 1], `sdrr.spec=${mirrorSpecHash(mirrorRunArgs(m, OPTS(m)), config)}`);
    assert.deepEqual(run.filter((x, i) => !(x === "--label" || run[i - 1] === "--label")), mirrorRunArgs(m, OPTS(m)), `${name}: the hardened args, unchanged`);
  }
  assert.ok(mirrorCatalog().filter((m) => !names.includes(m.name)).every((m) => !files.store.has(confPath(m.name))), "nothing written for mirrors that may not run");
});

test("#45 follow-up: startMirror checks the FINAL run list (with the spec label) and refuses it when the checker does (negative case)", async () => {
  const { d, exec } = fakeEngine();
  const seen: string[][] = [];
  // The real checker passes the final list, label included...
  const real: typeof mirrorArgsProblems = (args, m, o) => { seen.push([...args]); return mirrorArgsProblems(args, m, o); };
  assert.equal(await startMirror({ ...d, argsProblems: real }, specOf("dns"), OPTS(specOf("dns")), mirrorCatalog(), "now"), null);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]![2], "--label");
  assert.match(seen[0]![3]!, /^sdrr\.spec=[0-9a-f]{64}$/);
  assert.deepEqual(runOf(exec.calls, "dns"), seen[0], "what ran is exactly what was checked");
  // ...and a refusal there starts nothing (not even the rm of the old container).
  const { d: d2, exec: exec2 } = fakeEngine();
  const why = await startMirror({ ...d2, argsProblems: () => ["--privileged is not allowed"] }, specOf("dns"), OPTS(specOf("dns")), mirrorCatalog(), "now");
  assert.match(why ?? "", /refused to start it: weaker container args: --privileged is not allowed/);
  assert.equal(runCalls(exec2.calls).length, 0);
  assert.ok(!dockerCalls(exec2.calls).some((a) => a[0] === "rm"));
});

test("a running mirror is kept only on its exact spec: an image pin bump, a hardening change or a new config recreates it (volume kept)", async () => {
  const eng = fakeEngine();
  const mm = await settled(eng.d);
  await mm.ensure();
  const first = runCalls(eng.exec.calls).length;
  assert.deepEqual(await mm.ensure(), []);
  assert.equal(runCalls(eng.exec.calls).length, first, "same spec, running: nothing restarted");
  // An older agent's container: same name, another spec (e.g. the old Unbound digest, or no --oom-score-adj).
  eng.running.set("sdrr-mirror-dns", "0".repeat(64));
  assert.deepEqual(await mm.ensure(), []);
  assert.equal(runCalls(eng.exec.calls).length, first + 1);
  assert.ok(runOf(eng.exec.calls.slice(-3), "dns"), "the DNS cache recreated on the current spec");
  // A container without any label (started before this change, or by hand).
  eng.running.set("sdrr-mirror-dns", "<no value>");
  await mm.ensure();
  assert.equal(runCalls(eng.exec.calls).length, first + 2);
  // The config on disk changed (someone edited it): rewritten, recreated.
  eng.files.store.set(confPath("dns"), "# edited\n");
  await mm.ensure();
  assert.equal(eng.files.store.get(confPath("dns")), renderConfig(specOf("dns"), DEFAULT_NETWORK, mirrorCatalog()));
  assert.equal(runCalls(eng.exec.calls).length, first + 2, "the config is part of the spec: same content again, nothing to do");
  assert.ok(!dockerCalls(eng.exec.calls).some((a) => a[0] === "volume" && a[1] === "rm"), "cache volumes are never removed by ensure");
  assert.ok(!dockerCalls(eng.exec.calls).some((a) => a[0] === "rm" && !String(a.at(-1)).startsWith("sdrr-mirror-")), "only mirror containers are ever removed");
});

test("a missing mirror image is pulled in the background, never inside preflight; the DNS cache stays a problem until it's there", async () => {
  const eng = fakeEngine({ images: [] });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const pull = eng.d.docker.pull.bind(eng.d.docker);
  eng.d.docker.pull = async (ref, t) => { await gate; return pull(ref, t); };
  const mm = await settled(eng.d);
  const p = await mm.ensure(); // returns while the pulls are still blocked
  assert.ok(p.some((x) => /^the rack DNS cache isn't running: its image is being pulled in the background/.test(x)), p.join("\n"));
  assert.ok(mm.pulling.size >= 1);
  assert.deepEqual(runCalls(eng.exec.calls), [], "nothing runs without its image");
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/", "npm not up: jobs go upstream");
  await mm.ensure();
  assert.equal(mm.pulling.size, runnableNames().length, "one pull per image, never twice");
  release();
  while (mm.pulling.size) await new Promise((r) => setImmediate(r));
  assert.deepEqual(await mm.ensure(), []);
  assert.ok(runOf(eng.exec.calls, "dns"));
  // pullNow (enroll, isolate --test): pulled first, then started, in one call.
  const now = fakeEngine({ images: [] });
  assert.deepEqual(await new MirrorManager(now.d, mirrorCatalog()).ensure({ pullNow: true, only: new Set(["dns"]) }), []);
  assert.deepEqual(ranNames(now.exec.calls), ["dns"], "only the DNS cache");
  assert.ok(dockerCalls(now.exec.calls).some((a) => a[0] === "pull"));
  const failing = fakeEngine({ images: [], fail: (c) => (c.cmd === "docker" && c.args.includes("pull") ? { code: 1, stderr: "manifest unknown" } : undefined) });
  const pf = await new MirrorManager(failing.d, mirrorCatalog()).ensure({ pullNow: true, only: new Set(["dns"]) });
  assert.ok(pf.some((x) => /couldn't pull its image .*manifest unknown/.test(x)), pf.join("\n"));
});

test("after a restart, no quota-evicted mirror starts before the first quota round (its stop lived in memory); the DNS cache does", async () => {
  const eng = fakeEngine();
  const mm = new MirrorManager(eng.d, mirrorCatalog());
  assert.deepEqual(await mm.ensure(), []);
  const agentEvicted = mirrorCatalog().filter((m) => m.eviction === "agent" && runnableNames().includes(m.name)).map((m) => m.name);
  assert.ok(agentEvicted.length >= 1);
  for (const n of agentEvicted) {
    assert.equal(runOf(eng.exec.calls, n), undefined, `${n} waits for the first quota round`);
    assert.equal(mm.isUp(specOf(n)), false, `${n} isn't up: jobs go upstream`);
  }
  assert.ok(runOf(eng.exec.calls, "dns"));
  // A round that finds npm over quota stops it: ensure then leaves it stopped.
  const over = fakeEngine({ used: { [volumeName(npm())]: 1e15 }, fail: (c) => (c.cmd === "docker" && c.args.includes("volume") && c.args.includes("rm") ? { code: 1, stderr: "volume is in use" } : undefined) });
  const mo = new MirrorManager(over.d, mirrorCatalog());
  await mo.checkQuotas();
  assert.ok(mo.stopped.has("npm"), "the round stopped it");
  const before = over.exec.calls.length;
  await mo.ensure();
  // ensure's own runs carry the spec label (the purge's restart attempt, above, doesn't).
  assert.ok(!runCalls(over.exec.calls.slice(before)).some((a) => a.includes("sdrr-mirror-npm")), "ensure doesn't bring a stopped mirror back");
  assert.equal(mo.isUp(npm()), false);
});

test("ensure() and the quota watchdog never interleave (one chain): a quota round waits for an ensure in progress", async () => {
  const eng = fakeEngine();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const raw = eng.d.docker.raw.bind(eng.d.docker);
  eng.d.docker.raw = async (args, t, s) => {
    if (args[0] === "run") { order.push("ensure:run"); await gate; }
    if (args[0] === "volume" && args[1] === "inspect") order.push("quota:measure");
    return raw(args, t, s);
  };
  const mm = await settled(eng.d);
  order.length = 0;
  eng.running.clear();
  const e = mm.ensure();
  await new Promise((r) => setImmediate(r));
  const q = mm.checkQuotas();
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ["ensure:run"], "the quota round hasn't started while ensure runs");
  release();
  await Promise.all([e, q]);
  assert.ok(order.indexOf("quota:measure") > order.lastIndexOf("ensure:run"), order.join(","));
});

test("the DNS cache not starting stops jobs (fail closed); a package mirror not starting only sends jobs upstream, and is retried", async () => {
  let failNpm = true;
  const failRun = (name: string, on: () => boolean) => (c: Call) =>
    (c.cmd === "docker" && c.args.includes("run") && c.args.includes(`sdrr-mirror-${name}`) && on() ? { code: 125, stderr: "Error response from daemon: boom" } : undefined);
  const dns = fakeEngine({ fail: failRun("dns", () => true) });
  const p = await (await settled(dns.d)).ensure();
  assert.equal(p.length, 1);
  assert.match(p[0]!, /^the rack DNS cache isn't running: couldn't start it: Error response from daemon: boom/);
  const eng = fakeEngine({ fail: failRun("npm", () => failNpm) });
  const mm = await settled(eng.d);
  assert.deepEqual(await mm.ensure(), [], "npm failing is not a reason to stop jobs");
  assert.match(mm.startFailed.get("npm") ?? "", /couldn't start it/);
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/", "jobs go to the public registry meanwhile");
  failNpm = false;
  assert.deepEqual(await mm.ensure(), []);
  assert.equal(mm.startFailed.has("npm"), false, "retried and up");
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, undefined);
});

test("ensure: an unwritable config, args the mirror checker refuses (runc), or a DNS cache that may not run here never start it", async () => {
  const ro = fakeEngine();
  ro.files.failWrites(true);
  const p = await (await settled(ro.d)).ensure();
  assert.ok(p.some((x) => /^the rack DNS cache isn't running: couldn't write its config .*EROFS/.test(x)), p.join("\n"));
  assert.deepEqual(runCalls(ro.exec.calls), []);
  const runc = fakeEngine();
  const p2 = await (await settled({ ...runc.d, options: (m) => ({ ...OPTS(m), runtime: "runc" }) })).ensure();
  assert.ok(p2.some((x) => /DNS cache isn't running: refused to start it: .*runc/.test(x)), p2.join("\n"));
  assert.deepEqual(runCalls(runc.exec.calls), [], "plain runc is never started");
  const off = fakeEngine();
  const p3 = await (await settled({ ...off.d, options: (m) => ({ ...OPTS(m), enabled: m.name === "dns" ? false : undefined }) })).ensure();
  assert.ok(p3.some((x) => /^the rack DNS cache may not run here/.test(x)), p3.join("\n"));
});

test("ensure on a small machine starts only the DNS cache; a mirror the quota watchdog stopped stays stopped", async () => {
  const small = fakeEngine();
  assert.deepEqual(await (await settled({ ...small.d, options: mirrorOptions("gvisor", 3.2) })).ensure(), []);
  assert.deepEqual(ranNames(small.exec.calls), ["dns"]);
  const q = fakeEngine();
  const mm = await settled(q.d);
  mm.stopped.set("npm", "over its quota and the purge failed");
  await mm.ensure();
  assert.equal(runOf(q.exec.calls, "npm"), undefined, "stays stopped until a purge");
  assert.ok(runOf(q.exec.calls, "dns"));
});

test("realMirrorFiles: missing reads as null; writes are atomic and 0644 (the mirror's non-root uid reads it) even under the agent's UMask 0077", () => withTmp((dir) => {
  const p = join(dir, "mirrors", "dns", "unbound.conf");
  assert.equal(realMirrorFiles.read(p), null);
  const old = process.umask(0o077);
  try {
    realMirrorFiles.write(p, "server:\n");
    realMirrorFiles.write(p, "server:\n  verbosity: 0\n");
  } finally { process.umask(old); }
  assert.equal(realMirrorFiles.read(p), "server:\n  verbosity: 0\n");
  assert.equal(statSync(p).mode & 0o777, 0o644);
  assert.equal(statSync(join(dir, "mirrors", "dns")).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, "mirrors")).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(join(dir, "mirrors", "dns")), ["unbound.conf"], "no temp file left behind");
  // A read error other than "missing" is not mistaken for "no config yet".
  assert.throws(() => realMirrorFiles.read(dir), /EISDIR/);
}));

// ---------------------------------------------------------------- the mirrors lock and purgeAll (issue #27)

/** A second process (the CLI) on the same machine: same lock file, another pid. */
const cliLock = (lockFs: ReturnType<typeof memLockFs>, log = quietLog()) =>
  new MirrorLock({ fs: lockFs, path: "/run/sdrr/mirrors.lock", what: "sdrr cache purge", log, pid: 777, sleep: async () => {} });

test("#27: while a purge holds the mirrors lock, the agent starts and stops nothing, no mirror counts as up, and preflight fails (DNS)", async () => {
  const eng = fakeEngine();
  const mm = await settled(eng.d);
  await mm.ensure();
  const before = eng.exec.calls.length;
  const purge = cliLock(eng.lockFs);
  assert.deepEqual(await purge.acquire(0), { ok: true });
  const p = await mm.ensure();
  assert.deepEqual(p, ["the rack DNS cache can't be checked: mirrors are locked by sdrr cache purge (pid 777, since " + JSON.parse(eng.lockFs.files.get("/run/sdrr/mirrors.lock")!).since + ")"]);
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, "https://registry.npmjs.org/", "nothing is up: jobs go upstream");
  assert.deepEqual(await mm.checkQuotas(), [], "the quota round is skipped too");
  assert.match(eng.log.lines.join("\n"), /quota round skipped: mirrors are locked by sdrr cache purge/);
  assert.ok(!eng.exec.calls.slice(before).some((c) => c.cmd === "docker" || c.cmd === "du"), "no docker call and no measuring while locked");
  purge.release();
  assert.deepEqual(await mm.ensure(), [], "free again: back to normal");
  assert.equal(mm.jobEnv().NPM_CONFIG_REGISTRY, undefined);
  assert.equal(eng.lockFs.files.size, 0, "the agent released it");
});

test("#27: purgeAll wipes every mirror under the lock, then starts what may run with its config and spec label; the next ensure() leaves them alone", async () => {
  const eng = fakeEngine();
  const mm = new MirrorManager(eng.d, mirrorCatalog()); // a fresh CLI process: no quota round yet
  let sawLock = false;
  const raw = eng.d.docker.raw.bind(eng.d.docker);
  eng.d.docker.raw = async (args, t, s) => { if (args[0] === "volume" && args[1] === "rm") sawLock = eng.lockFs.files.has("/run/sdrr/mirrors.lock"); return raw(args, t, s); };
  assert.deepEqual(await mm.purgeAll(), { purged: true, failed: [] });
  assert.ok(sawLock, "volumes are removed while the lock is held");
  assert.equal(eng.lockFs.files.size, 0, "released afterwards");
  const calls = dockerCalls(eng.exec.calls);
  for (const m of mirrorCatalog()) assert.ok(calls.some((a) => a.join(" ") === `volume rm -f ${volumeName(m)}`), m.name);
  const firstRun = calls.findIndex((a) => a[0] === "run");
  assert.ok(calls.findLastIndex((a) => a[0] === "volume" && a[1] === "rm") < firstRun, "every wipe before any start");
  // Fresh volumes: npm starts too, no quota round needed.
  assert.deepEqual(ranNames(eng.exec.calls).sort(), [...runnableNames()].sort());
  for (const run of runCalls(eng.exec.calls)) assert.match(run.join(" "), /^run -d --label sdrr\.spec=[0-9a-f]{64} /);
  const n = runCalls(eng.exec.calls).length;
  assert.deepEqual(await (await settled(eng.d)).ensure(), []);
  assert.equal(runCalls(eng.exec.calls).length, n, "no double restart after a purge");
});

test("#27: purgeAll purges nothing at all ({ purged: false }) when the lock is held, the rules aren't loaded, or the plan can't be built (runc)", async () => {
  const held = fakeEngine();
  await new MirrorLock({ fs: held.lockFs, path: "/run/sdrr/mirrors.lock", what: "the agent", log: quietLog(), pid: 4243 }).acquire(0);
  const p = await new MirrorManager(held.d, mirrorCatalog()).purgeAll();
  assert.equal(p.purged, false);
  assert.match(p.purged ? "" : p.why, /^mirrors are locked by the agent \(pid 4243/);
  assert.ok(!dockerCalls(held.exec.calls).length, "not one docker call");
  const norules = fakeEngine({ rules: async () => ({ ok: false, problems: ["table bridge sdrr is missing"] }) });
  const p2 = await new MirrorManager(norules.d, mirrorCatalog()).purgeAll();
  assert.deepEqual(p2, { purged: false, why: "the isolation rules aren't loaded as generated: table bridge sdrr is missing" });
  assert.ok(!dockerCalls(norules.exec.calls).length);
  const runc = fakeEngine();
  const p3 = await new MirrorManager({ ...runc.d, options: (m) => ({ ...OPTS(m), runtime: "runc" }) }, mirrorCatalog()).purgeAll();
  assert.match(p3.purged ? "" : p3.why, /^its plan can't be built: .*never allowed/);
  assert.ok(!dockerCalls(runc.exec.calls).length, "nothing removed when it couldn't start them again");
  for (const e of [held, norules, runc]) assert.ok(![...e.lockFs.files.values()].some((v) => JSON.parse(v).pid === 4242), "the manager never leaves its lock behind");
});

test("#27 (review S3): a mirror whose wipe failed is stopped, NOT started again on its old volume; a failed start is reported", async () => {
  const busy = fakeEngine({ fail: (c) => (c.cmd === "docker" && c.args.includes("volume") && c.args.includes("rm") && c.args.includes("sdrr-mirror-npm-data") ? { code: 1, stderr: "volume is in use" } : undefined) });
  const mm = new MirrorManager(busy.d, mirrorCatalog());
  assert.deepEqual(await mm.purgeAll(), { purged: true, failed: ["npm: rm-volume failed: volume is in use"] });
  assert.ok(!runCalls(busy.exec.calls).some((a) => a.includes("sdrr-mirror-npm")), "npm never restarted on its old volume");
  assert.ok(dockerCalls(busy.exec.calls).some((a) => a[0] === "stop" && a.at(-1) === "sdrr-mirror-npm"), "and stopped");
  assert.equal(mm.isUp(npm()), false, "jobs use the public registry");
  assert.match(mm.startFailed.get("npm")!, /its purge failed/);
  assert.ok(runOf(busy.exec.calls, "dns"), "the others are started as usual");
  const noStart = fakeEngine({ fail: (c) => (c.cmd === "docker" && c.args.includes("run") && c.args.includes("sdrr-mirror-pypi") ? { code: 125, stderr: "boom" } : undefined) });
  assert.deepEqual(await new MirrorManager(noStart.d, mirrorCatalog()).purgeAll(), { purged: true, failed: ["pypi: start failed: couldn't start it: boom"] });
});

// ---------------------------------------------------------------- #40 B4: a quota round never stalls preflight unboundedly

test("B4: ensure() waits at most lockWaitMs for a quota round in progress, then fails closed with MirrorsBusy and never acts late", async () => {
  const eng = fakeEngine();
  const busy = await settled({ ...eng.d, lockWaitMs: 50 }); // first quota round done
  const raw = eng.exec.run.bind(eng.exec);
  // The next round's `du` hangs (a slow disk, a huge cache volume) until released.
  let release2!: () => void;
  const gate2 = new Promise<void>((r) => { release2 = r; });
  eng.exec.run = async (cmd, args, o) => { if (cmd === "du") await gate2; return raw(cmd, args, o); };
  eng.running.clear(); // every mirror needs a start: an ensure that ran would `docker run`
  const runsBefore = eng.exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run").length;
  const round = busy.checkQuotas();
  const t0 = Date.now();
  const got = await Promise.race([busy.ensure().then(() => "resolved", (e: unknown) => e), new Promise((r) => setTimeout(() => r("hung"), 1500))]);
  assert.ok(got instanceof MirrorsBusy, `ensure() must give up (got ${String(got)})`);
  assert.match((got as Error).message, /quota round or a purge\) is still running after 0 s: retrying soon/);
  assert.ok(Date.now() - t0 < 1000, "bounded by lockWaitMs, not by the du runs");
  release2();
  await round;
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(eng.exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run").length, runsBefore, "the ensure that gave up never ran after the round");
  // The next ensure runs normally once the chain is free.
  assert.deepEqual(await busy.ensure(), []);
  assert.ok(eng.exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run").length > runsBefore);
});

test("B4: an idle chain doesn't make ensure() busy (lockWaitMs 0 still runs it)", async () => {
  const eng = fakeEngine();
  const mm = await settled(eng.d); // lockWaitMs: 0
  assert.deepEqual(await mm.ensure(), []);
});

test("B4: both du runs of one measurement share one time budget; past it the volume is unmeasurable and the mirror is stopped (fail closed)", async () => {
  let clock = 1_000_000;
  const timeouts: number[] = [];
  const eng = fakeEngine();
  const raw = eng.exec.run.bind(eng.exec);
  eng.exec.run = async (cmd, args, o) => {
    if (cmd === "du") { timeouts.push(o?.timeoutMs ?? -1); clock += 250_000; } // each run takes 250 s of the fake clock
    return raw(cmd, args, o);
  };
  const d: MirrorDeps = { ...eng.d, now: () => clock, duBudgetMs: 300_000 };
  // The first run gets the whole budget, the second only what is left (50 s).
  await assert.doesNotReject(measureVolume(d, npm()));
  assert.deepEqual(timeouts, [300_000, 50_000]);
  // A first run that used it all: the second never runs, the measurement fails, the round stops the mirror.
  timeouts.length = 0;
  eng.exec.run = async (cmd, args, o) => {
    if (cmd === "du") { timeouts.push(o?.timeoutMs ?? -1); clock += 300_000; }
    return raw(cmd, args, o);
  };
  await assert.rejects(measureVolume(d, npm()), /no time left of the 300 s measurement budget/);
  assert.deepEqual(timeouts, [300_000]);
  const o = await checkQuota(d, npm(), restartWith(d));
  assert.equal(o.kind, "stopped");
  assert.match(o.kind === "stopped" ? o.reason : "", /can't measure its volume .*no time left/);
});
