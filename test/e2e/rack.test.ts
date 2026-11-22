/**
 * End to end: the `sdrr` CLI and the agent against the REAL broker.
 *
 * Real: the broker (in-process, real schema on SQLite, real GitHubClient,
 * broker/test/helpers/world.ts), the CLI router, the agent's enroll/remove,
 * BOTH agent processes as the services wire them: root's Agent (preflight,
 * slots, runOneJob, spool) talking only to its NetLink, and the net side
 * (runNetSide with the signed BrokerClient and the machine key) on a real
 * unix socket, proving the key in the handshake; the status file contract;
 * one rack configuration (the broker bundles the same rack.json the
 * machine installed, and refuses /jit with `outdated` otherwise).
 * Fake: GitHub (FakeGitHub, which also flags any runner-group write), and the
 * machine: a temp dir as its filesystem, nft/docker answered by the agent's
 * fake rack host (real nft verifier, real probe logic on an isolated fake
 * network), host network facts. Nothing touches the real system.
 *
 * Machine signatures carry the real clock (BrokerClient doesn't take a
 * clock), so the broker's clock is set to now.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { generateMachineKey, JIT_CONFIG_ENV, parseAgentStatus } from "@sdrr/shared";
import {
  BACKOFF_MIN_MS, BrokerClient, BrokerError, NetLink, OUTDATED_POLL_MS, REFUSED_POLL_MS, agentVersionAt, buildAgent, githubDeviceFlow, installedAgentDir, installedRackFile,
  listSpool, loadAgentConfig, loadManifest, loadMachineKey, netSideDeps, runNetSide, scratchTrashIdle, uploadSpool, versionsOf, type Agent, type FetchLike,
} from "@sdrr/agent";
import { main } from "@sdrr/cli";
import { ORIGIN, World } from "../../broker/test/helpers/world.ts";
import { FAKE_JIT_CONFIG } from "../../broker/test/helpers/fake-github.ts";
import { HOST_FACTS, PERSON, TEST_STEPS_WITH_NFT, fakeMachine, machineExec, rackSettings, type FakeMachineOptions } from "../../packages/cli/test/machine.ts";
import { DOCKER_FORWARD_DROP, nftChains } from "../../packages/agent/test/fakehost.ts";
import { FOREIGN_FORWARD_DROP } from "@sdrr/isolation";
import { s5Like } from "../../packages/cli/test/helpers.ts";
import { canRead } from "../../packages/cli/src/machine.ts";
import type { HostKnobs } from "../../packages/agent/test/fakehost.ts";
import { FAKE_NET_UID, fakeKeyFile, quietLog, seedAccounts, withTmp } from "../../packages/agent/test/helpers.ts";

const FAKE_JIT = FAKE_JIT_CONFIG; // what FakeGitHub's generate-jitconfig returns
const FAKE_JIT_FILE_MARKER = "fake-jit-rsa-marker"; // inside its .credentials_rsaparams
// A token-shaped string, built at runtime (never a literal credential in the repo).
const LEAKED = ["ghs", "E2eLeak0".repeat(5)].join("_");

/** Every file under root (relative path -> sha256), for an exact before/after comparison. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { out[`${relative(root, p)}/`] = "dir"; walk(p); } else out[relative(root, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return out;
}

/** The world, a machine root, and one fetch that routes to the real broker or the fake GitHub. */
async function setup(root: string, o: { brokerRack?: unknown } = {}) {
  // The broker bundles the same config/rack.json the machine installs (one rack configuration).
  const w = await World.create({ rackConfig: o.brokerRack ?? JSON.parse(rackSettings()) });
  w.nowMs = Date.now(); // signatures use the real clock
  for (const d of ["etc/systemd/system", "var/lib", "opt", "run"]) mkdirSync(join(root, d), { recursive: true });
  seedAccounts(root);
  const brokerCalls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (url.startsWith("https://github.com/")) return await w.gh.fetch(url, init);
    if (!url.startsWith(`${ORIGIN}/`)) throw new Error(`unexpected host: ${url}`);
    brokerCalls.push(`${init.method} ${new URL(url).pathname}`);
    return await w.broker.fetch(new Request(url, {
      method: init.method, headers: { ...init.headers, "cf-connecting-ip": "203.0.113.9" }, ...(init.body !== undefined ? { body: init.body } : {}),
    }));
  };
  return { w, fetch, brokerCalls, before: snapshotTree(root) };
}

