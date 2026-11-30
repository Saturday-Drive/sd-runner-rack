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

/**
 * The same file with the four ids put back to placeholders, as it was before
 * step 4.1 (filled in 2026-11-30): the refusals are tested on this copy, since
 * the committed file is now the deployable one.
 */
const unfilled = TOML
  .replace(/^database_id = "[^"]*"/m, 'database_id = "REPLACE_WITH_D1_DATABASE_ID"')
  .replace(/^GITHUB_APP_ID = "[^"]*"/m, 'GITHUB_APP_ID = "REPLACE_WITH_APP_ID"')
  .replace(/^GITHUB_INSTALLATION_ID = "[^"]*"/m, 'GITHUB_INSTALLATION_ID = "REPLACE_WITH_INSTALLATION_ID"')
  .replace(/^GITHUB_CLIENT_ID = "[^"]*"/m, 'GITHUB_CLIENT_ID = "REPLACE_WITH_APP_CLIENT_ID"');
const unfilledVars = Object.fromEntries([...unfilled.matchAll(/^([A-Z_]+) = "([^"]*)"/gm)].map((m) => [m[1]!, m[2]!]));

test("the committed wrangler.toml: every id is filled in (step 4.1), and unfilled the same file names all four", () => {
  assert.deepEqual(wranglerPlaceholders(TOML), [], "the committed file is deployable");
  // The recorded ids (public values: docs/MANUAL-CHECKLIST.md steps 1, 2.1, 4.1).
  assert.equal(committedVars.GITHUB_APP_ID, "5875240");
  assert.equal(committedVars.GITHUB_INSTALLATION_ID, "187461667");
  assert.equal(committedVars.GITHUB_CLIENT_ID, "Iv23licUIpuFC0Ci4nYc");
  assert.match(TOML, /^database_id = "93129dea-3cbb-4822-9509-504bc8b609bc"/m);
  assert.deepEqual(wranglerPlaceholders(unfilled).sort(), ["GITHUB_APP_ID", "GITHUB_CLIENT_ID", "GITHUB_INSTALLATION_ID", "database_id"]);
  // Saturday-Drive's public org id (`gh api /orgs/Saturday-Drive --jq .id`), so /capacity can check repository_owner_id.
  assert.equal(committedVars.GITHUB_ORG_ID, "67600703");
  assert.equal(parseOrgId(committedVars.GITHUB_ORG_ID), 67600703);
  // wrangler runs the check before it bundles.
  assert.match(TOML, /^\[build\]\ncommand = "node check-deploy\.ts"$/m);
});

test("the committed wrangler.toml pins the Saturday Drive Cloudflare account and the broker's one custom domain", () => {
  // Top-level keys only count before the first [table]: after one, TOML would file them under it.
  const top = TOML.slice(0, TOML.search(/^\[/m));
  // A deploy can only land in the account holding the D1 database, the R2 bucket and the zone.
  assert.match(top, /^account_id = "40e25043b7ac55f86dd477f2033a1574"$/m);
  assert.equal((TOML.match(/^\s*account_id\s*=/gm) ?? []).length, 1, "one account_id, at the top level");
  // workers.dev stays off: the custom domain is the broker's only address.
  assert.match(top, /^workers_dev = false$/m);
  const routes = /^routes = \[\n([\s\S]*?)\n\]$/m.exec(top)?.[1] ?? "";
  assert.deepEqual(routes.split("\n").map((l) => l.trim()).filter(Boolean),
    ['{ pattern = "runners-broker.ninjaforms.com", custom_domain = true },'], "exactly one route, a custom domain");
  assert.equal((TOML.match(/^\s*routes?\s*=/gm) ?? []).length, 1, "no second route or zone route elsewhere");
});

test("wranglerPlaceholders: a placeholder in a value refuses, in a comment it doesn't; an odd line still refuses (negative cases)", () => {
  assert.deepEqual(wranglerPlaceholders('A = "REPLACE_WITH_X"\n'), ["A"]);
  assert.deepEqual(wranglerPlaceholders('  database_id="xREPLACE_WITH_Yx" # note\n'), ["database_id"]);
  assert.deepEqual(wranglerPlaceholders('[[d1]]\nfoo = ["REPLACE_WITH_A"]\n'), ["foo"]);
  assert.deepEqual(wranglerPlaceholders('crons = "x"\n"REPLACE_WITH_Q"\n'), ["line 2"], "no key: still caught");
  assert.deepEqual(wranglerPlaceholders('A = "1"   # was REPLACE_WITH_A\n# REPLACE_WITH_B\n'), [], "comments don't count");
  assert.deepEqual(wranglerPlaceholders('A = "has # hash REPLACE_WITH_A"\n'), ["A"], "a # inside a string isn't a comment");
});

test("check-deploy.ts: exits 0 on the committed (filled) file, 1 on an unfilled one (naming each setting)", () => {
  const run = (...a: string[]) => spawnSync(process.execPath, [join(BROKER, "check-deploy.ts"), ...a], { encoding: "utf8" });
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /no placeholders/);
  const dir = mkdtempSync(join(tmpdir(), "sdrr-deploy-"));
  try {
    writeFileSync(join(dir, "wrangler.toml"), unfilled);
    const bad = run(join(dir, "wrangler.toml"));
    assert.equal(bad.status, 1, bad.stderr);
    for (const k of ["GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "GITHUB_CLIENT_ID", "database_id"]) assert.match(bad.stderr, new RegExp(`refusing to deploy.*${k}`), k);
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
  // The committed vars are deployable: none of them is a problem.
  assert.deepEqual(envProblems({ ...rec, ...committedVars }), []);
  // Unfilled, every placeholder is named.
  const p = envProblems({ ...rec, ...unfilledVars });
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
