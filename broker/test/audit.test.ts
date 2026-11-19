/** The audit log: a D1 row plus a write-once R2 copy under audit/, never silently missing. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { World } from "./helpers/world.ts";

const auditKeys = (w: World) => [...w.r2.objects.keys()].filter((k) => k.startsWith("audit/"));

test("every audited event also lands in R2 under audit/<day>/, as JSON, with a unique key", async () => {
  const w = await World.create();
  await w.approved(); // enroll.start, enroll.finish, machine.approve
  const rows = await w.store.auditLog();
  const keys = auditKeys(w);
  assert.equal(keys.length, rows.length);
  assert.ok(rows.length >= 3);
  for (const k of keys) assert.match(k, /^audit\/\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}T[\d:.]+Z-[A-Za-z0-9_-]{12}\.json$/);
  const events = keys.map((k) => JSON.parse(new TextDecoder().decode(w.r2.objects.get(k)!.bytes)) as { event: string; actor: string });
  assert.deepEqual(events.map((e) => e.event).sort(), rows.map((r) => r.event).sort());
  assert.ok(events.some((e) => e.event === "machine.approve" && e.actor.startsWith("user:")));
});

test("a failed R2 copy doesn't block the request but is audited and alerted", async () => {
  const w = await World.create();
  w.r2.failPrefixes.add("audit/");
  await w.approved(); // still works
  const rows = await w.store.auditLog();
  assert.ok(rows.some((r) => r.event === "audit.copy_failed"));
  assert.ok(w.alerts.sent.some((t: string) => /audit copy to R2 failed/.test(t)), JSON.stringify(w.alerts.sent));
});

test("R2 and the alert channel both down: no loop, the failures are still counted", async () => {
  const w = await World.create();
  w.r2.failPrefixes.add("audit/");
  w.alerts.fail = true;
  await w.approved(); // must terminate
  const rows = await w.store.auditLog();
  assert.ok(rows.some((r) => r.event === "alert.failed"));
  assert.ok(Number(await w.store.getState("alert_failed_count")) >= 1);
});

test("the broker's log cleanup never deletes audit objects", async () => {
  const w = await World.create();
  await w.approved();
  const before = auditKeys(w).length;
  w.advance(400 * 24 * 3600 * 1000);
  await w.tick();
  assert.ok(auditKeys(w).length >= before);
});