/** Run `sdrr <argv>` through the real router on the fake machine. */
async function sdrr(argv: string[], root: string, o: FakeMachineOptions) {
  const sys = s5Like();
  const m = fakeMachine(root, o);
  sys.machine = m;
  let out = "", err = "";
  const code = await main(argv, sys, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err, m };
}

/** Every live net side, stopped after each test. */
const live: Array<() => Promise<void>> = [];
test.afterEach(async () => { for (const stop of live.splice(0)) await stop(); });

/**
 * The agent as the two services build it, on the fake host: root's Agent
 * (buildAgent) with its NetLink, and the net side with the machine key and
 * the signed broker client, on a real unix socket. Only host facts, disk and
 * the clock-free bits are pinned.
 */
async function agentFor(root: string, fetch: FetchLike, knobs: HostKnobs = {}) {
  const paths = fakeMachine(root).paths;
  const manifest = loadManifest(paths.manifestFile)!;
  // What main.ts loads: agent.json (local values) + the INSTALLED rack.json.
  const loaded = await loadAgentConfig({ localFile: paths.configDir + "/agent.json", rackFile: join(root, installedRackFile(manifest)!) });
  // What net-main.ts loads: the key, the net user's (0600).
  const key = loadMachineKey(join(root, "etc/sdrr-agent/machine.key"), [FAKE_NET_UID], fakeKeyFile(join(root, "etc/sdrr-agent/machine.key"), 0o100600, FAKE_NET_UID));
  // The caller's knobs object itself (not a copy), so a test can change the host while the agent runs.
  knobs.diag ??= { "Runner_20261119-120000-utc.log": `runner ok\nAuthorization: token ${LEAKED}\n` };
  const { exec, host } = machineExec(knobs);
  const log = quietLog(), netLog = quietLog();
  // The socket in a short temp dir (unix socket paths are limited to 107 bytes).
  const sockDir = mkdtempSync(join(tmpdir(), "e2e-"));
  const socketPath = join(sockDir, "r", "s");
  const link = new NetLink({ socketPath, machineId: loaded.local.machine_id!, publicKey: loaded.local.machine_public_key!, gid: null, log, requestTimeoutMs: 10_000 });
  await link.listen();
  let stopped = false;
  const net = { log: netLog, stop: async () => { stopped = true; await link.close(); await served; } };
  const served = runNetSide(netSideDeps(key, ORIGIN, { socketPath, spoolDir: paths.spoolDir, statusFile: paths.statusFile, fetch, log: netLog }),
    { stopped: () => stopped, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))), retryMs: 20 });
  live.push(async () => { await net.stop(); rmSync(sockDir, { recursive: true, force: true }); });
  for (let i = 0; i < 200 && !link.connected; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(link.connected, "the net side proved the machine key and is connected");
  const versions = versionsOf(agentVersionAt(join(root, installedAgentDir(manifest)!)), loaded.rack);
  const agent: Agent = buildAgent(loaded, paths, { net: link, versions, exec, log, memTotalGib: 7.1, cpuCount: 4 });
  agent.d.host = async () => HOST_FACTS;
  agent.d.controls = async (_ip, ports) => (ports ? [...ports].slice(0, 1) : [22]);
  agent.d.freeBytes = () => 100 * 2 ** 30;
  agent.d.fsType = () => 0xef53; // ext4: scratch on the SSD
  agent.d.diskPollMs = 5;
  return { agent, exec, host, key, paths, log, link, net };
}

/** The status file as the net side last wrote it (root's writes are fire-and-forget: this one is awaited). */
async function flushStatus(agent: Agent, link: NetLink): Promise<void> {
  await link.status(agent.status());
}

