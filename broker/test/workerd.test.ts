/**
 * The broker in the real Workers runtime (workerd, via miniflare): one
 * request per endpoint, the cron, local D1 + R2, and every outbound fetch
 * routed to the same FakeGitHub the unit tests use.
 *
 * The Worker is loaded from the actual TypeScript sources: types are
 * stripped with Node's built-in module.stripTypeScriptTypes (no bundler
 * dependency) and `@sdrr/shared` is rewritten to its relative path. Only
 * the JSON config imports are replaced: runner-group.json with an inline
 * copy that has a group id (the committed file has `group_id: null`, which
 * keeps the rack paused), rack.json with a published test rack config (the
 * committed one is `rack_config_version: 0`, which mints nothing).
 *
 * Redirects: workerd rejects `redirect: "error"` outright, so this suite is
 * also what proves the broker's fetches work there. A redirected GitHub
 * call must come back as an error without the redirect target ever being
 * requested.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripTypeScriptTypes } from "node:module";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { Miniflare } from "miniflare";
import { clientIdResponse, generateMachineKey, rackConfigHash, signRequest, capacityResponse, enrollStartResponse, jitResponse, machinesResponse, revokeResponse, heartbeatResponse, logsResponse } from "@sdrr/shared";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { APP_ID, ORG_ID, FACTS, TEST_AGENT_VERSION, TEST_COMMIT, TEST_RACK, TEST_RISK_NOTE, mintJwt, oidcSigningKey, pkcs8Pem, proofFor, rsaKeyPair } from "./helpers/world.ts";
import { OIDC_ISSUER } from "../src/oidc.ts";

const BROKER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(BROKER, "..");
const SHARED = join(REPO, "packages", "shared", "src");

/** The broker + shared sources as workerd ES modules. */
function workerModules(): Array<{ type: "ESModule"; path: string; contents: string }> {
  // The first module is the Worker's entry point: index.ts.
  const files = [
    join(BROKER, "src", "index.ts"),
    ...readdirSync(join(BROKER, "src")).filter((f) => f.endsWith(".ts") && f !== "index.ts").map((f) => join(BROKER, "src", f)),
    ...readdirSync(SHARED).filter((f) => f.endsWith(".ts")).map((f) => join(SHARED, f)),
  ];
  const cfg = JSON.parse(readFileSync(join(REPO, "config", "runner-group.json"), "utf8"));
  return files.map((file) => {
    let code = stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip" });
    const toShared = relative(dirname(file), join(SHARED, "index.ts")).replace(/\\/g, "/");
    code = code.replace(/from "@sdrr\/shared"/g, `from "${toShared.startsWith(".") ? toShared : "./" + toShared}"`);
    code = code.replace(/import runnerGroupJson from "[^"]+" with \{ type: "json" \};/,
      `const runnerGroupJson = ${JSON.stringify({ ...cfg, group_id: 7, restricted_workflows: false, workflow_restriction_risk: TEST_RISK_NOTE })};`);
    code = code.replace(/import rackJson from "[^"]+" with \{ type: "json" \};/, `const rackJson = ${JSON.stringify(TEST_RACK)};`);
    return { type: "ESModule" as const, path: file, contents: code };
  });
}

/** D1 schema: every migration file in order, one statement at a time. */
function migrationStatements(): string[] {
  const files = readdirSync(join(BROKER, "migrations")).filter((f) => f.endsWith(".sql")).sort();
  const sql = files.map((f) => readFileSync(join(BROKER, "migrations", f), "utf8")).join("\n")
    .split("\n").map((l) => l.replace(/--.*$/, "")).join("\n");
  return sql.split(";").map((s) => s.trim()).filter(Boolean);
}

let mf: Miniflare;
let gh: FakeGitHub;
const hooks: string[] = [];
const outboundHosts: string[] = [];

