import { test } from "node:test";
import assert from "node:assert/strict";
import { slotsFor } from "@sdrr/shared";
import * as agent from "../src/index.ts";
import { buildAgent, mutex, slotCount } from "../src/main.ts";
import { parseAgentConfig } from "../src/config.ts";
import { pathsUnder } from "../src/state.ts";
import { BASE_IMAGE, DOCKER_FORWARD_DROP, fakeHost, nftChains } from "./fakehost.ts";
import { TEST_VERSIONS, fakeExec, quietLog, withTmp } from "./helpers.ts";
import type { AgentConfig, LoadedConfig } from "../src/config.ts";
import type { NetSide } from "../src/main.ts";

/** A loaded config (rack + local) around an agent config, as loadAgentConfig returns it. */
const loadedOf = (config: AgentConfig, machine_id = "abcdefghij"): LoadedConfig => ({
  config, local: { machine_id, machine_public_key: "A".repeat(43), slots: config.slots, lan: config.lan },
  rack: { version: 3, minAgentVersion: "0.0.0", hash: TEST_VERSIONS.rack_config_hash, text: "{}" },
});

/** The net side as root sees it: every call recorded; heartbeat answers `hb`. */
function fakeNet(hb: () => Promise<{ status: "pending" | "approved"; paused_by_watchdog: boolean }> = async () => ({ status: "approved", paused_by_watchdog: false })) {
  const calls: string[] = [];
  const net: NetSide = {
    jit: async (slot) => { calls.push(`jit ${slot}`); throw new Error("no jit in this test"); },
    heartbeat: async (r) => { calls.push(`heartbeat ${r.agent_version} ${r.rack_config_hash?.slice(0, 4)}`); return hb(); },
    logs: async (e) => { calls.push(`logs ${e}`); },
    status: async () => { calls.push("status"); },
  };
  return { net, calls };
}
import { MIRRORS } from "../../isolation/test/fixtures.ts";

test("@sdrr/agent exports the library functions the CLI wires up", () => {
  for (const name of ["enroll", "status", "pauseMachine", "resumeMachine", "isolateTest", "cachePurge", "removeMachine", "runOneJob", "buildAgent"]) {
    assert.equal(typeof (agent as Record<string, unknown>)[name], "function", name);
  }
});

test("mutex: one preflight at a time, in order, and a failure doesn't jam it", async () => {
  const lock = mutex();
  const order: string[] = [];
  let inside = 0, max = 0;
  const job = (n: string, ms: number, fail = false) => lock(async () => {
    inside++; max = Math.max(max, inside); order.push(`start ${n}`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`end ${n}`); inside--;
    if (fail) throw new Error(n);
  });
  await Promise.allSettled([job("a", 20, true), job("b", 5), job("c", 1)]);
  assert.equal(max, 1);
  assert.deepEqual(order, ["start a", "end a", "start b", "end b", "start c", "end c"]);
});

test("buildAgent wires a real agent from the loaded config, through the net side: held until the broker approves, no job asked", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 2, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const { net, calls } = fakeNet(async () => ({ status: "pending", paused_by_watchdog: false }));
  const a = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 15.5, cpuCount: 8 });
  assert.equal(a.o.config.limits.memory, "7g");
  assert.equal(a.o.config.limits.cpus, "4");
  assert.equal(await a.heartbeatOnce(), null, "nothing checked yet: no heartbeat");
  assert.equal(calls.length, 0);
  a.isolation = "ok"; // as after the first preflight
  await a.heartbeatOnce();
  assert.match(a.brokerHold!, /pending/);
  assert.deepEqual((await a.slotOnce(0, 0)).outcome, { kind: "paused" });
  // Only the heartbeat (with the versions), and the status file: never /jit while pending.
  assert.deepEqual(calls.filter((c) => c !== "status"), [`heartbeat 0.0.0 aaaa`]);
  assert.ok(calls.includes("status"), "the status file goes through the net side");
  assert.throws(() => buildAgent({ ...loadedOf(cfg.value), local: { slots: 1, lan: { hosts: [], names: [] } } }, pathsUnder(dir), { net, versions: TEST_VERSIONS }), /no machine_id/);
  // No install manifest under dir: the fail-closed side, the foreign-forward drop is in.
  assert.equal(a.o.config.spec.dropForeignForward, true);
}));

test("slot loops come from the shared slotsFor, measured like sdrr doctor; agent.json's slots doesn't decide", () => {
  const log = quietLog();
  for (const [gib, want] of [[15.5, 2], [31.2, 2], [7.1, 1], [14.9, 1], [14.96, 2], [3.8, 1]] as const) {
    assert.equal(slotCount(gib, want, log), want, `${gib} GiB`);
    // The broker's own rule on the same rounded number (doctor reports one decimal).
    assert.equal(slotCount(gib, 1, quietLog()), slotsFor({ ram_gib: Math.round(gib * 10) / 10 }));
  }
  assert.deepEqual(log.lines, [], "no warning when the config agrees");
  const warn = quietLog();
  assert.equal(slotCount(7.1, 2, warn), 1, "a config asking for 2 slots on 7 GiB gets 1: the broker would refuse slot 1");
  assert.equal(slotCount(15.5, 1, warn), 2);
  assert.equal(warn.lines.length, 2);
  assert.match(warn.lines[0]!, /agent\.json says 2 slot\(s\).*running 1/);
});

test("buildAgent runs slotsFor's number of slots", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 2, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const small = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 7.1, cpuCount: 4 });
  assert.equal(small.o.slots, 1);
  assert.equal(small.slots.length, 1);
  assert.equal(small.o.config.limits.cpus, "4", "limits split over the slots that really run");
  const big = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 15.5, cpuCount: 4 });
  assert.equal(big.slots.length, 2);
}));


