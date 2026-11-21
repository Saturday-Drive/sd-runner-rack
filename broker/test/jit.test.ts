/**
 * POST /jit: fail closed on every gate, one open runner per slot, broker-
 * chosen name/group/labels, ceilings and rate limits.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { HardwareFacts } from "@sdrr/shared";
import { World, FACTS } from "./helpers/world.ts";

const jit = async (w: World, m: { id: string; key: never } | any, slot = 0) => await w.signed(m, "POST", "/jit", { slot });

test("no JIT before the first watchdog verdict, after drift, when stale, or with an unconfigured group", async () => {
  const w = await World.create();
  const m = await w.approved();
  let r = await jit(w, m);
  assert.equal(r.status, 503);
  assert.equal(((await r.json()) as { error: string }).error, "rack_paused");

  await w.tick();
  assert.equal((await jit(w, m)).status, 201);

  w.gh.group.allows_public_repositories = true; // someone opened the group to public repos
  await w.tick();
  assert.equal((await jit(w, m, 1 - 1)).status, 503, "drift");

  w.gh.group.allows_public_repositories = false;
  await w.tick();
  w.advance(16 * 60_000); // cron stopped: verdict goes stale
  w.gh.runners.clear();
  assert.equal((await jit(w, m)).status, 503, "stale");

  const unconf = await World.create({ config: { ...w.config, group_id: null } });
  const m2 = await unconf.approved();
  await unconf.tick();
  assert.equal((await jit(unconf, m2)).status, 503, "unconfigured");
  assert.deepEqual(w.gh.violations, []);
});

test("only approved machines: pending, unhealthy and revoked are refused", async () => {
  const w = await World.create();
  await w.tick();
  const pending = await w.enroll();
  assert.equal((await jit(w, pending)).status, 403);
  assert.ok(!w.gh.calls.some((c) => c.includes("generate-jitconfig")), "refused before GitHub is asked for anything");
  const m = await w.approved();
  await w.signed(m, "POST", "/heartbeat", w.hb({ healthy: false, isolation: "failed", detail: "tcp:router" }));
  assert.equal((await w.store.getMachine(m.id))?.status, "unhealthy");
  assert.equal((await jit(w, m)).status, 403, "unhealthy");
  assert.ok(w.alerts.sent.some((s) => s.includes(m.id) && s.includes("unhealthy")));
  await w.signed(m, "POST", "/heartbeat", w.hb());
  assert.equal((await jit(w, m)).status, 201, "healthy again");
});

test("one open runner per slot: busy while online or busy; replaced when offline; freed when gone", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const first = (await (await jit(w, m)).json()) as { runner_name: string };
  const runner = [...w.gh.runners.values()].find((r) => r.name === first.runner_name)!;

  runner.status = "online";
  assert.equal((await jit(w, m)).status, 409, "warm runner still waiting");
  runner.busy = true;
  assert.equal((await jit(w, m)).status, 409, "running a job");

  runner.status = "offline"; runner.busy = false; // died silently
  const second = await jit(w, m);
  assert.equal(second.status, 201);
  assert.ok(!w.gh.runners.has(runner.id), "the dead runner was deleted");
  assert.equal(((await second.json()) as { runner_name: string }).runner_name, `sdrr-${m.id}-0-2`);

  for (const r of w.gh.runners.values()) w.gh.runners.delete(r.id); // ephemeral runner finished its job
  assert.equal((await jit(w, m)).status, 201, "gone: slot free");
  assert.equal(await w.store.countOpenJit(), 1);
  assert.deepEqual(w.gh.violations, []);
});

test("slots: 1 below 16 GB, 2 from 16 GB; a slot beyond the machine's is refused", async () => {
  const w = await World.create();
  await w.tick();
  const small = await w.approved();
  // Its own code (#40 B2): 409 slot_out_of_range, never forbidden or bad_request.
  const out = await jit(w, small, 1);
  assert.equal(out.status, 409);
  assert.equal(((await out.json()) as { error: string }).error, "slot_out_of_range");
  const big = await w.approved("tok-bob", { ...FACTS, ram_gib: 31.2 });
  assert.equal((await jit(w, big, 0)).status, 201);
  assert.equal((await jit(w, big, 1)).status, 201);
  assert.equal((await jit(w, big, 2)).status, 409, "slot_out_of_range");
  assert.equal((await w.signed(big, "POST", "/jit", { slot: -1 })).status, 400);
  assert.equal((await w.signed(big, "POST", "/jit", { slot: 0, name: "my-name", labels: ["gpu"] })).status, 400, "a machine can't pick name or labels");
});

test("the broker picks group, name and labels; the global ceiling and the per-machine rate apply", async () => {
  const w = await World.create();
  w.deps.settings.maxRackRunners = 1;
  await w.tick();
  const a = await w.approved();
  const b = await w.approved("tok-bob");
  assert.equal((await jit(w, a)).status, 201);
  assert.equal((await jit(w, b)).status, 503, "rack ceiling");
  const created = [...w.gh.runners.values()][0]!;
  assert.equal(created.runner_group_id, 7);
  assert.match(created.name, /^sdrr-[a-z2-7]{10}-0-1$/);

  w.deps.settings.maxRackRunners = 1000;
  const c = await World.create();
  await c.tick();
  const m = await c.approved();
  const codes: number[] = [];
  for (let i = 0; i < 62; i++) {
    for (const r of c.gh.runners.values()) c.gh.runners.delete(r.id);
    codes.push((await jit(c, m)).status);
  }
  assert.equal(codes.filter((x) => x === 201).length, 60);
  assert.equal(codes.at(-1), 429);
});

test("a GitHub failure releases the slot reservation", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  // Make GitHub refuse the JIT config: a runner with the name the broker will pick already exists (409).
  w.gh.addRunner({ name: `sdrr-${m.id}-0-1`, status: "offline", busy: false, labels: [] });
  const r = await jit(w, m);
  assert.equal(r.status, 502);
  assert.equal(await w.store.openJitFor(m.id, 0), null, "reservation dropped");
  assert.equal((await jit(w, m)).status, 201, "next number works");
});

// ---- Low-memory tier (shared labels.ts memoryTier; HARDWARE "Low-memory machines")

test("a small machine (3.2 GiB) gets one slot and is minted with sd-rack-small, never sd-rack", async () => {
  const w = await World.create();
  await w.tick();
  const small = await w.approved("tok-member", { ...FACTS, ram_gib: 3.2 });
  const r = await jit(w, small, 0);
  assert.equal(r.status, 201);
  const labels = ((await r.json()) as { labels: string[] }).labels;
  assert.ok(labels.includes("sd-rack-small") && labels.includes("ram-2gb"), labels.join(","));
  assert.ok(!labels.includes("sd-rack"), "a normal rack job must not be able to match it");
  for (const run of w.gh.runners.values()) w.gh.runners.delete(run.id);
  assert.equal((await jit(w, small, 1)).status, 409, "one slot only (slot_out_of_range)");
  assert.deepEqual(w.gh.violations, []);
});

test("enroll/start refuses a machine below the 3 GiB floor, and records nothing", async () => {
  const w = await World.create();
  const { generateMachineKey } = await import("@sdrr/shared");
  const start = async (ram_gib: number) => {
    const key = await generateMachineKey();
    return await w.req("POST", "/enroll/start", { body: { public_key: key.publicKey, facts: { ...FACTS, ram_gib }, runtime: "gvisor" } });
  };
  const refused = await start(2.9);
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(await refused.json()), /below the rack's 3 GiB minimum/);
  assert.equal((await w.store.auditLog()).filter((e) => e.event === "enroll.start").length, 0, "nothing recorded for a refused machine");
  assert.equal((await start(3)).status, 201, "exactly the floor is accepted (small tier)");
});

// ---- Flavor RAM floor (shared labels.ts FLAVOR_MIN_RAM_CLASS_GB): E2E only from the 8 GB class

const E2E_FLAVORS: HardwareFacts["flavors"] = ["base", "node", "php", "wp", "wp-e2e"];

test("img-wp-e2e: never minted for a machine below the 8 GB class (6.6 GiB), minted from it (6.7, 7.1 GiB)", async () => {
  const w = await World.create();
  await w.tick();
  for (const [token, ram_gib, want] of [["tok-member", 6.6, false], ["tok-bob", 6.7, true], ["tok-admin", 7.1, true]] as const) {
    const m = await w.approved(token, { ...FACTS, ram_gib, flavors: E2E_FLAVORS });
    const stored = (await w.store.getMachine(m.id))!.labels;
    assert.equal(stored.includes("img-wp-e2e"), want, `${ram_gib} GiB stored labels: ${stored.join(",")}`);
    const r = await jit(w, m, 0);
    assert.equal(r.status, 201);
    const out = (await r.json()) as { runner_name: string; labels: string[] };
    assert.equal(out.labels.includes("img-wp-e2e"), want, `${ram_gib} GiB minted: ${out.labels.join(",")}`);
    assert.ok(out.labels.includes("img-wp"), "the other flavors stay");
    const atGitHub = [...w.gh.runners.values()].find((x) => x.name === out.runner_name)!;
    assert.equal(atGitHub.labels.includes("img-wp-e2e"), want, "GitHub's runner carries the same labels");
  }
  assert.deepEqual(w.gh.violations, []);
});

test("img-wp-e2e: a stale stored label on a below-floor machine is still never minted", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved("tok-member", { ...FACTS, ram_gib: 6.6, flavors: E2E_FLAVORS });
  // A row written by a broker from before the floor (deriveLabels then kept img-wp-e2e).
  const stale = [...(await w.store.getMachine(m.id))!.labels, "img-wp-e2e"];
  await w.db.prepare("UPDATE machines SET labels_json = ? WHERE id = ?").bind(JSON.stringify(stale), m.id).run();
  assert.ok((await w.store.getMachine(m.id))!.labels.includes("img-wp-e2e"));
  const r = await jit(w, m, 0);
  assert.equal(r.status, 201);
  const out = (await r.json()) as { runner_name: string; labels: string[] };
  assert.ok(!out.labels.includes("img-wp-e2e"), out.labels.join(","));
  assert.ok(![...w.gh.runners.values()].some((x) => x.labels.includes("img-wp-e2e")), "GitHub never got the label");
});

test("img-wp-e2e: a heartbeat reporting the wp-e2e image below the floor doesn't add the label", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved("tok-member", { ...FACTS, ram_gib: 6.6, flavors: ["base"] });
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: E2E_FLAVORS }))).status, 200);
  const labels = (await w.store.getMachine(m.id))!.labels;
  assert.ok(labels.includes("img-wp") && !labels.includes("img-wp-e2e"), labels.join(","));
});
