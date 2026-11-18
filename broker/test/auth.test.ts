/**
 * Every auth path, refused the way it must be. One answer for every bad
 * machine signature (no oracle), user tokens checked against GitHub on
 * every call and never stored, and tokens never echoed in responses.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMachineKey, signRequest } from "@sdrr/shared";
import { World, proofFor, FACTS } from "./helpers/world.ts";

const HB = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] };

test("machine signature: missing, tampered body, other path, replay, wrong key, clock skew, unknown machine: all 401 alike", async () => {
  const w = await World.create();
  const m = await w.approved();
  const other = await w.approved("tok-bob");
  assert.equal((await w.req("POST", "/heartbeat", { body: HB })).status, 401, "no signature");
  assert.equal((await w.signed(m, "POST", "/heartbeat", HB, { tamper: (b) => b.replace('"healthy":true', '"healthy":false') })).status, 401, "tampered body");

  // Signed for /heartbeat, sent to /jit.
  const text = JSON.stringify({ slot: 0 });
  const h = await signRequest({ machineId: m.id, privateKey: m.key.privateKey, method: "POST", path: "/heartbeat", body: text, now: new Date(w.nowMs) });
  assert.equal((await w.req("POST", "/jit", { raw: text, headers: h })).status, 401, "other path");

  const nonce = "n".repeat(24);
  assert.equal((await w.signed(m, "POST", "/heartbeat", HB, { nonce })).status, 200);
  assert.equal((await w.signed(m, "POST", "/heartbeat", HB, { nonce })).status, 401, "replay");

  const h2 = await signRequest({ machineId: m.id, privateKey: other.key.privateKey, method: "POST", path: "/heartbeat", body: JSON.stringify(HB), now: new Date(w.nowMs) });
  assert.equal((await w.req("POST", "/heartbeat", { raw: JSON.stringify(HB), headers: h2 })).status, 401, "another machine's key");

  const h3 = await signRequest({ machineId: m.id, privateKey: m.key.privateKey, method: "POST", path: "/heartbeat", body: JSON.stringify(HB), now: new Date(w.nowMs - 301_000) });
  assert.equal((await w.req("POST", "/heartbeat", { raw: JSON.stringify(HB), headers: h3 })).status, 401, "clock skew");

  const ghost = { id: "zzzzzzzzzz", key: await generateMachineKey() };
  const r = await w.signed(ghost, "POST", "/heartbeat", HB);
  assert.equal(r.status, 401, "unknown machine");
  const bodies = new Set<string>();
  for (const res of [r, await w.req("POST", "/heartbeat", { body: HB })]) bodies.add(await res.text());
  assert.equal(bodies.size, 1, "the same answer whatever was wrong");
});

test("a revoked machine is refused even if the key lookup still returned its key (second layer)", async () => {
  const w = await World.create();
  const m = await w.approved();
  await w.store.transition(m.id, ["approved"], "revoked", new Date(w.nowMs).toISOString());
  // Break the first layer on purpose: hand out the key regardless of status.
  w.store.publicKeyFor = async () => m.key.publicKey;
  assert.equal((await w.signed(m, "POST", "/heartbeat", HB)).status, 401);
});

test("enroll/finish: wrong proof, outsider, bad token, expired, reused enrollment, duplicate key", async () => {
  const w = await World.create();
  const key = await generateMachineKey();
  const start = async (k = key) => (await (await w.req("POST", "/enroll/start", { body: { public_key: k.publicKey, facts: FACTS, runtime: "gvisor" } })).json()) as { enrollment_id: string; machine_id: string };
  const finish = async (id: string, proof: string, token = "tok-member") => await w.req("POST", "/enroll/finish", { body: { enrollment_id: id, proof }, headers: { authorization: `Bearer ${token}` } });

  const s = await start();
  const otherKey = await generateMachineKey();
  const before = w.gh.calls.length;
  assert.equal((await finish(s.enrollment_id, await proofFor(otherKey, s.enrollment_id))).status, 401, "proof from another key");
  assert.equal(w.gh.calls.length, before, "the user token isn't even sent to GitHub without a valid proof");
  assert.equal((await finish(s.enrollment_id, await proofFor(key, s.enrollment_id), "tok-outsider")).status, 403, "not an org member");
  assert.equal((await finish(s.enrollment_id, await proofFor(key, s.enrollment_id), "tok-unknown")).status, 401, "token GitHub rejects");
  assert.equal((await w.req("POST", "/enroll/finish", { body: { enrollment_id: s.enrollment_id, proof: await proofFor(key, s.enrollment_id) } })).status, 401, "no token");
  assert.equal((await finish(s.enrollment_id, await proofFor(key, s.enrollment_id))).status, 201);
  assert.equal((await finish(s.enrollment_id, await proofFor(key, s.enrollment_id))).status, 404, "used once");
  assert.equal((await w.req("POST", "/enroll/start", { body: { public_key: key.publicKey, facts: FACTS, runtime: "gvisor" } })).status, 409, "key already enrolled");

  const k3 = await generateMachineKey();
  const s3 = await start(k3);
  w.advance(16 * 60_000);
  assert.equal((await finish(s3.enrollment_id, await proofFor(k3, s3.enrollment_id))).status, 404, "expired");
  assert.equal((await w.store.getMachine(s3.machine_id)), null);
  assert.deepEqual(w.gh.violations, []);
});

test("enroll/start: strict body (unknown fields, a machine choosing labels or a group, bad key), per-IP limit", async () => {
  const w = await World.create();
  const key = await generateMachineKey();
  const base = { public_key: key.publicKey, facts: FACTS, runtime: "gvisor" };
  for (const body of [
    { ...base, labels: ["self-hosted", "macos"] },
    { ...base, runner_group_id: 1 },
    { ...base, facts: { ...FACTS, cpus: 0 } },
    { ...base, public_key: "A".repeat(43) },
    { public_key: key.publicKey },
  ]) assert.equal((await w.req("POST", "/enroll/start", { body })).status, 400, JSON.stringify(body).slice(0, 60));
  assert.equal((await w.req("POST", "/enroll/start", { raw: "{not json" })).status, 400);
  const w2 = await World.create();
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) {
    const k = await generateMachineKey();
    codes.push((await w2.req("POST", "/enroll/start", { body: { ...base, public_key: k.publicKey } })).status);
  }
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(201));
  assert.equal(codes[10], 429);
});

test("approve and admin log reads: rack admins only; members and outsiders are refused", async () => {
  const w = await World.create();
  const m = await w.enroll();
  for (const [tok, code] of [["tok-member", 403], ["tok-outsider", 403], ["tok-unknown", 401]] as const) {
    assert.equal((await w.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: `Bearer ${tok}` } })).status, code, tok);
  }
  assert.equal((await w.req("POST", `/machines/${m.id}/approve`)).status, 401, "no token");
  assert.equal((await w.store.getMachine(m.id))?.status, "pending");
  assert.equal((await w.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  assert.equal((await w.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 409, "only from pending");
  assert.equal((await w.req("POST", "/machines/zzzzzzzzzz/approve", { headers: { authorization: "Bearer tok-admin" } })).status, 404);
  assert.equal((await w.req("GET", `/logs/sdrr-${m.id}-0-1`, { headers: { authorization: "Bearer tok-member" } })).status, 403);
});

test("revoke: itself, its owner or an admin; never another machine or another member", async () => {
  const w = await World.create();
  const a = await w.approved("tok-member"); // alice
  const b = await w.approved("tok-bob");
  assert.equal((await w.signed(a, "POST", `/machines/${b.id}/revoke`, { reason: "x" })).status, 403, "a machine revoking another");
  assert.equal((await w.req("POST", `/machines/${b.id}/revoke`, { body: { reason: "x" }, headers: { authorization: "Bearer tok-member" } })).status, 403, "not the owner");
  assert.equal((await w.req("POST", `/machines/${b.id}/revoke`, { body: { reason: "x" }, headers: { authorization: "Bearer tok-outsider" } })).status, 403);
  assert.equal((await w.store.getMachine(b.id))?.status, "approved");
  assert.equal((await w.req("POST", `/machines/${b.id}/revoke`, { body: { reason: "x" }, headers: { authorization: "Bearer tok-bob" } })).status, 200, "owner");
  assert.equal((await w.req("POST", `/machines/${a.id}/revoke`, { body: { reason: "x" }, headers: { authorization: "Bearer tok-admin" } })).status, 200, "admin");
  assert.equal((await w.req("POST", `/machines/${a.id}/revoke`, { body: { reason: "x" }, headers: { authorization: "Bearer tok-admin" } })).status, 409, "already revoked");
});

test("GET /machines: org members only", async () => {
  const w = await World.create();
  await w.enroll();
  assert.equal((await w.req("GET", "/machines")).status, 401);
  assert.equal((await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-outsider" } })).status, 403);
  assert.equal((await w.req("GET", "/machines", { headers: { authorization: "Bearer not a token" } })).status, 401, "malformed header");
  assert.equal((await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } })).status, 200);
});

test("responses never echo a token, and unexpected errors are a fixed 500", async () => {
  const w = await World.create();
  const m = await w.enroll();
  for (const res of [
    await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-unknown-SECRETVALUE" } }),
    await w.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-member" } }),
  ]) assert.ok(!(await res.text()).includes("SECRETVALUE") && res.headers.get("cache-control") === "no-store");
  const broken = await World.create({ users: { login: async () => { throw new Error("boom with tok-member inside"); }, isOrgMember: async () => true, isAdmin: async () => true } });
  const r = await broken.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: "internal", message: "internal error" });
});

test("routing and body limits: 404, 405, oversized bodies refused before parsing", async () => {
  const w = await World.create();
  assert.equal((await w.req("GET", "/nope")).status, 404);
  assert.equal((await w.req("GET", "/jit")).status, 405);
  assert.equal((await w.req("DELETE", "/machines")).status, 405);
  assert.equal((await w.req("POST", "/machines/NOTANID/approve")).status, 404);
  assert.equal((await w.req("POST", "/enroll/start", { raw: "x".repeat(70 * 1024) })).status, 413);
  assert.equal((await w.req("POST", "/enroll/start", { raw: "{}", headers: { "content-length": "99999999" } })).status, 413);
});
