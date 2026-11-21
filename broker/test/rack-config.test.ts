/**
 * One rack configuration (PR #8): /jit only for machines on the bundled
 * config/rack.json's hash and at least its min_agent_version, as their last
 * heartbeat reported; `outdated` otherwise, without refusing the machine.
 * No published (or a broken) rack config: no JIT configs at all. /machines
 * shows each machine's versions and standing; /client-id serves the public
 * client id for `sdrr rack`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_HTTP_STATUS, clientIdResponse, errorResponse, machinesResponse } from "@sdrr/shared";
import { LIMITS } from "../src/app.ts";
import { TEST_AGENT_VERSION, TEST_RACK, World, type Machine } from "./helpers/world.ts";

const jit = (w: World, m: Machine) => w.signed(m, "POST", "/jit", { slot: 0 });
const OLD_HB = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] };

async function errorOf(r: Response): Promise<{ error: string; message: string }> {
  const e = errorResponse(await r.json());
  assert.ok(e.ok, "a contract error body");
  return e.value as { error: string; message: string };
}

test("outdated: an agent that reports no versions, another rack config, or an agent below the minimum gets no JIT config", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["an agent from before the check", OLD_HB, /doesn't report its version/],
    ["another rack config", w.hb({ rack_config_hash: "f".repeat(64) }), /isn't the rack's current/],
    ["an agent below the minimum", w.hb({ agent_version: "0.9.9" }), /older than the rack's minimum 1\.0\.0/],
  ];
  for (const [name, hb, why] of cases) {
    assert.equal((await w.signed(m, "POST", "/heartbeat", hb)).status, 200, name);
    const r = await jit(w, m);
    assert.equal(r.status, ERROR_HTTP_STATUS.outdated, name);
    const e = await errorOf(r);
    assert.equal(e.error, "outdated", name);
    assert.match(e.message, why, name);
    assert.match(e.message, /\.\/setup\.sh update/, `${name}: the fix is in the message`);
    // Not a refusal of the machine: still approved, nothing asked of GitHub.
    assert.equal((await w.store.getMachine(m.id))?.status, "approved", name);
  }
  assert.ok(!w.gh.calls.some((c) => c.includes("generate-jitconfig")), "GitHub was never asked for an outdated machine");
  // Updated: the next heartbeat reports the current config, and /jit works.
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb())).status, 200);
  assert.equal((await jit(w, m)).status, 201);
});

test("outdated: a newer agent on the current config is current; a downgrade to an agent without versions is outdated again", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb({ agent_version: "1.10.0" }))).status, 200);
  assert.equal((await jit(w, m)).status, 201, "1.10.0 >= 1.0.0 (numeric, not text, comparison)");
  assert.equal((await w.signed(m, "POST", "/heartbeat", OLD_HB)).status, 200);
  const row = await w.store.getMachine(m.id);
  assert.equal(row?.agent_version, null, "the versions are overwritten, never kept from an earlier heartbeat");
  assert.equal(row?.rack_config_hash, null);
  // Checked before the slot (whose runner is still open): outdated wins.
  const r = await jit(w, m);
  assert.equal((await errorOf(r)).error, "outdated");
});

test("no rack config: an unpublished (version 0) or broken config/rack.json mints nothing, for anyone", async () => {
  for (const [name, rackConfig, why] of [
    ["unpublished", { $comment: "not yet", rack_config_version: 0 }, /isn't published yet/],
    ["broken", { rack_config_version: 2 }, /invalid/],
    ["not an object", "oops", /invalid/],
  ] as const) {
    const w = await World.create({ rackConfig });
    await w.tick();
    const m = await w.approved(); // its heartbeat reports a hash; there's nothing to match it with
    const r = await jit(w, m);
    assert.equal(r.status, 503, name);
    const e = await errorOf(r);
    assert.equal(e.error, "rack_paused", name);
    assert.match(e.message, why, name);
    assert.ok(!w.gh.calls.some((c) => c.includes("generate-jitconfig")), name);
    const list = machinesResponse(await (await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } })).json());
    assert.ok(list.ok && list.value.machines.every((x) => x.rack_config === "no_rack_config"), name);
  }
});

test("/machines: each machine's agent version, commit, rack config hash, runner version and standing", async () => {
  const w = await World.create();
  await w.tick();
  const current = await w.approved();
  const old = await w.approved("tok-bob");
  await w.signed(old, "POST", "/heartbeat", OLD_HB);
  const pending = await w.enroll();
  const res = await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(res.status, 200);
  const v = machinesResponse(await res.json());
  assert.ok(v.ok);
  const by = new Map(v.value.machines.map((x) => [x.machine_id, x]));
  assert.equal(by.get(current.id)?.rack_config, "current");
  assert.equal(by.get(current.id)?.agent_version, TEST_AGENT_VERSION);
  assert.equal(by.get(current.id)?.rack_config_hash, w.rackHash);
  assert.equal(by.get(current.id)?.runner_version, "2.338.2");
  assert.equal(by.get(old.id)?.rack_config, "outdated");
  assert.equal(by.get(old.id)?.agent_version, null);
  assert.equal(by.get(pending.id)?.rack_config, "outdated", "never reported");
  // Still org members only.
  assert.equal((await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-outsider" } })).status, 403);
  assert.equal((await w.req("GET", "/machines")).status, 401);
});

test("/client-id: the App's public client id, GET only, rate-limited per IP", async () => {
  const w = await World.create();
  const r = await w.req("GET", "/client-id");
  assert.equal(r.status, 200);
  const v = clientIdResponse(await r.json());
  assert.ok(v.ok && v.value.github_client_id === "Iv1.testclient");
  assert.equal((await w.req("POST", "/client-id")).status, 405);
  for (let i = 1; i < LIMITS.clientIdPerIpPerHour; i++) await w.req("GET", "/client-id");
  assert.equal((await w.req("GET", "/client-id")).status, 429);
});

test("outdated: the per-machine /jit rate limit counts outdated answers too (an outdated machine can't call /jit in a loop)", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb({ agent_version: "0.9.9" }))).status, 200);
  const codes: number[] = [];
  for (let i = 0; i <= LIMITS.jitRequestsPerMachinePerHour; i++) codes.push((await jit(w, m)).status);
  assert.ok(codes.slice(0, -1).every((c) => c === ERROR_HTTP_STATUS.outdated), `outdated until the limit: ${codes.join(",")}`);
  assert.equal(codes.at(-1), 429, "then rate-limited");
});

test("the test rack config is a published one (otherwise every JIT test above would be vacuous)", () => {
  assert.ok(TEST_RACK.rack_config_version > 0);
});
