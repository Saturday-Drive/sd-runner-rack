/** index.ts: the Worker adapter (bundled config, env wiring, fetch and scheduled handlers). */

import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { loadRunnerGroupConfig, makeDeps } from "../src/index.ts";
import { Broker } from "../src/app.ts";
import type { Env } from "../src/env.ts";
import { MemoryR2, SqliteD1 } from "./helpers/d1.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { APP_ID, pkcs8Pem, rsaKeyPair } from "./helpers/world.ts";

async function env(over: Partial<Env> = {}): Promise<{ env: Env; gh: FakeGitHub }> {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  return {
    gh,
    env: {
      DB: new SqliteD1(), LOGS: new MemoryR2(), GITHUB_APP_ID: APP_ID, GITHUB_INSTALLATION_ID: "99",
      GITHUB_CLIENT_ID: "Iv1.abc", GITHUB_APP_PRIVATE_KEY: await pkcs8Pem(kp.privateKey), ...over,
    },
  };
}

test("the bundled config/runner-group.json is valid, and an invalid one stops the Worker", () => {
  const cfg = loadRunnerGroupConfig();
  assert.equal(cfg.name, "sd-runner-rack");
  assert.deepEqual(cfg.repositories, ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"]);
  assert.throws(() => loadRunnerGroupConfig({ ...cfg, allows_public_repositories: true }), /invalid/);
  assert.throws(() => loadRunnerGroupConfig({ ...cfg, visibility: "all" }), /invalid/);
});

test("makeDeps: settings from env with safe defaults; caches per env object", async () => {
  const { env: e, gh } = await env({ MAX_RACK_RUNNERS: "abc" });
  const d = makeDeps(e, gh.fetch);
  assert.equal(d.settings.maxRackRunners, 50, "garbage falls back to the default");
  assert.equal(d.settings.audience, "sdrr-broker", "a dedicated audience by default");
  assert.equal(d.settings.orgId, null, "no GITHUB_ORG_ID: /capacity refuses");
  assert.equal(d.config.restricted_workflows, undefined, "the bundled config sets no workflow restriction");
  assert.equal(d.settings.clientId, "Iv1.abc");
  assert.equal(makeDeps(e, gh.fetch), d);
  const { env: e2, gh: gh2 } = await env({ MAX_RACK_RUNNERS: "5", CAPACITY_AUDIENCE: "custom" });
  const d2 = makeDeps(e2, gh2.fetch);
  assert.equal(d2.settings.maxRackRunners, 5);
  assert.equal(d2.settings.audience, "custom");
});

test("Worker fetch handler serves the router; scheduled runs the watchdog (fail closed with group_id null)", async (t) => {
  const { env: e, gh } = await env();
  // The Worker handlers use the global fetch: point it at the fake so no test reaches the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((i: string | URL | Request, init?: RequestInit) => gh.fetch(String(i instanceof Request ? i.url : i), init)) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const res = await worker.fetch(new Request("https://broker.test/nope"), e);
  assert.equal(res.status, 404);
  // The committed config has group_id: null until admin setup: the watchdog must report "not configured".
  const r = await new Broker(makeDeps(e, gh.fetch)).scheduled();
  assert.equal(r.watchdog.ok, false);
  assert.match(r.watchdog.problems[0]!, /not configured/);
  let waited: Promise<unknown> | null = null;
  await worker.scheduled({ scheduledTime: 0, cron: "*/5 * * * *" }, e, { waitUntil: (p) => { waited = p; } });
  assert.ok(waited, "scheduled work is handed to waitUntil");
  await waited;
  assert.ok(gh.calls.length > 0, "the cron's GitHub calls went to the fake");
  assert.ok(gh.calls.every((c) => !c.includes("runner-groups")), "no group read while group_id is null");
  assert.deepEqual(gh.violations, []);
});
