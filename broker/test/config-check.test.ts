/**
 * The broker refuses an unconfigured deploy (src/config-check.ts): the
 * committed wrangler.toml's REPLACE_WITH_ placeholders stop `wrangler
 * deploy` (the [build] command runs check-deploy.ts) and, should a Worker
 * run with one anyway, every request gets 503 not_configured and the cron
 * calls nobody. Negative cases first: each must refuse.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorResponse } from "@sdrr/shared";
import worker, { parseOrgId } from "../src/index.ts";
import { PLACEHOLDER, envProblems, wranglerPlaceholders } from "../src/config-check.ts";
import type { Env } from "../src/env.ts";
import { MemoryR2, SqliteD1 } from "./helpers/d1.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { APP_ID, pkcs8Pem, rsaKeyPair } from "./helpers/world.ts";

const BROKER = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOML = readFileSync(join(BROKER, "wrangler.toml"), "utf8");
/** The [vars] of the committed wrangler.toml, as the Worker would get them. */
const committedVars = Object.fromEntries([...TOML.matchAll(/^([A-Z_]+) = "([^"]*)"/gm)].map((m) => [m[1]!, m[2]!]));

/** The committed file with every placeholder filled in, as the step 4.1 PR would. */
const filled = TOML.replace(/"REPLACE_WITH_[A-Z0-9_]+"/g, (m) => (m.includes("D1") ? '"0b3a9c7e-1f2d-4e5a-9b8c-7d6e5f4a3b2c"' : '"123456"'));

test("the committed wrangler.toml: only the App, installation, client and D1 ids are still placeholders; the org id is filled in", () => {
  assert.deepEqual(wranglerPlaceholders(TOML).sort(), ["GITHUB_APP_ID", "GITHUB_CLIENT_ID", "GITHUB_INSTALLATION_ID", "database_id"]);
  // Saturday-Drive's public org id (`gh api /orgs/Saturday-Drive --jq .id`), so /capacity can check repository_owner_id.
  assert.equal(committedVars.GITHUB_ORG_ID, "67600703");
  assert.equal(parseOrgId(committedVars.GITHUB_ORG_ID), 67600703);
  // wrangler runs the check before it bundles.
  assert.match(TOML, /^\[build\]\ncommand = "node check-deploy\.ts"$/m);
  assert.deepEqual(wranglerPlaceholders(filled), []);
});

test("wranglerPlaceholders: a placeholder in a value refuses, in a comment it doesn't; an odd line still refuses (negative cases)", () => {
  assert.deepEqual(wranglerPlaceholders('A = "REPLACE_WITH_X"\n'), ["A"]);
  assert.deepEqual(wranglerPlaceholders('  database_id="xREPLACE_WITH_Yx" # note\n'), ["database_id"]);
  assert.deepEqual(wranglerPlaceholders('[[d1]]\nfoo = ["REPLACE_WITH_A"]\n'), ["foo"]);
  assert.deepEqual(wranglerPlaceholders('crons = "x"\n"REPLACE_WITH_Q"\n'), ["line 2"], "no key: still caught");
  assert.deepEqual(wranglerPlaceholders('A = "1"   # was REPLACE_WITH_A\n# REPLACE_WITH_B\n'), [], "comments don't count");
  assert.deepEqual(wranglerPlaceholders('A = "has # hash REPLACE_WITH_A"\n'), ["A"], "a # inside a string isn't a comment");
});

test("check-deploy.ts: exits 1 on the committed file (naming each setting), 0 on a filled one", () => {
  const run = (...a: string[]) => spawnSync(process.execPath, [join(BROKER, "check-deploy.ts"), ...a], { encoding: "utf8" });
  const bad = run();
  assert.equal(bad.status, 1, bad.stderr);
  for (const k of ["GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "GITHUB_CLIENT_ID", "database_id"]) assert.match(bad.stderr, new RegExp(`refusing to deploy.*${k}`), k);
  const dir = mkdtempSync(join(tmpdir(), "sdrr-deploy-"));
  try {
    writeFileSync(join(dir, "wrangler.toml"), filled);
    const good = run(join(dir, "wrangler.toml"));
    assert.equal(good.status, 0, good.stderr);
    assert.match(good.stdout, /no placeholders/);
    const missing = run(join(dir, "nope.toml"));
    assert.equal(missing.status, 1, "an unreadable file is a refusal, not a pass");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function goodEnv(): Promise<{ env: Env; gh: FakeGitHub }> {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  return {
    gh,
    env: {
      DB: new SqliteD1(), LOGS: new MemoryR2(), GITHUB_APP_ID: APP_ID, GITHUB_INSTALLATION_ID: "99",
      GITHUB_CLIENT_ID: "Iv1.abc", GITHUB_ORG_ID: "67600703", GITHUB_APP_PRIVATE_KEY: await pkcs8Pem(kp.privateKey),
    },
  };
}

test("envProblems: a placeholder in any var, or a missing required value, is a problem; names only, never values (negative cases)", async () => {
  const { env } = await goodEnv();
  const rec = env as unknown as Record<string, unknown>;
  assert.deepEqual(envProblems(rec), []);
  // The committed vars as they are now: every placeholder is named.
  const p = envProblems({ ...rec, ...committedVars });
  for (const k of ["GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "GITHUB_CLIENT_ID"]) assert.ok(p.some((x) => x.startsWith(`${k} is still`)), k);
  assert.ok(!p.some((x) => x.startsWith("GITHUB_ORG_ID")), "the org id is filled in");
  // Optional vars count too, and missing required ones.
  assert.deepEqual(envProblems({ ...rec, ALERT_WEBHOOK_URL: `https://hooks.example/${PLACEHOLDER}URL` }), ["ALERT_WEBHOOK_URL is still a REPLACE_WITH_... placeholder"]);
  assert.deepEqual(envProblems({ ...rec, GITHUB_APP_PRIVATE_KEY: "" }), ["GITHUB_APP_PRIVATE_KEY is not set"]);
  assert.deepEqual(envProblems({ ...rec, GITHUB_CLIENT_ID: undefined }), ["GITHUB_CLIENT_ID is not set"]);
  const secretish = `not-a-real-key-${PLACEHOLDER}secretstuff`;
  assert.ok(!envProblems({ ...rec, GITHUB_APP_PRIVATE_KEY: secretish }).join(" ").includes("secretstuff"), "never echoes a value");
});

test("Worker: with a placeholder, every request is 503 not_configured and the cron calls nobody (fail closed)", async (t) => {
  const { env, gh } = await goodEnv();
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((i: string | URL | Request, init?: RequestInit) => gh.fetch(String(i instanceof Request ? i.url : i), init)) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const bad: Env = { ...env, GITHUB_APP_ID: "REPLACE_WITH_APP_ID" };
  for (const [method, path] of [["GET", "/health"], ["POST", "/jit"], ["POST", "/enroll/start"], ["GET", "/client-id"]] as const) {
    const r = await worker.fetch(new Request(`https://broker.test${path}`, { method }), bad);
    assert.equal(r.status, 503, path);
    const e = errorResponse(await r.json());
    assert.ok(e.ok && e.value.error === "not_configured", path);
    assert.ok(e.ok && /GITHUB_APP_ID is still/.test(e.value.message), path);
  }
  let waited = false;
  await worker.scheduled({ scheduledTime: 0, cron: "*/5 * * * *" }, bad, { waitUntil: () => { waited = true; } });
  assert.equal(waited, false, "no cron work at all");
  assert.deepEqual(gh.calls, [], "nothing asked of GitHub");
  // The same env, configured: the router answers (404 for an unknown path), the cron runs.
  assert.equal((await worker.fetch(new Request("https://broker.test/nope"), env)).status, 404);
  let ran: Promise<unknown> | null = null;
  await worker.scheduled({ scheduledTime: 0, cron: "*/5 * * * *" }, env, { waitUntil: (p) => { ran = p; } });
  assert.ok(ran);
  await ran;
});
