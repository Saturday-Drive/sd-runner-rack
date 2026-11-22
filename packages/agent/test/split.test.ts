/**
 * The agent's privilege split (PR #8, docs/ARCHITECTURE.md "Trust
 * boundaries") and its one rack configuration:
 *   - agent.json holds only this machine's values; rack.json is the only
 *     source of every rack setting (no local overrides);
 *   - the locked sdrr-agent account is checked field by field;
 *   - the agent socket: a real unix socket between NetLink (root) and the
 *     net side, with the peer proving the machine key, every message
 *     validated, malformed/oversized/unauthenticated peers dropped, and the
 *     JIT config never written or logged;
 *   - the spool entry the net side reads: by name only, no symlinks;
 *   - the machine key belongs to the net user;
 *   - the two units' hardening.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createConnection } from "node:net";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IPC_MAX_LINE, JitConfigError, generateMachineKey, runnerJitOf, rackConfigHash, type AgentStatus, type HeartbeatRequest, type JitResponse, type LogsRequest } from "@sdrr/shared";
import { accountProblems } from "../src/account.ts";
import { BrokerError } from "../src/broker.ts";
import { buildAgentConfig, loadAgentConfig, loadMachineKey, parseLocalConfig, LOCAL_FIELDS } from "../src/config.ts";
import { NetLink, runNetSide, serveRoot, type NetSideDeps } from "../src/ipc.ts";
import { AGENT_OOM_SCORE_ADJ, agentUnit, netUnit, nftUnit, userStep } from "../src/install/steps.ts";
import { rackEngineUnit } from "@sdrr/isolation";
import { removeAll, SDRR_TREES } from "../src/install/run.ts";
import { saveManifest, StepFailed } from "../src/install/manifest.ts";
import type { InstallCtx } from "../src/install/ctx.ts";
import { Agent, OUTDATED_POLL_MS, afterOutcome, type AgentDeps } from "../src/agent.ts";
import { readSpoolEntry } from "../src/spool.ts";
import { agentVersionAt } from "../src/version.ts";
import { BASE_IMAGE } from "./fakehost.ts";
import { TEST_VERSIONS, fakeAccounts, fakeExec, fakeJitConfig, fakeKeyFile, quietLog, seedAccounts, withTmp } from "./helpers.ts";
import { MIRRORS } from "../../isolation/test/fixtures.ts";

const RACK = {
  rack_config_version: 3, min_agent_version: "0.0.0",
  broker_url: "https://broker.example.org", runtime: "gvisor", images: { base: BASE_IMAGE },
  runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
  network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
  mirrors: MIRRORS, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 }, disk_floor_gib: 10, job_max_hours: 6,
};
const LOCAL = { slots: 1, lan: { hosts: [], names: [] } };

// ---------------------------------------------------------------- one rack configuration

test("agent.json: only this machine's own values; any rack setting in it is refused (no local overrides)", () => {
  assert.ok(parseLocalConfig(JSON.stringify(LOCAL)).ok);
  assert.ok(parseLocalConfig(JSON.stringify({ ...LOCAL, machine_id: "abcdefghij", machine_public_key: "A".repeat(43) })).ok, "the id and the public half of the key");
  assert.equal(parseLocalConfig(JSON.stringify({ ...LOCAL, machine_id: "abcdefghij", machine_public_key: "!".repeat(43) })).ok, false, "not a key");
  for (const field of ["runtime", "broker_url", "network", "mirrors", "images", "limits", "resolvers", "rack_config_version", "probe_node", "runner_version"]) {
    const r = parseLocalConfig(JSON.stringify({ ...LOCAL, [field]: (RACK as Record<string, unknown>)[field] ?? 1 }));
    assert.equal(r.ok, false, field);
    assert.match((r as { error: string }).error, /must come from config\/rack\.json[\s\S]*no local overrides/, field);
  }
  assert.deepEqual([...LOCAL_FIELDS].sort(), ["lan", "machine_id", "machine_public_key", "slots"]);
  assert.equal(parseLocalConfig(JSON.stringify({ ...LOCAL, machine_id: "abcdefghij" })).ok, false, "an id without its public key");
  assert.equal(parseLocalConfig("{nope").ok, false);
});

test("rack.json: missing, unpublished, setting a machine's field, a bad header or foreign resolvers: refused; the hash is the shared one", async () => {
  const ok = await buildAgentConfig(JSON.stringify(RACK), LOCAL);
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  assert.equal(ok.value.rack.version, 3);
  assert.equal(ok.value.rack.hash, await rackConfigHash(RACK), "the same function the broker uses");
  assert.equal(ok.value.config.slots, 1, "slots from the machine, not the rack");
  const cases: Array<[string, string | null, RegExp]> = [
    ["missing", null, /is missing/],
    ["unpublished", JSON.stringify({ rack_config_version: 0 }), /isn't published yet/],
    ["slots in rack", JSON.stringify({ ...RACK, slots: 2 }), /"slots" is decided per machine/],
    ["machine id in rack", JSON.stringify({ ...RACK, machine_id: "abcdefghij" }), /"machine_id" is decided per machine/],
    ["no version", JSON.stringify({ ...RACK, rack_config_version: undefined }), /rack_config_version/],
    ["bad min agent", JSON.stringify({ ...RACK, min_agent_version: "latest" }), /min_agent_version/],
    ["foreign resolver", JSON.stringify({ ...RACK, network: { ...RACK.network, resolvers: ["8.8.8.8"] } }), /resolvers may only be 9\.9\.9\.9, 1\.1\.1\.2/],
    ["unknown field", JSON.stringify({ ...RACK, debug: true }), /unknown field "debug"/],
    ["not json", "{", /invalid JSON/],
  ];
  for (const [name, text, why] of cases) {
    const r = await buildAgentConfig(text, LOCAL);
    assert.equal(r.ok, false, name);
    assert.match((r as { error: string }).error, why, name);
  }
});

test("loadAgentConfig: agent.json + the installed rack.json; a local override in agent.json stops it", () => withTmp(async (dir) => {
  writeFileSync(join(dir, "rack.json"), JSON.stringify(RACK));
  writeFileSync(join(dir, "agent.json"), JSON.stringify(LOCAL));
  const l = await loadAgentConfig({ localFile: join(dir, "agent.json"), rackFile: join(dir, "rack.json") });
  assert.equal(l.config.runtime, "gvisor");
  writeFileSync(join(dir, "agent.json"), JSON.stringify({ ...LOCAL, runtime: "runc" }));
  await assert.rejects(loadAgentConfig({ localFile: join(dir, "agent.json"), rackFile: join(dir, "rack.json") }), /agent\.json: may hold only/);
  writeFileSync(join(dir, "agent.json"), JSON.stringify(LOCAL));
  await assert.rejects(loadAgentConfig({ localFile: join(dir, "agent.json"), rackFile: join(dir, "nope.json") }), /missing/);
}));

test("agent version: x.y.z from package.json, the commit from COMMIT (null in a checkout)", () => withTmp((dir) => {
  mkdirSync(join(dir, "packages/agent"), { recursive: true });
  writeFileSync(join(dir, "packages/agent/package.json"), JSON.stringify({ version: "1.2.3" }));
  assert.deepEqual(agentVersionAt(dir), { agent: "1.2.3", commit: null });
  writeFileSync(join(dir, "COMMIT"), `${"f".repeat(40)}\n`);
  assert.deepEqual(agentVersionAt(dir), { agent: "1.2.3", commit: "f".repeat(40) });
  writeFileSync(join(dir, "COMMIT"), "not a commit\n");
  assert.equal(agentVersionAt(dir).commit, null);
  writeFileSync(join(dir, "packages/agent/package.json"), JSON.stringify({ version: "next" }));
  assert.throws(() => agentVersionAt(dir), /isn't x\.y\.z/);
}));

// ---------------------------------------------------------------- the locked account

const PASSWD = "root:x:0:0:root:/root:/bin/bash\nnico:x:1000:1000::/home/nico:/bin/bash\nsdrr-agent:x:998:998:sd-runner-rack:/nonexistent:/usr/sbin/nologin\n";
const GROUP = "root:x:0:\nnico:x:1000:\nsdrr-agent:x:998:\n";
const SHADOW = "root:*:1::::::\nsdrr-agent:!:20000::::::\n";

test("account: the locked system user passes; every way it could be loose is refused", () => {
  assert.deepEqual(accountProblems({ passwd: PASSWD, group: GROUP, shadow: SHADOW }), []);
  const cases: Array<[string, { passwd?: string; group?: string; shadow?: string | null }, RegExp]> = [
    ["missing", { passwd: PASSWD.replace(/^sdrr-agent.*\n/m, "") }, /there is no user sdrr-agent/],
    ["a login shell", { passwd: PASSWD.replace("/usr/sbin/nologin", "/bin/bash") }, /login shell \/bin\/bash/],
    ["a normal uid", { passwd: PASSWD.replace("sdrr-agent:x:998:998", "sdrr-agent:x:1001:998") }, /not a system account/],
    ["the job uid", { passwd: PASSWD.replace("sdrr-agent:x:998:998", "sdrr-agent:x:61000:998") }, /not a system account/],
    ["root", { passwd: PASSWD.replace("sdrr-agent:x:998:998", "sdrr-agent:x:0:0") }, /is root/],
    ["a home", { passwd: PASSWD.replace("/nonexistent", "/home/sdrr-agent") }, /home \/home\/sdrr-agent/],
    ["a password", { shadow: SHADOW.replace("sdrr-agent:!:", "sdrr-agent:$6$x$y:") }, /usable password/],
    ["shadow unreadable", { shadow: null }, /can't read \/etc\/shadow/],
    ["another group member", { group: GROUP.replace("sdrr-agent:x:998:", "sdrr-agent:x:998:nico") }, /other members \(nico\)/],
    ["another user's primary group", { passwd: `${PASSWD}eve:x:1002:998::/home/eve:/bin/bash\n` }, /user eve has the sdrr-agent group as its primary group/],
    ["no group", { group: GROUP.replace(/^sdrr-agent.*\n/m, "") }, /there is no group sdrr-agent/],
  ];
  for (const [name, over, why] of cases) {
    const p = accountProblems({ passwd: over.passwd ?? PASSWD, group: over.group ?? GROUP, shadow: over.shadow === undefined ? SHADOW : over.shadow });
    assert.ok(p.some((x) => why.test(x)), `${name}: ${JSON.stringify(p)}`);
  }
});

test("machine key: 0600 and owned by the net user; root's sdrr remove may read it too, nobody else", () => withTmp((dir) => {
  const p = join(dir, "machine.key");
  writeFileSync(p, JSON.stringify({ machine_id: "abcdefghij", public_key: "A".repeat(43), private_key: "B".repeat(64) }));
  assert.throws(() => loadMachineKey(p, [0], fakeKeyFile(p, 0o100600, 998)), /owned by uid 998, not by 0/);
  assert.throws(() => loadMachineKey(p, [998], fakeKeyFile(p, 0o100640, 998)), /readable by others/);
  assert.throws(() => loadMachineKey(p, [0, 998], fakeKeyFile(p, 0o100600, 1000)), /owned by uid 1000/);
}));

// ---------------------------------------------------------------- the agent socket

const JIT_MARKER = "split-sentinel-rsa-marker"; // inside the fake config's .credentials_rsaparams
const JIT_SECRET = fakeJitConfig(JIT_MARKER); // a well-formed fake JIT config
const JIT: JitResponse = { runner_name: "sdrr-abcdefghij-0-1", labels: ["self-hosted", "sd-rack"], encoded_jit_config: JIT_SECRET, expires_at: "2026-11-19T12:10:00Z" };
const HB: HeartbeatRequest = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] };

/** Root's NetLink and an in-process net side on a real socket in `dir`. */
async function linked(dir: string, o: { netKey?: { publicKey: string; privateKey: string }; machineId?: string; broker?: Partial<NetSideDeps["broker"]>; requestTimeoutMs?: number } = {}) {
  const key = await generateMachineKey();
  const sock = join(dir, "r", "s");
  const rootLog = quietLog(), netLog = quietLog();
  const link = new NetLink({ socketPath: sock, machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log: rootLog, helloTimeoutMs: 1000, requestTimeoutMs: o.requestTimeoutMs ?? 2000 });
  await link.listen();
  const statuses: AgentStatus[] = [];
  const uploaded: LogsRequest[] = [];
  const spool = join(dir, "spool");
  mkdirSync(spool, { recursive: true });
  const nk = o.netKey ?? key;
  let stopped = false;
  const deps: NetSideDeps = {
    socketPath: sock, key: { machine_id: o.machineId ?? "abcdefghij", private_key: nk.privateKey },
    broker: { jit: async () => JIT, heartbeat: async () => ({ status: "approved", paused_by_watchdog: false }), logs: async (r) => { uploaded.push(r); return {}; }, ...o.broker },
    readEntry: (n) => readSpoolEntry(spool, n), writeStatus: (s) => { statuses.push(s); }, log: netLog,
  };
  const net = runNetSide(deps, { stopped: () => stopped, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))), retryMs: 20 });
  const stop = async () => { stopped = true; await link.close(); await net; };
  return { link, sock, rootLog, netLog, statuses, uploaded, spool, stop };
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 5)); }
}

