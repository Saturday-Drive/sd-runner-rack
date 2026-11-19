/**
 * The broker's real responses match the shared contract the agent and CLI
 * validate with (packages/shared api.ts). If the broker drifts, the agent
 * would refuse its answers; this catches that here instead.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_HTTP_STATUS, errorResponse, healthResponse, slotsFor } from "@sdrr/shared";
import { World, FACTS } from "./helpers/world.ts";

test("GET /health matches the shared HealthResponse, before and after the first watchdog run", async () => {
  const w = await World.create();
  const auth = { headers: { authorization: "Bearer tok-member" } };
  const before = await w.req("GET", "/health", auth);
  assert.equal(before.status, 200);
  const b = healthResponse(await before.json());
  assert.ok(b.ok, b.ok ? "" : b.error);
  await w.tick();
  const after = healthResponse(await (await w.req("GET", "/health", auth)).json());
  assert.ok(after.ok, after.ok ? "" : after.error);
  assert.ok(after.ok && after.value.watchdog !== null);
});

test("every error response is a known shared code with its documented HTTP status", async () => {
  const w = await World.create();
  const m = await w.approved();
  const responses = [
    await w.req("GET", "/health"),                                             // 401 unauthorized
    await w.req("GET", "/nope"),                                               // 404 not_found
    await w.req("POST", "/enroll/start", { raw: "{" }),                        // 400 bad_request
    await w.signed(m, "POST", "/jit", { slot: slotsFor(FACTS) }),               // 400: slot beyond the machine's slots
    await w.signed(m, "POST", "/jit", { slot: 0 }),                            // 503 rack_paused: no watchdog verdict yet
  ];
  const seen = new Set<string>();
  for (const r of responses) {
    const e = errorResponse(await r.json());
    assert.ok(e.ok, `HTTP ${r.status}: ${e.ok ? "" : e.error}`);
    if (e.ok) {
      assert.equal(r.status, ERROR_HTTP_STATUS[e.value.error], e.value.error);
      seen.add(e.value.error);
    }
  }
  assert.ok(seen.has("rack_paused") && seen.has("unauthorized") && seen.has("bad_request"), [...seen].join(","));
});