/**
 * A freshly approved agent's start: the first preflight runs BEFORE the first
 * heartbeat (Agent.startup), so the first thing the broker hears is a real
 * isolation result. The machine is never reported unhealthy just because
 * nothing was checked yet: no approved -> unhealthy -> approved flap, and
 * the first /jit isn't refused. Asserts exactly that, against the real
 * broker's audit log.
 */
async function firstMinute(agent: Agent, w: World): Promise<void> {
  await agent.d.images.refresh();
  if (agent.isolation === "unknown") await agent.preflightOnce();
  assert.equal(agent.isolation, "ok");
  assert.deepEqual(await agent.heartbeatOnce(), { status: "approved", paused_by_watchdog: false });
  assert.equal(agent.brokerHold, null);
  const events = (await w.store.auditLog()).map((e) => e.event);
  assert.ok(!events.includes("machine.unhealthy"), `no unhealthy flap at start-up: ${events.join(", ")}`);
}

const ROOT_OPTS = (fetch: FetchLike): FakeMachineOptions => ({ fetch, enrollProbes: PERSON, uid: () => 0 });

test("e2e: enroll -> pending -> approve -> one job end to end -> status -> pause/resume -> remove", () => withTmp(async (root) => {
  const { w, fetch, brokerCalls, before } = await setup(root);

  // 1. `sudo sdrr enroll` at a terminal: install (fake), self-test, device flow, /enroll/finish -> pending.
  const enrolled = await sdrr(["enroll"], root, ROOT_OPTS(fetch));
  assert.equal(enrolled.code, 0, enrolled.err);
  const id = /machine id: +([a-z2-7]{10})/.exec(enrolled.out)![1]!;
  assert.match(enrolled.out, /owner: +alice[\s\S]*waiting for a runner-rack-admins approval/);
  assert.match(enrolled.out, /Code: {2}WDJB-MJHT/);
  assert.equal((await w.store.getMachine(id))?.status, "pending");
  assert.deepEqual(brokerCalls, ["POST /enroll/start", "POST /enroll/finish"]);

  // 2. /jit is refused while pending (403), and the agent never asks while held.
  const { agent, exec, host, key, paths, log, link, net } = await agentFor(root, fetch);
  const client = new BrokerClient({ baseUrl: ORIGIN, fetch, identity: { machineId: key.machine_id, privateKey: key.private_key } });
  await assert.rejects(client.jit(0), (e: unknown) => e instanceof BrokerError && e.status === 403 && e.code === "forbidden");
  assert.equal(await agent.heartbeatOnce(), null, "nothing is reported before the first check");
  await agent.d.images.refresh();
  assert.equal(await agent.startup(), true);
  assert.equal(agent.isolation, "ok", "the first preflight ran before the first heartbeat");
  assert.match(agent.brokerHold!, /pending/);
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "paused");

  // 3. An admin approves. 4. The watchdog runs.
  assert.equal((await w.req("POST", `/machines/${id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  assert.equal((await w.tick()).watchdog.ok, true);

  // 5. One job end to end, right after approval (see firstMinute: no start-up flap).
  await firstMinute(agent, w);
  const jitBefore = brokerCalls.filter((c) => c === "POST /jit").length;
  const callsBefore = exec.calls.length;
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind, "done", JSON.stringify(r.outcome));
  const runner = r.outcome.kind === "done" ? r.outcome.runner : "";
  assert.equal(runner, `sdrr-${id}-0-1`, "the first JIT config minted for this machine");
  assert.equal(brokerCalls.filter((c) => c === "POST /jit").length, jitBefore + 1);
  // Preflight really ran: rules applied and verified, the quick self-test container came and went.
  const slotCalls = exec.calls.slice(callsBefore);
  assert.ok(slotCalls.some((c) => c.cmd === "nft" && c.args[0] === "-f"));
  const allRuns = slotCalls.filter((c) => c.cmd === "docker" && c.args[2] === "run");
  // #25: the agent itself started the rack DNS cache at start-up, from the config it wrote (nobody ran a
  // purge), labelled with its spec; this slot's preflight found it running on that spec and left it alone.
  const dnsRuns = exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run" && c.args.includes("sdrr-mirror-dns"));
  assert.equal(dnsRuns.length, 1, "the DNS cache was started by the agent, once");
  assert.ok(dnsRuns[0]!.args.some((x) => /^sdrr\.spec=[0-9a-f]{64}$/.test(x)), "with its spec label");
  assert.ok(!allRuns.some((c) => c.args.includes("sdrr-mirror-dns")), "not restarted while it runs on the current spec");
  assert.ok(existsSync(join(paths.stateDir, "mirrors/dns/unbound.conf")), "its config was written by the agent");
  const runs = allRuns.filter((c) => !c.args.join(" ").includes("sdrr-mirror-"));
  assert.equal(runs.length, 2, "the self-test container, then the job container");
  assert.match(runs[0]!.args.join(" "), /--name sdrr-job-st-/);
  // #40: the JIT config reached the runner ONLY as its three files in _cfg: in no argv and no environment.
  const job = runs[1]!;
  const jobName0 = job.args[job.args.indexOf("--name") + 1]!;
  assert.deepEqual(Object.keys(host.runnerConfigs.get(jobName0) ?? {}).sort(), [".credentials", ".credentials_rsaparams", ".runner"]);
  assert.match(host.runnerConfigs.get(jobName0)![".credentials_rsaparams"]!.text, new RegExp(FAKE_JIT_FILE_MARKER));
  assert.ok(!job.args.includes(JIT_CONFIG_ENV) && job.opts?.env?.[JIT_CONFIG_ENV] === undefined, "no SDRR_JIT_CONFIG at all");
  for (const c of exec.calls) {
    assert.ok(![...c.args, ...Object.values(c.opts?.env ?? {}).map(String)].some((a) => a.includes(FAKE_JIT) || a.includes(FAKE_JIT_FILE_MARKER)), `JIT config in argv or env: ${c.cmd} ${c.args.slice(0, 4).join(" ")}`);
  }
  // The container is removed (verified), and nothing of the job is left but the spooled _diag.
  const jobName = job.args[job.args.indexOf("--name") + 1]!;
  assert.ok(exec.calls.some((c) => c.cmd === "docker" && c.args.slice(2).join(" ") === `rm -f ${jobName}`));
  assert.ok(!host.alive.has(jobName));
  await scratchTrashIdle(); // removal moves scratch into .trash and deletes it in the background (#40 B5)
  assert.deepEqual(readdirSync(paths.scratchRoot).filter((e) => e !== ".trash"), [], "scratch wiped");
  assert.deepEqual(readdirSync(join(paths.scratchRoot, ".trash")), [], "and nothing left in .trash");
  assert.equal(listSpool(paths.spoolDir).length, 1);
  // _diag is uploaded in the background step (root hands the entry NAME to the net side) and stored redacted.
  assert.equal(await uploadSpool(paths.spoolDir, agent.d.uploadEntry, log), 1);
  assert.equal(listSpool(paths.spoolDir).length, 0, "uploaded entries leave the spool");
  const stored = await w.req("GET", `/logs/${runner}`, { headers: { authorization: "Bearer tok-admin" } });
  assert.equal(stored.status, 200);
  const text = gunzipSync(Buffer.from(await stored.arrayBuffer())).toString("latin1");
  assert.match(text, /runner ok/);
  assert.ok(!text.includes(LEAKED), "the token never reaches the broker's storage");

  // The JIT config crossed the socket only, and its files lived only in the job's scratch: nothing under the machine root holds either now, no log line on either side.
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []));
  for (const f of walk(root)) assert.ok(!readFileSync(f).includes(FAKE_JIT) && !readFileSync(f).includes(FAKE_JIT_FILE_MARKER), `${f} holds the JIT config or one of its files (the job's _cfg goes with its scratch)`);
  for (const line of [...log.lines, ...net.log.lines]) assert.ok(!line.includes(FAKE_JIT), line);

  // 6. Heartbeat: approved, healthy, with the versions the broker compares (current).
  const hb = await agent.heartbeatOnce();
  assert.deepEqual(hb, { status: "approved", paused_by_watchdog: false });
  const row = (await w.store.getMachine(id))!;
  assert.ok(row.last_seen);
  assert.equal(row.rack_config_hash, w.rackHash, "the machine and the broker hash the same rack.json");
  assert.equal(row.agent_commit, agent.o.versions.commit);
  await flushStatus(agent, link);

  // 7. `sdrr status`, as a normal user: what the agent wrote, through the shared contract.
  const st = await sdrr(["status"], root, { uid: () => 1000, readable: canRead });
  assert.equal(st.code, 0, st.err);
  assert.match(st.out, new RegExp(`machine ${id}[\\s\\S]*approval: +approved[\\s\\S]*health: +healthy, isolation ok[\\s\\S]*slot 0: +cleaning \\(${runner}\\)`));
  assert.ok(parseAgentStatus(readFileSync(paths.statusFile, "utf8")).ok);

  // 8. pause -> no new /jit; resume -> the next job comes.
  assert.equal((await sdrr(["pause"], root, ROOT_OPTS(fetch))).code, 0);
  const jitPaused = brokerCalls.filter((c) => c === "POST /jit").length;
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "paused");
  assert.equal(brokerCalls.filter((c) => c === "POST /jit").length, jitPaused, "no /jit while paused");
  await flushStatus(agent, link);
  assert.match((await sdrr(["status"], root, { uid: () => 1000, readable: canRead })).out, /paused: +yes/);
  assert.equal((await sdrr(["resume"], root, ROOT_OPTS(fetch))).code, 0);
  const again = await agent.slotOnce(0, 0);
  assert.equal(again.outcome.kind, "done");
  assert.equal(brokerCalls.filter((c) => c === "POST /jit").length, jitPaused + 1);

  // 9. `sudo sdrr remove`: revoked at the broker (runners deleted at GitHub), key dead, every manifest entry undone.
  assert.ok(w.gh.runners.size >= 1);
  await net.stop(); // the services stop first (remove's systemctl stop, in the fake)
  const removed = await sdrr(["remove"], root, ROOT_OPTS(fetch));
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, new RegExp(`Revoked machine ${id}`));
  assert.equal(w.gh.runners.size, 0, "its runners are deleted from GitHub");
  assert.equal((await w.store.getMachine(id))?.status, "revoked");
  await assert.rejects(client.heartbeat({ healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: [] }),
    (e: unknown) => e instanceof BrokerError && e.status === 401);
  assert.deepEqual(snapshotTree(root), before, "the machine is exactly as before enroll");

  // The broker never wrote to the runner group; the fake saw nothing unexpected.
  assert.deepEqual(w.gh.violations, []);
}));

/** Enroll through the CLI, approve, tick, and build the agent (for the negative cases). */
async function approvedMachine(root: string) {
  const s = await setup(root);
  const e = await sdrr(["enroll"], root, ROOT_OPTS(s.fetch));
  assert.equal(e.code, 0, e.err);
  const a = await agentFor(root, s.fetch);
  assert.equal((await s.w.req("POST", `/machines/${a.key.machine_id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  await s.w.tick();
  await firstMinute(a.agent, s.w);
  return { ...s, ...a };
}

test("e2e negative: runner-group drift -> /jit 503 rack_paused; the agent backs off without going unhealthy, then holds", () => withTmp(async (root) => {
  const { w, agent, paths, brokerCalls, key, fetch, link } = await approvedMachine(root);
  w.gh.group.allows_public_repositories = true; // someone changed the group by hand
  const verdict = await w.tick();
  assert.equal(verdict.watchdog.ok, false);
  const client = new BrokerClient({ baseUrl: ORIGIN, fetch, identity: { machineId: key.machine_id, privateKey: key.private_key } });
  await assert.rejects(client.jit(0), (e: unknown) => e instanceof BrokerError && e.status === 503 && e.code === "rack_paused");
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind, "broker_error");
  assert.match(r.outcome.kind === "broker_error" ? r.outcome.error : "", /503 rack_paused/);
  assert.ok(r.waitMs >= BACKOFF_MIN_MS / 2 && r.waitMs <= BACKOFF_MIN_MS, `back off with jitter, got ${r.waitMs}`);
  await flushStatus(agent, link);
  const s = parseAgentStatus(readFileSync(paths.statusFile, "utf8"));
  assert.ok(s.ok);
  if (s.ok) {
    assert.equal(s.value.health, "healthy", "a paused rack isn't this machine's fault");
    assert.equal(s.value.slots[0]!.state, "backoff");
  }
  // The next heartbeat says why; the agent then holds and stops asking.
  assert.deepEqual(await agent.heartbeatOnce(), { status: "approved", paused_by_watchdog: true });
  const n = brokerCalls.filter((c) => c === "POST /jit").length;
  assert.equal((await agent.slotOnce(0, 0)).outcome.kind, "paused");
  assert.equal(brokerCalls.filter((c) => c === "POST /jit").length, n);
  assert.deepEqual(w.gh.violations, [], "the watchdog only reads the group, never fixes it");
}));

test("e2e negative: an outsider's device-flow token -> enroll fails, never registered; remove cleans everything", () => withTmp(async (root) => {
  const { w, fetch, brokerCalls, before } = await setup(root);
  w.gh.deviceFlow.token = "tok-outsider";
  const e = await sdrr(["enroll"], root, ROOT_OPTS(fetch));
  assert.equal(e.code, 1);
  assert.match(e.err, /broker 403 forbidden: not an active member of Saturday-Drive[\s\S]*\.\/setup\.sh remove/);
  assert.ok(!brokerCalls.includes("POST /jit"));
  const listed = await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-admin" } });
  assert.deepEqual(((await listed.json()) as { machines: unknown[] }).machines, [], "no machine record at the broker");
  // remove: nothing to revoke at the broker (it says so, exit 1 so a person looks), everything local undone.
  const r = await sdrr(["remove"], root, ROOT_OPTS(fetch));
  assert.equal(r.code, 1);
  assert.match(r.err, /couldn't revoke machine [a-z2-7]{10} with the broker \(broker 401 unauthorized/);
  assert.deepEqual(snapshotTree(root), before, "nothing stays installed");
  assert.deepEqual(w.gh.violations, []);
}));

test("e2e negative: a request signed with another key is 401 on every machine endpoint", () => withTmp(async (root) => {
  const { w, key, fetch } = await approvedMachine(root);
  const other = await generateMachineKey();
  const forged = new BrokerClient({ baseUrl: ORIGIN, fetch, identity: { machineId: key.machine_id, privateKey: other.privateKey } });
  const is401 = (e: unknown) => e instanceof BrokerError && e.status === 401 && e.code === "unauthorized";
  await assert.rejects(forged.jit(0), is401);
  await assert.rejects(forged.heartbeat({ healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: [] }), is401);
  await assert.rejects(forged.revokeSelf("forged"), is401);
  assert.equal((await w.store.getMachine(key.machine_id))?.status, "approved", "a forged revoke changes nothing");
  assert.equal(w.gh.runners.size, 0, "no runner was minted");
  assert.deepEqual(w.gh.violations, []);
}));

test("e2e: ip_forward recorded '1' or '0', with the real sysctl and nft steps: enroll, the agent's preflight and isolate --test decide the drop alike", () => withTmp(async (root) => {
  for (const fwd of ["1", "0"]) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "etc/sysctl.d"), { recursive: true }); // there before enroll, like on Ubuntu
    const { w, fetch, before } = await setup(root);
    const knobs = { chains: nftChains([DOCKER_FORWARD_DROP]) }; // a running system Docker
    const opts: FakeMachineOptions = { ...ROOT_OPTS(fetch), steps: TEST_STEPS_WITH_NFT, ipForward: fwd, knobs };
    const e = await sdrr(["enroll"], root, opts);
    assert.equal(e.code, 0, `ip_forward ${fwd}: ${e.err}`);
    const drop = fwd !== "1";
    assert.equal(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FOREIGN_FORWARD_DROP), drop);
    // The agent, approved: its preflight decides the same, loads it and verifies it.
    const a = await agentFor(root, fetch, knobs);
    assert.equal((await w.req("POST", `/machines/${a.key.machine_id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
    await w.tick();
    await firstMinute(a.agent, w);
    assert.equal(a.agent.o.config.spec.dropForeignForward, drop);
    assert.equal((await a.agent.slotOnce(0, 0)).outcome.kind, "done");
    const iso = await sdrr(["isolate", "--test"], root, opts);
    assert.equal(iso.code, 0, `ip_forward ${fwd}: ${iso.err}`);
    if (fwd === "1") {
      // The owner uninstalls Docker: isolate --test fails until the agent's next preflight puts the drop back.
      knobs.chains = nftChains();
      assert.equal((await sdrr(["isolate", "--test"], root, opts)).code, 1);
      assert.equal((await a.agent.slotOnce(0, 0)).outcome.kind, "done");
      assert.equal(a.agent.o.config.spec.dropForeignForward, true);
      assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FOREIGN_FORWARD_DROP), "the boot-time rules file carries the drop too");
      const again = await sdrr(["isolate", "--test"], root, opts);
      assert.equal(again.code, 0, again.err);
    }
    await a.net.stop();
    const removed = await sdrr(["remove"], root, opts);
    assert.equal(removed.code, 0, removed.err);
    assert.deepEqual(snapshotTree(root), before, "remove undoes the sysctl and nft steps too");
    assert.deepEqual(w.gh.violations, []);
  }
}));

