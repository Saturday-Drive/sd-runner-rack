/**
 * The 5-minute cron: watchdog alerts (once per drift, again on resume),
 * runner reconcile (never touching runners that aren't ours), retention,
 * end-of-life alerts, and isolation of task failures.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { World } from "./helpers/world.ts";

test("watchdog: alert once when minting stops, once more when it resumes; every check audited", async () => {
  const w = await World.create();
  assert.equal((await w.tick()).watchdog.ok, true);
  assert.equal(w.alerts.sent.length, 0);
  w.gh.groupRepos.push({ full_name: "Saturday-Drive/public-site", private: false });
  await w.tick();
  await w.tick();
  const stops = w.alerts.sent.filter((s) => s.includes("STOPPED"));
  assert.equal(stops.length, 1, "no repeat alert for the same drift");
  assert.match(stops[0]!, /unexpected repository.*public-site/);
  w.gh.groupRepos.pop();
  await w.tick();
  assert.equal(w.alerts.sent.filter((s) => s.includes("resumed")).length, 1);
  const events = (await w.store.auditLog()).map((e) => e.event);
  assert.deepEqual(events.filter((e) => e.startsWith("watchdog")), ["watchdog.ok", "watchdog.drift", "watchdog.drift", "watchdog.ok"]);
  assert.deepEqual(w.gh.violations, [], "the watchdog never tries to fix the group");
});

test("watchdog: GitHub down is a failed verdict (fail closed), and the rack is paused", async () => {
  const w = await World.create();
  // Enroll first: membership checks now use the installation token too.
  const m = await w.approved();
  w.gh.down = true;
  const r = await w.tick();
  assert.equal(r.watchdog.ok, false);
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 503);
});

test("reconcile: closes JIT rows whose runner is gone; deletes rack runners of revoked or unknown machines; never others", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const j = (await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string };
  const ghost = w.gh.addRunner({ name: "sdrr-zzzzzzzzzz-0-1", status: "online", busy: false, labels: [] }); // unknown machine
  const foreign = w.gh.addRunner({ name: "office-build-box", status: "online", busy: false, labels: [] });
  const lookalike = w.gh.addRunner({ name: "sdrr-office", status: "offline", busy: false, labels: [] });

  for (const r of w.gh.runners.values()) if (r.name === j.runner_name) w.gh.runners.delete(r.id); // job done
  w.advance(3 * 60_000);
  await w.tick();
  assert.equal(await w.store.countOpenJit(), 0, "gone runner's row closed");
  assert.ok(!w.gh.runners.has(ghost.id), "unknown machine's rack runner deleted");
  assert.ok(w.gh.runners.has(foreign.id) && w.gh.runners.has(lookalike.id), "non-rack runners untouched");
  assert.deepEqual(w.gh.violations, []);
});

test("reconcile: a failed revoke-time delete is retried by the cron", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  await w.signed(m, "POST", "/jit", { slot: 0 });
  await w.store.transition(m.id, ["approved"], "revoked", new Date(w.nowMs).toISOString()); // revoked, runner left behind
  assert.equal(w.gh.runners.size, 1);
  await w.tick();
  assert.equal(w.gh.runners.size, 0);
});

test("retention: logs older than 14 days are deleted from R2 and the table", async () => {
  const w = await World.create();
  await w.store.insertLog({ runner_name: "sdrr-abcdefgh23-0-1", machine_id: "abcdefgh23", r2_key: "logs/a/old", bytes: 3, stored_at: "2026-11-01T00:00:00.000Z", expires_at: "2026-11-15T00:00:00.000Z" });
  await w.store.insertLog({ runner_name: "sdrr-abcdefgh23-0-2", machine_id: "abcdefgh23", r2_key: "logs/a/new", bytes: 3, stored_at: "2026-11-18T00:00:00.000Z", expires_at: "2026-12-02T00:00:00.000Z" });
  await w.r2.put("logs/a/old", new Uint8Array([1, 2, 3]));
  await w.r2.put("logs/a/new", new Uint8Array([1, 2, 3]));
  await w.tick();
  assert.deepEqual([...w.r2.objects.keys()].filter((k) => !k.startsWith("audit/")), ["logs/a/new"]);
  assert.equal(await w.store.getLog("sdrr-abcdefgh23-0-1"), null);
});

test("runner end-of-life: alert within 14 days, at most once a day", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  await w.signed(m, "POST", "/heartbeat", { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] });
  w.gh.deprecations.set("2.338.2", { registration_deprecates_at: "2026-11-29T00:00:00Z", runtime_deprecates_at: "2027-01-30T00:00:00Z" });
  await w.tick();
  const eol = () => w.alerts.sent.filter((s) => s.includes("support ends"));
  assert.equal(eol().length, 1);
  assert.match(eol()[0]!, /registration support ends 2026-11-29/);
  w.advance(5 * 60_000);
  await w.tick();
  assert.equal(eol().length, 1, "not again within a day");
  w.advance(24 * 3600_000);
  await w.tick();
  assert.equal(eol().length, 2);
});

test("a failing task doesn't stop the others; the failure is audited", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  await w.signed(m, "POST", "/heartbeat", { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] });
  await w.store.insertLog({ runner_name: "sdrr-abcdefgh23-0-1", machine_id: "abcdefgh23", r2_key: "logs/a/old", bytes: 3, stored_at: "2026-11-01T00:00:00.000Z", expires_at: "2026-11-15T00:00:00.000Z" });
  const realList = w.deps.github.listRunners.bind(w.deps.github);
  w.deps.github.listRunners = async () => { throw new Error("GitHub 500"); };
  const r = await w.tick();
  assert.deepEqual(r.errors, ["reconcile"]);
  assert.equal(await w.store.getLog("sdrr-abcdefgh23-0-1"), null, "retention still ran");
  assert.ok((await w.store.auditLog()).some((e) => e.event === "scheduled.error"));
  w.deps.github.listRunners = realList;
});