test("low-memory tier: 3.2 GiB runs 1 slot as sd-rack-small; below 3 GiB no slot, said plainly, no /jit, finite limits", () => withTmp(async (dir) => {
  assert.equal(slotCount(3.2, 1, quietLog()), 1);
  assert.equal(slotCount(3.0, 1, quietLog()), 1);
  const why = quietLog();
  assert.equal(slotCount(2.9, 1, why), 0);
  assert.match(why.lines.join("\n"), /2\.9 GiB, below the rack's 3 GiB minimum: no job slots/);
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const small = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 3.2, cpuCount: 4 });
  assert.equal(small.slots.length, 1);
  assert.equal(small.o.config.rackLabel, "sd-rack-small");
  assert.equal(small.o.config.limits.memory, "1.7g", "3.2 GiB − the 1.5 GiB reserve, hard cap");
  const std = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 7.1, cpuCount: 4 });
  assert.equal(std.o.config.rackLabel, "sd-rack");
  const n = fakeNet();
  const tiny = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: n.net, versions: TEST_VERSIONS, exec: fakeExec(), log: quietLog(), memTotalGib: 2.9, cpuCount: 4 });
  assert.equal(tiny.slots.length, 0, "no slot loop, so never a /jit");
  assert.match(tiny.o.config.limits.memory, /^\d+(\.\d)?g$/, `finite limits, never Infinity: ${tiny.o.config.limits.memory}`);
  assert.match(tiny.o.config.limits.cpus, /^\d+(\.\d+)?$/);
  assert.ok(!n.calls.some((c) => c.startsWith("jit")));
}));
test("flavor RAM floor: below the 8 GB class the agent never wants (pulls) the wp-e2e image, and says why; from it, it does", () => withTmp(async (dir) => {
  const E2E_IMAGE = `ghcr.io/saturday-drive/sdrr-wp-e2e@sha256:${"e".repeat(64)}`;
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE, "wp-e2e": E2E_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok, cfg.ok ? "" : cfg.error);
  if (!cfg.ok) return;
  const at = (memTotalGib: number) => {
    const log = quietLog();
    const a = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeExec(), log, memTotalGib, cpuCount: 4 });
    return { a, log };
  };
  for (const gib of [6.6, 6.62, 3.2]) {
    const { a, log } = at(gib);
    assert.deepEqual([...a.d.images.state.keys()], ["base"], `${gib} GiB: only base wanted`);
    assert.match(log.lines.join("\n"), /image wp-e2e: not pulled here: .*needs the 8 GB RAM class/);
    assert.equal(a.o.config.ramGib, Math.round(gib * 10) / 10, "the job check gets the same rounded live RAM");
  }
  for (const gib of [6.66, 7.1, 15.5]) {
    const { a } = at(gib);
    assert.deepEqual([...a.d.images.state.keys()].sort(), ["base", "wp-e2e"], `${gib} GiB`);
  }
}));

test("buildAgent starts with the drop and wires the decision (manifest + the host's firewall now); unreadable = drop (fail closed)", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const manifest = (value: string) => () => ({ schema: 1 as const, tool: "sdrr" as const, created_at: "x",
    entries: [{ step: "sysctl", title: "t", at: "x", undo: [{ op: "sysctl" as const, key: "net.ipv4.ip_forward", value }] }] });
  // The host's firewall: a system Docker's FORWARD chain with policy drop.
  const exec = fakeHost({ chains: nftChains([DOCKER_FORWARD_DROP]) }).exec;
  const build = (readManifest: (p: string) => never | ReturnType<ReturnType<typeof manifest>>) =>
    buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec, log: quietLog(), memTotalGib: 8, cpuCount: 2, readManifest });
  // Before any preflight: the fail-closed side, whatever the manifest says.
  assert.equal(build(manifest("1")).o.config.spec.dropForeignForward, true);
  assert.equal((await build(manifest("1")).d.forwardDrop!()).drop, false, "owner already forwarded and Docker drops forwarding");
  assert.equal((await build(manifest("0")).d.forwardDrop!()).drop, true, "enroll turned it on");
  const bad = await build(() => { throw new Error("not an sdrr install manifest"); }).d.forwardDrop!();
  assert.equal(bad.drop, true);
  assert.match(bad.reason, /can't read the install manifest.*forwards only rack traffic/);
}));

test("buildAgent: the mirror quota watchdog checks the rules with the spec the last preflight applied (task 4)", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: ["203.0.113.99"] },
    mirrors: MIRRORS, lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok, cfg.ok ? "" : cfg.error);
  if (!cfg.ok) return;
  // The fake host lists the captured rules, which carry the foreign-forward drop.
  const a = buildAgent(loadedOf(cfg.value), pathsUnder(dir), { net: fakeNet().net, versions: TEST_VERSIONS, exec: fakeHost().exec, log: quietLog(), memTotalGib: 8, cpuCount: 2 });
  const rulesOk = (a.d.mirrors as unknown as { d: { rulesOk: () => Promise<{ ok: boolean; problems: string[] }> } }).d.rulesOk;
  assert.equal((await rulesOk()).ok, true, "the loaded rules match the spec (drop in both)");
  // A preflight that decided "no drop" writes it back into config.spec: the watchdog must follow it.
  a.o.config.spec = { ...a.o.config.spec, dropForeignForward: false };
  assert.equal((await rulesOk()).ok, false, "checked against the agent's current spec, not a copy taken at start");
}));