test("e2e: the agent's device-flow client against FakeGitHub's endpoints (pending, then the token)", async () => {
  const w = await World.create();
  w.gh.deviceFlow.token = "tok-bob";
  w.gh.deviceFlow.pendingPolls = 2;
  const shown: string[] = [];
  const waits: number[] = [];
  const token = await githubDeviceFlow("Iv1.testclient", (url, init) => w.gh.fetch(url, init), (c) => shown.push(c.user_code), async (ms) => { waits.push(ms); });
  assert.equal(token, "tok-bob");
  assert.deepEqual(shown, ["WDJB-MJHT"]);
  assert.deepEqual(waits, [5000, 5000, 5000]);
  assert.deepEqual(w.gh.violations, []);
});

test("e2e negative: the broker is on another rack config -> /jit outdated; the agent holds with the fix, stays healthy, runs nothing", () => withTmp(async (root) => {
  // The broker was deployed from a newer main: its rack.json differs from the one this machine installed.
  const { w, fetch, brokerCalls } = await setup(root, { brokerRack: { ...JSON.parse(rackSettings()), rack_config_version: 4, job_max_hours: 4 } });
  assert.equal((await sdrr(["enroll"], root, ROOT_OPTS(fetch))).code, 0);
  const { agent, exec, key, link, paths } = await agentFor(root, fetch);
  assert.equal((await w.req("POST", `/machines/${key.machine_id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  await w.tick();
  await firstMinute(agent, w);
  const runsBefore = exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run" && !/sdrr-job-st-|sdrr-mirror-/.test(c.args.join(" "))).length;
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind, "broker_error");
  assert.equal(r.outcome.kind === "broker_error" && r.outcome.code, "outdated");
  assert.equal(r.waitMs, OUTDATED_POLL_MS);
  assert.ok(brokerCalls.includes("POST /jit"));
  assert.equal(exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run" && !/sdrr-job-st-|sdrr-mirror-/.test(c.args.join(" "))).length, runsBefore, "no job container");
  assert.equal(w.gh.runners.size, 0, "nothing minted at GitHub");
  await flushStatus(agent, link);
  const st = await sdrr(["status"], root, { uid: () => 1000, readable: canRead });
  assert.match(st.out, /health: +healthy/);
  assert.match(st.out, /OUTDATED: +the broker gives this machine no jobs: run \.\/setup\.sh update/);
  assert.equal(parseAgentStatus(readFileSync(paths.statusFile, "utf8")).ok, true);
  // The admin view lists it as outdated.
  const list = await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(((await list.json()) as { machines: Array<{ rack_config: string }> }).machines[0]!.rack_config, "outdated");
  assert.deepEqual(w.gh.violations, []);
}));

test("e2e negative: the net side is down -> root can't reach the broker, so no job (fail closed), and it recovers when the net side is back", () => withTmp(async (root) => {
  const { agent, net, exec, brokerCalls } = await approvedMachine(root);
  await net.stop();
  const before = brokerCalls.length;
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind, "broker_error");
  assert.match(r.outcome.kind === "broker_error" ? r.outcome.error : "", /isn't connected: no broker calls, so no jobs/);
  assert.equal(r.outcome.kind === "broker_error" && r.outcome.code, null, "no broker answer: back off and retry");
  assert.equal(brokerCalls.length, before, "root never reached the broker itself");
  assert.ok(!exec.calls.some((c) => c.cmd === "docker" && c.args[2] === "run" && !/sdrr-job-st-|sdrr-mirror-/.test(c.args.join(" "))), "no job container");
}));

test("e2e negative (#40 B2): a runner refused after its mint holds the slot; the old flap loop (unhealthy, alert, forbidden, healthy, mint again) never starts", () => withTmp(async (root) => {
  const { w, agent, link, paths, exec } = await approvedMachine(root);
  // The machine was enrolled at 7.1 GiB (the broker labels it sd-rack), but its LIVE RAM now makes it small.
  agent.o.config.rackLabel = "sd-rack-small";
  const mints = async () => (await w.store.auditLog()).filter((e) => e.event === "jit.mint").length;
  const jobRuns = () => exec.calls.filter((c) => c.cmd === "docker" && c.args[2] === "run" && !/sdrr-job-st-|sdrr-mirror-/.test(c.args.join(" "))).length;
  const alertsBefore = w.alerts.sent.length;
  // Six rounds of the slot loop and the heartbeat loop, against the real broker.
  const outcomes: string[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await agent.slotOnce(0, 0);
    outcomes.push(r.outcome.kind);
    assert.equal(r.waitMs, REFUSED_POLL_MS, `round ${i}: a long, steady hold, not a 30 s backoff`);
    assert.deepEqual(await agent.heartbeatOnce(), { status: "approved", paused_by_watchdog: false }, `round ${i}: the broker keeps it approved`);
  }
  assert.deepEqual(outcomes, ["refused", "paused", "paused", "paused", "paused", "paused"]);
  assert.equal(await mints(), 1, "one JIT config minted at GitHub, not one per round");
  const events = (await w.store.auditLog()).map((e) => e.event);
  assert.ok(!events.includes("machine.unhealthy") && !events.includes("machine.healthy"), `no health flap: ${events.join(", ")}`);
  assert.equal(w.alerts.sent.length, alertsBefore, "no admin alert storm");
  assert.equal(jobRuns(), 0, "no runner container started");
  await flushStatus(agent, link);
  const st = parseAgentStatus(readFileSync(paths.statusFile, "utf8"));
  assert.ok(st.ok);
  if (st.ok) {
    assert.equal(st.value.health, "healthy");
    assert.equal(st.value.slots[0]!.state, "paused");
    assert.ok(st.value.problems.some((p) => /^REFUSED \(slot 0, no jobs until it changes\): .*sd-rack, but this machine's RAM now makes it sd-rack-small/.test(p)), JSON.stringify(st.value.problems));
  }
  // The broker's view shows why (the heartbeat detail it stored).
  const m = await w.store.getMachine(agent.o.machineId);
  assert.match(m?.health_detail ?? "", /REFUSED \(slot 0/);
  assert.deepEqual(w.gh.violations, []);
}));
