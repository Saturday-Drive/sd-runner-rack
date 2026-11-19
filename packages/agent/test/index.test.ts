import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMachineKey } from "@sdrr/shared";
import * as agent from "../src/index.ts";
import { buildAgent, mutex } from "../src/main.ts";
import { parseAgentConfig } from "../src/config.ts";
import { pathsUnder } from "../src/state.ts";
import { BASE_IMAGE } from "./fakehost.ts";
import { fakeExec, quietLog, withTmp } from "./helpers.ts";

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

test("buildAgent wires a real agent from config + key: held until the broker approves, no job asked", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 2, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const k = await generateMachineKey();
  const urls: string[] = [];
  const a = buildAgent(cfg.value, { machine_id: "abcdefghij", public_key: k.publicKey, private_key: k.privateKey }, pathsUnder(dir), {
    exec: fakeExec(), log: quietLog(), memTotalGib: 15.5, cpuCount: 8,
    fetch: async (url) => { urls.push(url); return { status: 200, text: async () => JSON.stringify({ status: "pending", paused_by_watchdog: false }) }; },
  });
  assert.equal(a.o.config.limits.memory, "7g");
  assert.equal(a.o.config.limits.cpus, "4");
  await a.heartbeatOnce();
  assert.match(a.brokerHold!, /pending/);
  assert.deepEqual((await a.slotOnce(0, 0)).outcome, { kind: "paused" });
  assert.deepEqual(urls, ["https://broker.example.org/heartbeat"], "only the heartbeat: never /jit while pending");
  // No install manifest under dir: the fail-closed side, the foreign-forward drop is in.
  assert.equal(a.o.config.spec.dropForeignForward, true);
}));

test("buildAgent takes the foreign-forward drop from the install manifest; unreadable = drop (fail closed)", () => withTmp(async (dir) => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const k = await generateMachineKey();
  const key = { machine_id: "abcdefghij", public_key: k.publicKey, private_key: k.privateKey };
  const manifest = (value: string) => () => ({ schema: 1 as const, tool: "sdrr" as const, created_at: "x",
    entries: [{ step: "sysctl", title: "t", at: "x", undo: [{ op: "sysctl" as const, key: "net.ipv4.ip_forward", value }] }] });
  const build = (readManifest: (p: string) => never | ReturnType<ReturnType<typeof manifest>>, log = quietLog()) =>
    ({ a: buildAgent(cfg.value, key, pathsUnder(dir), { exec: fakeExec(), log, memTotalGib: 8, cpuCount: 2, readManifest }), log });
  assert.equal(build(manifest("1")).a.o.config.spec.dropForeignForward, false, "owner already forwarded");
  assert.equal(build(manifest("0")).a.o.config.spec.dropForeignForward, true, "enroll turned it on");
  const bad = build(() => { throw new Error("not an sdrr install manifest"); });
  assert.equal(bad.a.o.config.spec.dropForeignForward, true);
  assert.ok(bad.log.lines.some((l) => /can't read the install manifest.*forwarding only rack traffic/.test(l)));
}));
