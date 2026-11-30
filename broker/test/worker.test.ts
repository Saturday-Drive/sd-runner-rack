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
  assert.deepEqual(cfg.repositories, ["Saturday-Drive/nf-four"]);
  assert.equal(cfg.group_id, 10);
  assert.throws(() => loadRunnerGroupConfig({ ...cfg, allows_public_repositories: true }), /invalid/);
  assert.throws(() => loadRunnerGroupConfig({ ...cfg, visibility: "all" }), /invalid/);
});

test("makeDeps: settings from env with safe defaults; caches per env object", async () => {
  const { env: e, gh } = await env({ MAX_RACK_RUNNERS: "abc" });
  const d = makeDeps(e, gh.fetch);
  assert.equal(d.settings.maxRackRunners, 50, "garbage falls back to the default");
  assert.equal(d.settings.audience, "sdrr-broker", "a dedicated audience by default");
  assert.equal(d.settings.orgId, null, "no GITHUB_ORG_ID: /capacity refuses");
  assert.deepEqual(d.config.restricted_workflows, [
    "Saturday-Drive/nf-four/.github/workflows/build-prerelease.yml@refs/heads/develop",
    "Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/develop",
  ], "the bundled config carries the live group's workflow restriction");
  assert.equal(d.settings.clientId, "Iv1.abc");
  assert.equal(makeDeps(e, gh.fetch), d);
  const { env: e2, gh: gh2 } = await env({ MAX_RACK_RUNNERS: "5", CAPACITY_AUDIENCE: "custom" });
  const d2 = makeDeps(e2, gh2.fetch);
  assert.equal(d2.settings.maxRackRunners, 5);
  assert.equal(d2.settings.audience, "custom");
});

test("Worker fetch handler serves the router; scheduled runs the watchdog (fail closed: group_id null, or a recorded group GitHub doesn't have)", async (t) => {
  const { env: e, gh } = await env();
  // The Worker handlers use the global fetch: point it at the fake so no test reaches the network.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((i: string | URL | Request, init?: RequestInit) => gh.fetch(String(i instanceof Request ? i.url : i), init)) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const res = await worker.fetch(new Request("https://broker.test/nope"), e);
  assert.equal(res.status, 404);

  // group_id null (before admin setup): the watchdog reports "not configured" and never reads a group.
  const base = makeDeps(e, gh.fetch);
  const { restricted_workflows: _rw, ...rest } = base.config;
  const unset = loadRunnerGroupConfig({ ...rest, group_id: null });
  const before = gh.calls.length;
  const r0 = await new Broker({ ...base, config: unset }).scheduled();
  assert.equal(r0.watchdog.ok, false);
  assert.match(r0.watchdog.problems[0]!, /not configured/);
  assert.ok(gh.calls.slice(before).every((c) => !c.includes("runner-groups")), "no group read while group_id is null");

  // The committed config records group 10; this fake GitHub only has group 7, so
  // the read 404s and the watchdog fails closed instead of minting.
  const r = await new Broker(base).scheduled();
  assert.equal(r.watchdog.ok, false);
  assert.match(r.watchdog.problems[0]!, /could not read the runner group/);
  let waited: Promise<unknown> | null = null;
  await worker.scheduled({ scheduledTime: 0, cron: "*/5 * * * *" }, e, { waitUntil: (p) => { waited = p; } });
  assert.ok(waited, "scheduled work is handed to waitUntil");
  await waited;
  assert.ok(gh.calls.length > 0, "the cron's GitHub calls went to the fake");
  assert.ok(gh.calls.some((c) => c.includes("runner-groups/10")), "the cron reads the recorded group");
  assert.deepEqual(gh.violations, [], "reads only: no runner-group write");
});
