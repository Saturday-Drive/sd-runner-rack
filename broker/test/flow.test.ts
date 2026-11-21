/**
 * The main path end to end through the real handlers: enroll → approve →
 * watchdog → JIT → heartbeat → logs → revoke, plus the hardening tripwires
 * staying silent the whole way.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { enrollStartResponse, jitResponse, heartbeatResponse, revokeResponse, machinesResponse } from "@sdrr/shared";
import { World } from "./helpers/world.ts";

test("happy path: enroll, approve, watchdog, JIT, heartbeat, revoke", async () => {
  const w = await World.create();
  const m = await w.enroll();
  assert.equal((await w.store.getMachine(m.id))?.status, "pending");

  const a = await w.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-admin" } });
  assert.equal(a.status, 200);

  // The agent heartbeats before its first /jit: that is where its versions come from.
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: ["base", "node"] }))).status, 200);
  await w.tick(); // first watchdog verdict
  const j = await w.signed(m, "POST", "/jit", { slot: 0 });
  assert.equal(j.status, 201, await j.clone().text());
  const jit = jitResponse(await j.json());
  assert.ok(jit.ok);
  if (!jit.ok) return;
  assert.equal(jit.value.runner_name, `sdrr-${m.id}-0-1`);
  assert.deepEqual(jit.value.labels, ["self-hosted", "sd-rack", "linux", "x64", "cpus-4", "ram-8gb", "x64-v3", "ssd", "img-node"]);
  // The installation token was scoped down to self-hosted runners, metadata and members (read; #40 S1).
  assert.deepEqual(w.gh.lastTokenPermissions, { organization_self_hosted_runners: "write", metadata: "read", members: "read" });

  const hb = await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: ["base", "node", "php"] }));
  assert.equal(hb.status, 200);
  const hbv = heartbeatResponse(await hb.json());
  assert.ok(hbv.ok && hbv.value.status === "approved" && hbv.value.paused_by_watchdog === false);
  assert.ok((await w.store.getMachine(m.id))!.labels.includes("img-php"));

  const list = await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(list.status, 200);
  assert.ok(machinesResponse(await list.json()).ok);

  const r = await w.signed(m, "POST", `/machines/${m.id}/revoke`, { reason: "retiring" });
  assert.equal(r.status, 200);
  const rv = revokeResponse(await r.json());
  assert.ok(rv.ok && rv.value.runners_deleted === 1);
  assert.equal(w.gh.runners.size, 0);
  // The key is dead now.
  assert.equal((await w.signed(m, "POST", "/heartbeat", { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: [] })).status, 401);

  const events = (await w.store.auditLog()).map((e) => e.event);
  for (const e of ["enroll.start", "enroll.finish", "machine.approve", "watchdog.ok", "jit.mint", "machine.revoke"]) assert.ok(events.includes(e), e);
  assert.deepEqual(w.gh.violations, []);
});

test("enroll/start response matches the contract", async () => {
  const w = await World.create();
  const { generateMachineKey } = await import("@sdrr/shared");
  const key = await generateMachineKey();
  const s = await w.req("POST", "/enroll/start", { body: { public_key: key.publicKey, facts: { arch: "x64", cpus: 2, ram_gib: 3.8, x64_level: null, ssd: false, flavors: [] }, runtime: "kata-qemu" } });
  assert.equal(s.status, 201);
  const v = enrollStartResponse(await s.json());
  assert.ok(v.ok);
  if (v.ok) assert.equal(v.value.github_client_id, "Iv1.testclient");
});