test("socket: root's NetLink and the net side speak jit, heartbeat, logs and status; the dir is 0750 and the socket 0660", () => withTmp(async (dir) => {
  const l = await linked(dir);
  try {
    assert.equal(statSync(join(dir, "r")).mode & 0o777, 0o750);
    assert.equal(statSync(l.sock).mode & 0o777, 0o660);
    await until(() => l.link.connected);
    // Root gets the three files as blobs, never the encoded config (#40: the net side decodes it).
    const got = await l.link.jit(0);
    assert.deepEqual(got, runnerJitOf(JIT));
    assert.ok(!JSON.stringify(got).includes(JIT_SECRET) && !("encoded_jit_config" in got));
    assert.deepEqual(await l.link.heartbeat(HB), { status: "approved", paused_by_watchdog: false });
    const entry = "1763550000000-sdrr-abcdefghij-0-1.tar.gz";
    writeFileSync(join(l.spool, entry), Buffer.from("gz bytes"));
    await l.link.logs(entry);
    assert.equal(l.uploaded[0]!.runner_name, "sdrr-abcdefghij-0-1");
    const st: AgentStatus = { schema: 1, updated_at: "2026-11-19T12:00:00Z", machine_id: "abcdefghij", health: "healthy", isolation: "ok", problems: [], paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base"], slots: [] };
    await l.link.status(st);
    assert.deepEqual(l.statuses, [st]);
    // The JIT config was in memory only: no log line on either side, no file anywhere under the test dir.
    for (const line of [...l.rootLog.lines, ...l.netLog.lines]) assert.ok(!line.includes(JIT_SECRET), line);
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : e.isFile() ? [join(d, e.name)] : []));
    for (const f of walk(dir)) assert.ok(!readFileSync(f).includes(JIT_SECRET), `${f} holds the JIT config`);
  } finally { await l.stop(); }
}));