before(async () => {
  const app = await rsaKeyPair();
  gh = new FakeGitHub(app.publicKey, APP_ID);
  // The live group serves exactly the committed file's repos, so this follows
  // config/runner-group.json (nf-four only since 2026-11-30) instead of a fixed list.
  const committed = JSON.parse(readFileSync(join(REPO, "config", "runner-group.json"), "utf8")) as { repositories: string[] };
  gh.groupRepos = committed.repositories.map((full_name) => ({ full_name, private: true }));
  gh.jwks = [{ ...(await oidcSigningKey()).jwk, kid: "k1", alg: "RS256", use: "sig" }];
  gh.users.set("tok-member", { login: "alice", member: true, admin: false });
  gh.users.set("tok-admin", { login: "nico", member: true, admin: true });
  mf = new Miniflare({
    modules: workerModules(),
    modulesRoot: REPO,
    // The same date production deploys with (wrangler.toml), so this tests the runtime behaviour we ship.
    compatibilityDate: /^compatibility_date = "([\d-]+)"/m.exec(readFileSync(join(BROKER, "wrangler.toml"), "utf8"))![1]!,
    d1Databases: ["DB"],
    r2Buckets: ["LOGS"],
    bindings: {
      GITHUB_APP_ID: APP_ID, GITHUB_INSTALLATION_ID: "99", GITHUB_CLIENT_ID: "Iv1.workerd", GITHUB_ORG_ID: String(ORG_ID),
      CAPACITY_AUDIENCE: "sdrr-broker", MAX_RACK_RUNNERS: "50", GITHUB_APP_PRIVATE_KEY: await pkcs8Pem(app.privateKey),
      ALERT_WEBHOOK_URL: "https://hooks.test/alert",
    },
    // Every outbound fetch the Worker makes lands here. workerd has already
    // applied the redirect mode: with "manual", a 3xx comes back to the
    // Worker and nothing else is requested.
    outboundService: async (req: Request) => {
      const url = new URL(req.url);
      outboundHosts.push(url.host);
      if (url.host === "hooks.test") { hooks.push(await req.text()); return new Response("ok"); }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.text();
      return await gh.fetch(req.url, { method: req.method, headers: req.headers, ...(body !== undefined ? { body } : {}), redirect: "manual" });
    },
  });
  const db = await mf.getD1Database("DB");
  await db.batch(migrationStatements().map((s) => db.prepare(s)));
});

after(async () => { await mf?.dispose(); });

const ORIGIN = "https://broker.test";
async function call(method: string, path: string, opts: { body?: string; headers?: Record<string, string> } = {}) {
  return await mf.dispatchFetch(ORIGIN + path, { method, headers: { "cf-connecting-ip": "198.51.100.4", ...(opts.headers ?? {}) }, ...(opts.body !== undefined ? { body: opts.body } : {}) });
}
async function signed(m: { id: string; key: { privateKey: string } }, method: string, path: string, body: unknown) {
  const text = JSON.stringify(body);
  const headers = await signRequest({ machineId: m.id, privateKey: m.key.privateKey, method, path, body: text });
  return await call(method, path, { body: text, headers });
}

