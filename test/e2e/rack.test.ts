/**
 * End to end: the `sdrr` CLI and the agent against the REAL broker.
 *
 * Real: the broker (in-process, real schema on SQLite, real GitHubClient,
 * broker/test/helpers/world.ts), the CLI router, the agent's enroll/remove,
 * BrokerClient (signed requests), Agent (heartbeat, slots, preflight,
 * runOneJob), the spool and its upload, the status file contract.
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
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { generateMachineKey, JIT_CONFIG_ENV, parseAgentStatus } from "@sdrr/shared";
import {
  BACKOFF_MIN_MS, BrokerClient, BrokerError, buildAgent, githubDeviceFlow, listSpool, loadAgentConfig, loadMachineKey, uploadSpool,
  type Agent, type FetchLike,
} from "@sdrr/agent";
import { main } from "@sdrr/cli";
import { ORIGIN, World } from "../../broker/test/helpers/world.ts";
import { HOST_FACTS, PERSON, TEST_STEPS_WITH_NFT, fakeMachine, machineExec, type FakeMachineOptions } from "../../packages/cli/test/machine.ts";
import { DOCKER_FORWARD_DROP, nftChains } from "../../packages/agent/test/fakehost.ts";
import { FOREIGN_FORWARD_DROP } from "@sdrr/isolation";
import { s5Like } from "../../packages/cli/test/helpers.ts";
import { canRead } from "../../packages/cli/src/machine.ts";
import type { HostKnobs } from "../../packages/agent/test/fakehost.ts";
import { quietLog, withTmp } from "../../packages/agent/test/helpers.ts";

const FAKE_JIT = "ZmFrZS1qaXQtY29uZmln"; // what FakeGitHub's generate-jitconfig returns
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
async function setup(root: string) {
  const w = await World.create();
  w.nowMs = Date.now(); // signatures use the real clock
  for (const d of ["etc/systemd/system", "var/lib", "opt", "run"]) mkdirSync(join(root, d), { recursive: true });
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

/** The agent as the service builds it (buildAgent), on the fake host; only host facts, disk and the clock-free bits are pinned. */
function agentFor(root: string, fetch: FetchLike, knobs: HostKnobs = {}) {
  const paths = fakeMachine(root).paths;
  const config = loadAgentConfig(paths.configDir + "/agent.json");
  const key = loadMachineKey(paths.configDir + "/machine.key", { mode: 0o100600, uid: 0 });
  // The caller's knobs object itself (not a copy), so a test can change the host while the agent runs.
  knobs.diag ??= { "Runner_20261119-120000-utc.log": `runner ok\nAuthorization: token ${LEAKED}\n` };
  const { exec, host } = machineExec(knobs);
  const log = quietLog();
  const agent: Agent = buildAgent(config, key, paths, { exec, fetch, log, memTotalGib: 7.1, cpuCount: 4 });
  agent.d.host = async () => HOST_FACTS;
  agent.d.controls = async (_ip, ports) => (ports ? [...ports].slice(0, 1) : [22]);
  agent.d.freeBytes = () => 100 * 2 ** 30;
  agent.d.fsType = () => 0xef53; // ext4: scratch on the SSD
  agent.d.diskPollMs = 5;
  return { agent, exec, host, key, paths, log };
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
  const id = /machine ([a-z2-7]{10})/.exec(enrolled.out)![1]!;
  assert.match(enrolled.out, new RegExp(`Enrolled: machine ${id} \\(owner alice\\)[\\s\\S]*pending approval`));
  assert.match(enrolled.out, /enter the code WDJB-MJHT/);
  assert.equal((await w.store.getMachine(id))?.status, "pending");
  assert.deepEqual(brokerCalls, ["POST /enroll/start", "POST /enroll/finish"]);

  // 2. /jit is refused while pending (403), and the agent never asks while held.
  const { agent, exec, host, key, paths, log } = agentFor(root, fetch);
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
  const runs = slotCalls.filter((c) => c.cmd === "docker" && c.args[2] === "run");
  assert.equal(runs.length, 2, "the self-test container, then the job container");
  assert.match(runs[0]!.args.join(" "), /--name sdrr-job-st-/);
  // The JIT config reached docker ONLY through the environment, never any argv.
  const job = runs[1]!;
  assert.equal(job.opts?.env?.[JIT_CONFIG_ENV], FAKE_JIT);
  assert.ok(job.args.includes(JIT_CONFIG_ENV), "passed by name: -e SDRR_JIT_CONFIG");
  for (const c of exec.calls) assert.ok(!c.args.some((a) => a.includes(FAKE_JIT)), `JIT config in argv: ${c.cmd} ${c.args.slice(0, 4).join(" ")}`);
  // The container is removed (verified), and nothing of the job is left but the spooled _diag.
  const jobName = job.args[job.args.indexOf("--name") + 1]!;
  assert.ok(exec.calls.some((c) => c.cmd === "docker" && c.args.slice(2).join(" ") === `rm -f ${jobName}`));
  assert.ok(!host.alive.has(jobName));
  assert.deepEqual(readdirSync(paths.scratchRoot), [], "scratch wiped");
  assert.equal(listSpool(paths.spoolDir).length, 1);
  // _diag is uploaded in the background step and stored redacted.
  assert.equal(await uploadSpool(paths.spoolDir, { logs: (req) => agent.d.logs(req) }, log), 1);
  assert.equal(listSpool(paths.spoolDir).length, 0, "uploaded entries leave the spool");
  const stored = await w.req("GET", `/logs/${runner}`, { headers: { authorization: "Bearer tok-admin" } });
  assert.equal(stored.status, 200);
  const text = gunzipSync(Buffer.from(await stored.arrayBuffer())).toString("latin1");
  assert.match(text, /runner ok/);
  assert.ok(!text.includes(LEAKED), "the token never reaches the broker's storage");

  // 6. Heartbeat: approved, healthy.
  const hb = await agent.heartbeatOnce();
  assert.deepEqual(hb, { status: "approved", paused_by_watchdog: false });
  assert.ok((await w.store.getMachine(id))?.last_seen);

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
  assert.match((await sdrr(["status"], root, { uid: () => 1000, readable: canRead })).out, /paused: +yes/);
  assert.equal((await sdrr(["resume"], root, ROOT_OPTS(fetch))).code, 0);
  const again = await agent.slotOnce(0, 0);
  assert.equal(again.outcome.kind, "done");
  assert.equal(brokerCalls.filter((c) => c === "POST /jit").length, jitPaused + 1);

  // 9. `sudo sdrr remove`: revoked at the broker (runners deleted at GitHub), key dead, every manifest entry undone.
  assert.ok(w.gh.runners.size >= 1);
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
  const a = agentFor(root, s.fetch);
  assert.equal((await s.w.req("POST", `/machines/${a.key.machine_id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  await s.w.tick();
  await firstMinute(a.agent, s.w);
  return { ...s, ...a };
}

test("e2e negative: runner-group drift -> /jit 503 rack_paused; the agent backs off without going unhealthy, then holds", () => withTmp(async (root) => {
  const { w, agent, paths, brokerCalls, key, fetch } = await approvedMachine(root);
  w.gh.group.allows_public_repositories = true; // someone changed the group by hand
  const verdict = await w.tick();
  assert.equal(verdict.watchdog.ok, false);
  const client = new BrokerClient({ baseUrl: ORIGIN, fetch, identity: { machineId: key.machine_id, privateKey: key.private_key } });
  await assert.rejects(client.jit(0), (e: unknown) => e instanceof BrokerError && e.status === 503 && e.code === "rack_paused");
  const r = await agent.slotOnce(0, 0);
  assert.equal(r.outcome.kind, "broker_error");
  assert.match(r.outcome.kind === "broker_error" ? r.outcome.error : "", /503 rack_paused/);
  assert.ok(r.waitMs >= BACKOFF_MIN_MS / 2 && r.waitMs <= BACKOFF_MIN_MS, `back off with jitter, got ${r.waitMs}`);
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
  assert.match(e.err, /broker 403 forbidden: not an active member of Saturday-Drive[\s\S]*sudo npx sdrr remove/);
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
    const a = agentFor(root, fetch, knobs);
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