test("socket: broker errors cross with their code and status (the agent's retry/refuse/outdated logic sees them); no answer = a plain error", () => withTmp(async (dir) => {
  let mode: "outdated" | "down" = "outdated";
  const l = await linked(dir, { broker: { jit: async () => { if (mode === "outdated") throw new BrokerError(409, "outdated", "this machine is outdated: run ./setup.sh update"); throw new Error("fetch failed: ECONNREFUSED"); } } });
  try {
    await until(() => l.link.connected);
    await assert.rejects(l.link.jit(0), (e: unknown) => e instanceof BrokerError && e.code === "outdated" && e.status === 409 && /setup\.sh update/.test(e.message));
    mode = "down";
    await assert.rejects(l.link.jit(0), (e: unknown) => !(e instanceof BrokerError) && /ECONNREFUSED/.test(String(e)));
  } finally { await l.stop(); }
}));

test("socket: a peer without this machine's key (another key, or another machine id) is refused; no request reaches it", () => withTmp(async (dir) => {
  const other = await generateMachineKey();
  for (const [name, o] of [["another key", { netKey: other }], ["another machine id", { machineId: "zzzzzzzzzz" }]] as const) {
    const l = await linked(join(dir, name === "another key" ? "k" : "m"), o);
    try {
      await until(() => l.link.lastRefusal !== null);
      assert.match(l.link.lastRefusal!, /isn't signed with this machine's key/, name);
      assert.equal(l.link.connected, false, name);
      await assert.rejects(l.link.jit(0), /isn't connected: no broker calls, so no jobs/, `${name}: fail closed`);
    } finally { await l.stop(); }
  }
}));

/** A raw client: reads root's challenge, then sends `lines` as they are. */
async function raw(sock: string, lines: string[]): Promise<{ closed: boolean }> {
  return await new Promise((resolve) => {
    const s = createConnection(sock);
    let got = "";
    s.on("data", (c) => {
      got += c.toString();
      if (got.includes("\n") && lines.length) { for (const l of lines.splice(0)) s.write(l); }
    });
    s.on("close", () => resolve({ closed: true }));
    setTimeout(() => { s.destroy(); resolve({ closed: false }); }, 1500);
  });
}

test("socket: malformed, oversized, unknown or premature messages close the connection (negative cases)", () => withTmp(async (dir) => {
  const key = await generateMachineKey();
  const sock = join(dir, "r", "s");
  const log = quietLog();
  const link = new NetLink({ socketPath: sock, machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log, helloTimeoutMs: 1000 });
  await link.listen();
  try {
    const cases: Array<[string, string[], RegExp]> = [
      ["not JSON", ["{nope\n"], /malformed hello/],
      ["a request instead of a hello", [`${JSON.stringify({ v: 1, type: "response", id: 1, ok: true, op: "status" })}\n`], /spoke before proving the machine key/],
      ["a hello with an extra field", [`${JSON.stringify({ v: 1, type: "hello", machine_id: "abcdefghij", signature: "s".repeat(86), shell: "sh" })}\n`], /malformed hello/],
      ["oversized", ["x".repeat(IPC_MAX_LINE + 10)], /over 65536 bytes/],
      ["silence", [], /no valid hello in time/],
    ];
    for (const [name, lines, why] of cases) {
      link.lastRefusal = null;
      const r = await raw(sock, lines);
      assert.equal(r.closed, true, `${name}: closed by root`);
      await until(() => link.lastRefusal !== null);
      assert.match(link.lastRefusal!, why, name);
      assert.equal(link.connected, false, name);
    }
  } finally { await link.close(); }
}));

test("socket: an authenticated net side that answers out of protocol is dropped, and the request in flight fails", () => withTmp(async (dir) => {
  const key = await generateMachineKey();
  const sock = join(dir, "r", "s");
  const link = new NetLink({ socketPath: sock, machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log: quietLog(), helloTimeoutMs: 1000, requestTimeoutMs: 2000 });
  await link.listen();
  // A net side whose broker "answers" with a JIT config the contract refuses: it can't even send it (validated on the way in).
  let answer: unknown = { ...JIT, runner_name: "evil" };
  const deps: NetSideDeps = {
    socketPath: sock, key: { machine_id: "abcdefghij", private_key: key.privateKey },
    broker: { jit: async () => answer as JitResponse, heartbeat: async () => ({ status: "approved", paused_by_watchdog: false }), logs: async () => ({}) },
    readEntry: () => { throw new Error("x"); }, writeStatus: () => undefined, log: quietLog(),
  };
  const served = serveRoot(deps);
  try {
    await until(() => link.connected);
    await assert.rejects(link.jit(0), /disconnected: malformed message/);
    assert.equal(link.connected, false);
    answer = JIT;
  } finally { await link.close(); await served; }
}));

test("socket: a stale socket file is replaced, anything else at that path is refused (never followed)", () => withTmp(async (dir) => {
  const key = await generateMachineKey();
  mkdirSync(join(dir, "r"));
  writeFileSync(join(dir, "r", "s"), "not a socket");
  const link = new NetLink({ socketPath: join(dir, "r", "s"), machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log: quietLog() });
  await assert.rejects(link.listen(), /exists and isn't a socket/);
  mkdirSync(join(dir, "elsewhere"));
  symlinkSync(join(dir, "elsewhere"), join(dir, "linkdir"));
  const viaLink = new NetLink({ socketPath: join(dir, "linkdir", "s"), machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log: quietLog() });
  await assert.rejects(viaLink.listen(), /isn't a plain directory/);
  // A path the kernel would cut short (sun_path is 108 bytes) is refused, never bound somewhere else.
  const long = new NetLink({ socketPath: join(dir, "x".repeat(120), "s"), machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log: quietLog() });
  await assert.rejects(long.listen(), /over 107 bytes/);
  assert.ok(!existsSync(join(dir, "x".repeat(120))), "nothing created");
}));

// ---------------------------------------------------------------- spool entries, read by the net side

test("spool entry: by name only, regular file, not a symlink, within the size cap (negative cases)", () => withTmp((dir) => {
  const name = "1763550000000-sdrr-abcdefghij-0-1.tar.gz";
  writeFileSync(join(dir, name), "data");
  assert.equal(readSpoolEntry(dir, name).runner_name, "sdrr-abcdefghij-0-1");
  for (const bad of ["../x", "/etc/shadow", "1763550000000-sdrr-abcdefghij-0-1.tar.gz/..", "x.tar.gz"]) assert.throws(() => readSpoolEntry(dir, bad), /not a spool entry name/, bad);
  const link = "1763550000001-sdrr-abcdefghij-0-2.tar.gz";
  writeFileSync(join(dir, "secret"), "root only");
  symlinkSync(join(dir, "secret"), join(dir, link));
  assert.throws(() => readSpoolEntry(dir, link), /can't open spool entry .*ELOOP/);
  const big = "1763550000002-sdrr-abcdefghij-0-3.tar.gz";
  writeFileSync(join(dir, big), Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.throws(() => readSpoolEntry(dir, big), /over 8388608 bytes/);
  chmodSync(join(dir, name), 0o000);
  if (process.getuid?.() !== 0) assert.throws(() => readSpoolEntry(dir, name), /EACCES/);
}));

// ---------------------------------------------------------------- units

test("units: the net side runs as the locked user with no capabilities and a read-only system; root's unit stays tight", () => {
  const net = netUnit("/opt/sdrr/node/v22.23.5/bin/node /opt/sdrr/agent/x/packages/agent/src/net-main.ts");
  for (const line of ["User=sdrr-agent", "Group=sdrr-agent", "NoNewPrivileges=yes", "ProtectSystem=strict", "ProtectHome=yes", "PrivateTmp=yes",
    "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6", "CapabilityBoundingSet=", "AmbientCapabilities=", "SystemCallFilter=@system-service",
    "PrivateDevices=yes", "RuntimeDirectory=sdrr-status", "SystemCallErrorNumber=EPERM"]) {
    assert.match(net, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), line);
  }
  assert.doesNotMatch(net, /^MemoryDenyWriteExecute=/m, "V8's JIT needs W^X memory: the process wouldn't start");
  assert.doesNotMatch(net, /^(ReadWritePaths|AmbientCapabilities=CAP)/m);
  const root = agentUnit("/opt/sdrr/node/v22.23.5/bin/node /opt/sdrr/agent/x/packages/agent/src/main.ts");
  for (const line of ["NoNewPrivileges=yes", "ProtectHome=yes", "PrivateTmp=yes", "UMask=0077", "RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6", "Wants=network-online.target sdrr-agent-net.service"]) {
    assert.match(root, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"), line);
  }
  assert.doesNotMatch(root, /^User=/m, "root's unit is root's");
  // Under host memory pressure a job dies first, never the enforcer (low-memory machines especially).
  assert.equal(AGENT_OOM_SCORE_ADJ, -500);
  for (const [name, unit] of [["root", root], ["net", net]] as const) {
    assert.match(unit, /^OOMScoreAdjust=-500$/m, `${name} unit`);
  }
  assert.match(rackEngineUnit(), /^OOMScoreAdjust=-500$/m, "the rack engine, the same");
  // sdrr update re-applies the rules with reload (one nft transaction), never restart (ExecStop deletes the tables).
  assert.match(nftUnit("/etc/sd-runner-rack/sdrr.nft"), /^ExecReload=\/usr\/sbin\/nft -f \/etc\/sd-runner-rack\/sdrr\.nft$/m);
});


// ---------------------------------------------------------------- the user step

const userCtx = (root: string, o: { failUserdel?: boolean } = {}) => {
  const chowns: string[] = [];
  const exec = fakeExec((c) => fakeAccounts(root, c, { chowns, ...o }) ?? { code: 127, stderr: `unexpected ${c.cmd}` });
  return { ctx: { exec, root, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z") } as InstallCtx, exec };
};
const STEP_INPUT = {} as never;
const M0 = { schema: 1 as const, tool: "sdrr" as const, created_at: "x", entries: [] };

test("user step: creates the locked system user (useradd --system, nologin, no home, locked) and remove deletes it again, byte for byte", () => withTmp(async (root) => {
  seedAccounts(root);
  const before = ["passwd", "group", "shadow"].map((f) => readFileSync(join(root, "etc", f), "utf8"));
  const { ctx, exec } = userCtx(root);
  const undo = await userStep.apply(ctx, STEP_INPUT, M0);
  const add = exec.calls.find((c) => c.cmd === "useradd")!;
  for (const f of ["--system", "--user-group", "--no-create-home", "/nonexistent", "/usr/sbin/nologin", "sdrr-agent"]) assert.ok(add.args.includes(f), f);
  assert.ok(exec.calls.some((c) => c.cmd === "usermod" && c.args.join(" ") === "--lock sdrr-agent"));
  assert.match(readFileSync(join(root, "etc/passwd"), "utf8"), /^sdrr-agent:x:998:998:.*:\/nonexistent:\/usr\/sbin\/nologin$/m);
  assert.deepEqual(undo, [{ op: "userdel", name: "sdrr-agent" }]);
  saveManifest(join(root, "etc/sd-runner-rack/install-manifest.json"), { ...M0, entries: [{ step: "user", title: "u", at: "x", undo }] });
  assert.deepEqual((await removeAll(ctx, "/etc/sd-runner-rack/install-manifest.json")).errors, []);
  assert.deepEqual(["passwd", "group", "shadow"].map((f) => readFileSync(join(root, "etc", f), "utf8")), before);
}));

test("user step: an existing sdrr-agent is used only if it is the locked system user, and then never deleted by remove", () => withTmp(async (root) => {
  seedAccounts(root);
  const add = (line: string, g = "sdrr-agent:x:997:\n", sh = "sdrr-agent:!:1::::::\n") => {
    writeFileSync(join(root, "etc/passwd"), readFileSync(join(root, "etc/passwd"), "utf8") + line);
    writeFileSync(join(root, "etc/group"), readFileSync(join(root, "etc/group"), "utf8") + g);
    writeFileSync(join(root, "etc/shadow"), readFileSync(join(root, "etc/shadow"), "utf8") + sh);
  };
  add("sdrr-agent:x:997:997::/nonexistent:/usr/sbin/nologin\n");
  const ok = userCtx(root);
  assert.deepEqual(await userStep.apply(ok.ctx, STEP_INPUT, M0), [], "not ours to delete");
  assert.ok(!ok.exec.calls.some((c) => c.cmd === "useradd"));
  // A loose one: refused, nothing changed, nothing to undo.
  seedAccounts(root);
  add("sdrr-agent:x:1005:1005::/home/sdrr-agent:/bin/bash\n", "sdrr-agent:x:1005:\n", "sdrr-agent:$6$a$b:1::::::\n");
  const loose = userCtx(root);
  await assert.rejects(userStep.apply(loose.ctx, STEP_INPUT, M0), (e: unknown) => e instanceof StepFailed && e.undo.length === 0 && /isn't safe[\s\S]*login shell \/bin\/bash/.test(e.message));
}));

test("undo userdel: only the agent's own account; a userdel that fails is reported (negative cases)", () => withTmp(async (root) => {
  seedAccounts(root);
  const path = "/etc/sd-runner-rack/install-manifest.json";
  const { ctx } = userCtx(root);
  saveManifest(join(root, path), { ...M0, entries: [{ step: "user", title: "u", at: "x", undo: [{ op: "userdel", name: "nico" }] }] });
  const r = await removeAll(ctx, path);
  assert.match(r.errors.join(), /refusing to delete the user nico/);
  assert.match(readFileSync(join(root, "etc/passwd"), "utf8"), /^nico:/m, "untouched");
  // The real one, while sdrr-agent-net still runs: userdel fails, the manifest stays.
  await userStep.apply(ctx, STEP_INPUT, M0);
  const busy = userCtx(root, { failUserdel: true });
  saveManifest(join(root, path), { ...M0, entries: [{ step: "user", title: "u", at: "x", undo: [{ op: "userdel", name: "sdrr-agent" }] }] });
  const r2 = await removeAll(busy.ctx, path);
  assert.match(r2.errors.join(), /userdel sdrr-agent failed.*is sdrr-agent-net still running/);
  assert.ok(existsSync(join(root, path)), "kept for a re-run");
}));

test("undo rm-tree: the new sdrr trees are allowed, anything near them isn't", () => {
  for (const ok of ["/etc/sdrr-agent", "/var/lib/sdrr-spool", "/run/sdrr-agent", "/opt/sdrr/agent/x"]) assert.ok(SDRR_TREES.test(ok), ok);
  for (const bad of ["/etc/sdrr-agentx", "/var/lib/sdrr-spoolx", "/run/sdrr-agents", "/etc", "/var/lib"]) assert.ok(!SDRR_TREES.test(bad), bad);
});

// ---------------------------------------------------------------- outdated, as the agent sees it

test("agent: heartbeats carry the versions; /jit answered outdated holds the slot with the fix, without making the machine unhealthy", async () => {
  const beats: HeartbeatRequest[] = [];
  const statuses: AgentStatus[] = [];
  const d = {
    images: { readyFlavors: () => ["base"] }, isPaused: () => false, now: () => Date.parse("2026-11-19T10:00:00Z"), log: quietLog(),
    writeStatus: (s: AgentStatus) => { statuses.push(s); },
    heartbeat: async (r: HeartbeatRequest) => { beats.push(r); return { status: "approved", paused_by_watchdog: false }; },
    mirrors: { checkQuotas: async () => [] },
  } as unknown as AgentDeps;
  const agent = new Agent(d, { machineId: "abcdefghij", slots: 1, runnerVersion: "2.338.2", versions: TEST_VERSIONS, config: { runtime: "gvisor" } as never });
  agent.isolation = "ok";
  await agent.heartbeatOnce();
  assert.equal(beats[0]!.agent_version, TEST_VERSIONS.agent);
  assert.equal(beats[0]!.agent_commit, TEST_VERSIONS.commit);
  assert.equal(beats[0]!.rack_config_hash, TEST_VERSIONS.rack_config_hash);
  // What a slot does with an outdated answer (afterOutcome + the notice).
  const after = afterOutcome({ kind: "broker_error", code: "outdated", status: 409, error: "broker 409 outdated: this machine is outdated: rack config 1234 isn't the rack's current" }, 60_000);
  assert.deepEqual(after, { waitMs: OUTDATED_POLL_MS, backoff: 0, state: "paused" });
  agent.outdated = "OUTDATED: x. Fix: run ./setup.sh update on that machine";
  const st = agent.status();
  assert.equal(st.health, "healthy", "outdated isn't a health problem");
  assert.ok(st.problems.some((p) => /OUTDATED[\s\S]*\.\/setup\.sh update/.test(p)));
  assert.deepEqual(st.versions, TEST_VERSIONS);
  assert.equal(agent.heartbeatDetail().includes("OUTDATED"), true, "the broker's admins see it too");
});

// ---------------------------------------------------------------- #40 B5: a late answer never drops the link

test("B5: a late answer to a timed-out request is discarded; the link stays up and the next request works", () => withTmp(async (dir) => {
  let slow = true;
  const l = await linked(dir, { requestTimeoutMs: 100, broker: { jit: async () => { if (slow) { slow = false; await new Promise((r) => setTimeout(r, 300)); } return JIT; } } });
  try {
    await until(() => l.link.connected);
    await assert.rejects(l.link.jit(0), /didn't answer jit in time/);
    await until(() => l.rootLog.lines.some((x) => /a late answer to jit request \d+ \(it had timed out\): discarded/.test(x)));
    assert.equal(l.link.connected, true, "the link survived the late answer");
    assert.deepEqual(await l.link.heartbeat(HB), { status: "approved", paused_by_watchdog: false });
    assert.deepEqual(await l.link.jit(0), runnerJitOf(JIT), "and later jit requests are answered");
    for (const line of l.rootLog.lines) assert.ok(!line.includes(JIT_SECRET), line);
  } finally { await l.stop(); }
}));

/**
 * An authenticated peer that answers root's requests as `answer` says
 * (after `delayMs`), to break the protocol on purpose.
 */
async function authedPeer(sock: string, key: { privateKey: string }, answer: (req: { id: number; op: string }) => Array<Record<string, unknown>>, delayMs: number) {
  const { fromBase64Url, toBase64Url, utf8, ipcChallengeText } = await import("@sdrr/shared");
  const sk = await crypto.subtle.importKey("pkcs8", fromBase64Url(key.privateKey), { name: "Ed25519" }, false, ["sign"]);
  const s = createConnection(sock);
  let buf = "";
  s.on("data", (c) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const m = JSON.parse(buf.slice(0, i)) as { type: string; nonce?: string; id?: number; op?: string };
      buf = buf.slice(i + 1);
      if (m.type === "challenge") {
        void crypto.subtle.sign({ name: "Ed25519" }, sk, utf8(ipcChallengeText(m.nonce!))).then((sig) => {
          s.write(`${JSON.stringify({ v: 1, type: "hello", machine_id: "abcdefghij", signature: toBase64Url(new Uint8Array(sig)) })}\n`);
        });
      } else if (m.type === "request") {
        setTimeout(() => { if (!s.destroyed) for (const a of answer({ id: m.id!, op: m.op! })) s.write(`${JSON.stringify({ v: 1, type: "response", ...a })}\n`); }, delayMs);
      }
    }
  });
  s.on("error", () => undefined);
  return s;
}

test("B5: still dropped (negative cases): an answer to an id never asked, a late answer with another op, a late answer sent twice", () => withTmp(async (dir) => {
  const key = await generateMachineKey();
  const HB_OK = { op: "heartbeat", ok: true, heartbeat: { status: "approved", paused_by_watchdog: false } };
  const cases: Array<[string, (r: { id: number; op: string }) => Array<Record<string, unknown>>, number, RegExp]> = [
    ["never asked", (r) => [{ id: r.id + 1000, ...HB_OK }], 0, /an answer to no request/],
    ["late, another op", (r) => [{ id: r.id, ...HB_OK }], 250, /answered heartbeat to a timed-out jit request/],
    ["late, twice", (r) => [{ id: r.id, op: "jit", ok: true, jit: runnerJitOf(JIT) }, { id: r.id, op: "jit", ok: true, jit: runnerJitOf(JIT) }], 250, /an answer to no request/],
  ];
  for (const [name, answer, delay, why] of cases) {
    const sock = join(dir, name.replace(/[^a-z]/g, ""), "s");
    const log = quietLog();
    const link = new NetLink({ socketPath: sock, machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log, helloTimeoutMs: 1000, requestTimeoutMs: 100 });
    await link.listen();
    const peer = await authedPeer(sock, key, answer, delay);
    try {
      await until(() => link.connected);
      await assert.rejects(link.jit(0), name);
      await until(() => log.lines.some((l) => why.test(l)) || !link.connected);
      await until(() => !link.connected);
      assert.ok(log.lines.some((l) => why.test(l)), `${name}: ${log.lines.join(" | ")}`);
    } finally { peer.destroy(); await link.close(); }
  }
}));

// ---------------------------------------------------------------- #40: who decodes the JIT config

test("#40 net side: a malformed JIT config is refused there (bad_jit_config): nothing of it reaches root, no content logged (negative cases)", () => withTmp(async (dir) => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const good = JSON.parse(Buffer.from(JIT_SECRET, "base64").toString()) as Record<string, string>;
  const cases: Array<[string, string]> = [
    ["not JSON", b64("leak-marker-net")],
    ["a fourth file", b64(JSON.stringify({ ...good, ".env": b64("{}") }))],
    ["a file missing", b64(JSON.stringify({ ".runner": good[".runner"], ".credentials": good[".credentials"] }))],
    ["a file that isn't JSON", b64(JSON.stringify({ ...good, ".credentials": b64("leak-marker-net") }))],
  ];
  for (const [name, bad] of cases) {
    const sub = join(dir, name.replace(/[^a-z]/g, ""));
    const l = await linked(sub, { broker: { jit: async () => ({ ...JIT, encoded_jit_config: bad }) } });
    try {
      await until(() => l.link.connected);
      await assert.rejects(l.link.jit(0), (e: unknown) => e instanceof JitConfigError && !String((e as Error).message).includes("leak-marker") && !String((e as Error).message).includes(bad.slice(0, 20)), name);
      for (const line of [...l.rootLog.lines, ...l.netLog.lines]) assert.ok(!line.includes("leak-marker") && !line.includes(bad.slice(4, 30)), `${name}: ${line}`);
      assert.ok(l.link.connected, `${name}: an error answer keeps the link`);
    } finally { await l.stop(); }
  }
}));

test("#40 root side: a jit answer whose runner config isn't exactly three named blobs of 1..8 KiB is refused by the protocol (negative cases)", () => withTmp(async (dir) => {
  const key = await generateMachineKey();
  const good = runnerJitOf(JIT);
  const cfg = good.runner_config as Record<string, unknown>;
  const cases: Array<[string, Record<string, unknown>]> = [
    ["the right shape (control)", { jit: good }],
    ["an extra name", { jit: { ...good, runner_config: { ...cfg, ".env": "e30=" } } }],
    ["a missing name", { jit: { ...good, runner_config: { ".runner": cfg[".runner"], ".credentials": cfg[".credentials"] } } }],
    ["an oversize blob", { jit: { ...good, runner_config: { ...cfg, ".runner": Buffer.alloc(8193, 0x41).toString("base64") } } }],
    ["not bytes", { jit: { ...good, runner_config: { ...cfg, ".credentials": { nested: true } } } }],
    ["not canonical base64", { jit: { ...good, runner_config: { ...cfg, ".credentials": "abc" } } }],
    ["the encoded config instead", { jit: JIT }],
  ];
  for (const [name, answer] of cases) {
    const sock = join(dir, name.replace(/[^a-z]/g, ""), "s");
    const log = quietLog();
    const link = new NetLink({ socketPath: sock, machineId: "abcdefghij", publicKey: key.publicKey, gid: null, log, helloTimeoutMs: 1000, requestTimeoutMs: 1000 });
    await link.listen();
    const peer = await authedPeer(sock, key, (r) => [{ id: r.id, op: "jit", ok: true, ...answer }], 0);
    try {
      await until(() => link.connected);
      if (name.includes("control")) { assert.deepEqual(await link.jit(0), good); continue; }
      await assert.rejects(link.jit(0), name);
      await until(() => !link.connected);
    } finally { peer.destroy(); await link.close(); }
  }
}));