test("workerd: every endpoint and the cron, end to end", async () => {
  // enroll/start + finish
  const key = await generateMachineKey();
  const s = await call("POST", "/enroll/start", { body: JSON.stringify({ public_key: key.publicKey, facts: FACTS, runtime: "gvisor" }) });
  assert.equal(s.status, 201, await s.clone().text());
  const start = enrollStartResponse(await s.json());
  assert.ok(start.ok);
  if (!start.ok) return;
  const m = { id: start.value.machine_id, key };
  const f = await call("POST", "/enroll/finish", {
    body: JSON.stringify({ enrollment_id: start.value.enrollment_id, proof: await proofFor(key, start.value.enrollment_id) }),
    headers: { authorization: "Bearer tok-member" },
  });
  assert.equal(f.status, 201, (await f.clone().text()) + " violations: " + JSON.stringify(gh.violations));

  // approve, then the cron (watchdog verdict)
  assert.equal((await call("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-admin" } })).status, 200);
  // miniflare's types don't declare scheduled() on the worker handle; the runtime has it.
  const worker = (await mf.getWorker()) as unknown as { scheduled(o: { cron: string }): Promise<unknown> };
  await worker.scheduled({ cron: "*/5 * * * *" });

  // /client-id (for sdrr rack's device flow)
  const cid = await call("GET", "/client-id");
  assert.equal(cid.status, 200);
  assert.ok(clientIdResponse(await cid.json()).ok);

  // An agent from before the version check: no versions in its heartbeat, so /jit says outdated.
  const old = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base", "node"] };
  assert.equal((await signed(m, "POST", "/heartbeat", old)).status, 200);
  const o = await signed(m, "POST", "/jit", { slot: 0 });
  assert.equal(o.status, 409);
  assert.equal(((await o.json()) as { error: string }).error, "outdated");
  // The current agent's heartbeat (the bundled rack config's hash), then /jit.
  const current = { ...old, agent_version: TEST_AGENT_VERSION, agent_commit: TEST_COMMIT, rack_config_hash: await rackConfigHash(TEST_RACK) };
  assert.equal((await signed(m, "POST", "/heartbeat", current)).status, 200);

  // /jit
  const j = await signed(m, "POST", "/jit", { slot: 0 });
  assert.equal(j.status, 201, await j.clone().text());
  const jit = jitResponse(await j.json());
  assert.ok(jit.ok);
  if (!jit.ok) return;
  assert.equal(jit.value.runner_name, `sdrr-${m.id}-0-1`);

  // /heartbeat
  const hb = await signed(m, "POST", "/heartbeat", current);
  assert.equal(hb.status, 200);
  assert.ok(heartbeatResponse(await hb.json()).ok);

  // /logs + admin read
  const gz = new Uint8Array(gzipSync(Buffer.from("Runner_1.log\nBearer " + "Z".repeat(40) + "\n")));
  const up = await signed(m, "POST", "/logs", { runner_name: jit.value.runner_name, content_base64: Buffer.from(gz).toString("base64"), sha256: createHash("sha256").update(gz).digest("hex") });
  assert.equal(up.status, 201, await up.clone().text());
  assert.ok(logsResponse(await up.json()).ok);
  const read = await call("GET", `/logs/${jit.value.runner_name}`, { headers: { authorization: "Bearer tok-admin" } });
  assert.equal(read.status, 200);
  const { gunzipSync } = await import("node:zlib");
  assert.ok(!gunzipSync(Buffer.from(await read.arrayBuffer())).toString().includes("Z".repeat(20)), "redacted in workerd too");

  // /machines and /health
  const list = await call("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(list.status, 200);
  const listed = machinesResponse(await list.json());
  assert.ok(listed.ok && listed.value.machines[0]?.rack_config === "current" && listed.value.machines[0]?.agent_version === TEST_AGENT_VERSION);
  assert.equal((await call("GET", "/health", { headers: { authorization: "Bearer tok-member" } })).status, 200);

  // /capacity with an Actions OIDC token (JWKS fetched through workerd)
  for (const r of gh.runners.values()) { r.status = "online"; r.busy = false; }
  const token = await mintJwt({ alg: "RS256", kid: "k1" }, {
    iss: OIDC_ISSUER, aud: "sdrr-broker", repository_owner: "Saturday-Drive", repository_owner_id: String(ORG_ID),
    repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted", exp: Math.floor(Date.now() / 1000) + 300,
  });
  const cap = await call("GET", "/capacity?labels=self-hosted,sd-rack,img-node", { headers: { authorization: `Bearer ${token}` } });
  assert.equal(cap.status, 200, await cap.clone().text());
  const capv = capacityResponse(await cap.json());
  assert.ok(capv.ok && capv.value.idle === 1);

  // revoke
  const rv = await signed(m, "POST", `/machines/${m.id}/revoke`, { reason: "done" });
  assert.equal(rv.status, 200);
  assert.ok(revokeResponse(await rv.json()).ok);

  // unknown route
  assert.equal((await call("GET", "/nope")).status, 404);

  assert.ok(hooks.some((h) => h.includes("waiting for approval")), "alert webhook reached through workerd");
  assert.deepEqual(gh.violations, [], "every outbound call was allowed and used redirect: manual");
});

test("workerd: a redirected GitHub call is an error and the redirect target is never fetched", async () => {
  // GET /user (the person-token lookup): never cached, so the call really goes out.
  // (/capacity would be answered from the per-isolate runner-list cache the first test filled, #40 P3.)
  gh.redirectPaths.add("/user");
  const before = outboundHosts.length;
  const r = await call("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  gh.redirectPaths.clear();
  assert.equal(r.status, 500);
  assert.deepEqual(await r.json(), { error: "internal", message: "internal error" });
  const hosts = outboundHosts.slice(before);
  assert.ok(hosts.includes("api.github.com"));
  assert.ok(!hosts.includes("evil.example"), "the Location target was never requested");
});
