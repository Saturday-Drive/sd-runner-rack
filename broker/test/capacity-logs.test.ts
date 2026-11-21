/** /capacity (hosted fallback), /logs (upload, redaction, admin read), keys.ts, alerts.ts. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync, gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { capacityResponse, logsResponse, generateMachineKey } from "@sdrr/shared";
import { OIDC_ISSUER } from "../src/oidc.ts";
import { LogRejected, MAX_DECOMPRESSED_BYTES, processLog, redact } from "../src/logs.ts";
import { isAcceptableMachineKey } from "@sdrr/shared";
import { WebhookAlerter } from "../src/alerts.ts";
import { RUNNERS_TTL_MS } from "../src/cache.ts";
import { FACTS, World, mintJwt } from "./helpers/world.ts";

const oidc = async (w: World, over: Record<string, unknown> = {}) => await mintJwt({ alg: "RS256", kid: "k1" }, {
  iss: OIDC_ISSUER, aud: "sdrr-broker", repository_owner_id: "4242", exp: Math.floor(w.nowMs / 1000) + 300, iat: Math.floor(w.nowMs / 1000) - 5,
  repository_owner: "Saturday-Drive", repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted", ...over,
});

test("capacity: counts idle online rack runners with every requested label; 0 while paused", async () => {
  const w = await World.create();
  const tok = await oidc(w);
  const get = async (labels: string, t = tok) => await w.req("GET", `/capacity?labels=${labels}`, { headers: { authorization: `Bearer ${t}` } });
  assert.equal(((await (await get("self-hosted,sd-rack")).json()) as { idle: number }).idle, 0, "no verdict yet: paused");
  await w.tick();
  w.gh.addRunner({ name: "sdrr-abcdefgh23-0-1", status: "online", busy: false, labels: ["self-hosted", "sd-rack", "linux", "x64", "img-node"] });
  w.gh.addRunner({ name: "sdrr-abcdefgh23-1-2", status: "online", busy: true, labels: ["self-hosted", "sd-rack", "linux", "x64", "img-node"] });
  w.gh.addRunner({ name: "sdrr-bbbbbbbbbb-0-1", status: "offline", busy: false, labels: ["self-hosted", "sd-rack", "linux", "x64", "img-node"] });
  w.gh.addRunner({ name: "someone-elses", status: "online", busy: false, labels: ["self-hosted", "sd-rack", "linux", "x64", "img-node"] });
  const r = await get("self-hosted,sd-rack,linux,x64,img-node");
  assert.equal(r.status, 200);
  const v = capacityResponse(await r.json());
  assert.ok(v.ok && v.value.idle === 1);
  assert.equal(((await (await get("self-hosted,img-php")).json()) as { idle: number }).idle, 0);
});

test("capacity: an img-wp-e2e request counts only runners of machines in the 8 GB class or above", async () => {
  const w = await World.create();
  const tok = await oidc(w);
  const idle = async (labels: string) => ((await (await w.req("GET", `/capacity?labels=${labels}`, { headers: { authorization: `Bearer ${tok}` } })).json()) as { idle: number }).idle;
  // Each step reads GitHub afresh: past the per-isolate runner-list cache (#40 P3, tested on its own below).
  const fresh = () => w.advance(RUNNERS_TTL_MS);
  await w.tick();
  const below = await w.enroll("tok-member", { ...FACTS, ram_gib: 6.6 });
  const at = await w.enroll("tok-bob", { ...FACTS, ram_gib: 7.1 });
  const e2e = ["self-hosted", "sd-rack", "linux", "x64", "img-wp-e2e"];
  // Runners as an older broker could have minted them: the below-floor machine's one carries img-wp-e2e.
  w.gh.addRunner({ name: `sdrr-${below.id}-0-1`, status: "online", busy: false, labels: e2e });
  w.gh.addRunner({ name: "sdrr-zzzzzzzzzz-0-1", status: "online", busy: false, labels: e2e }); // no such machine
  assert.equal(await idle("self-hosted,sd-rack,img-wp-e2e"), 0, "a below-floor machine's (or unknown machine's) runner is never rack capacity for E2E");
  fresh();
  assert.equal(await idle("self-hosted,sd-rack"), 2, "other requests count them as before");
  w.gh.addRunner({ name: `sdrr-${at.id}-0-1`, status: "online", busy: false, labels: e2e });
  fresh();
  assert.equal(await idle("self-hosted,sd-rack,img-wp-e2e"), 1, "the 8 GB class machine counts");
});

test("capacity: refuses self-hosted jobs, other orgs and repos, bad labels, no token", async () => {
  const w = await World.create();
  await w.tick();
  for (const over of [{ runner_environment: "self-hosted" }, { repository_owner: "Other" }, { repository: "Saturday-Drive/not-in-rack" }]) {
    assert.equal((await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${await oidc(w, over)}` } })).status, 401, JSON.stringify(over));
  }
  assert.equal((await w.req("GET", "/capacity?labels=sd-rack")).status, 401);
  assert.equal((await w.req("GET", "/capacity", { headers: { authorization: `Bearer ${await oidc(w)}` } })).status, 400);
  assert.equal((await w.req("GET", "/capacity?labels=Bad%20Label", { headers: { authorization: `Bearer ${await oidc(w)}` } })).status, 400);
});

// Fake tokens are built at runtime so this file never contains a real-looking one.
const FAKE_GH = "gh" + "s_" + "Z9y8X7w6".repeat(5);
const FAKE_JWT = "eyJ" + "hbGciOiJSUzI1NiJ9" + ".eyJ" + "zdWIiOiJyZXBvOngifQ" + ".abcdefghijklmnop";

test("redact: token-like strings become same-length stars; other bytes untouched", () => {
  const text = `ok line\nAuthorization: Bearer ${FAKE_GH}\nACTIONS_RUNTIME_TOKEN=${FAKE_JWT}\n"encoded_jit_config": "abcdefghijklmnopqrstuvwxyz0123"\nend`;
  const bytes = new Uint8Array(Buffer.from(text, "latin1"));
  const r = redact(bytes);
  const out = Buffer.from(r.bytes).toString("latin1");
  assert.equal(out.length, text.length);
  assert.ok(!out.includes(FAKE_GH) && !out.includes(FAKE_JWT) && !out.includes("abcdefghijklmnopqrstuvwxyz0123"));
  assert.ok(out.startsWith("ok line\n") && out.endsWith("end"));
  assert.ok(out.includes('"encoded_jit_config": "'), "the key name is kept, only the value is starred");
  assert.ok(r.redactions >= 3);
  assert.equal(redact(new Uint8Array(Buffer.from("nothing here"))).redactions, 0);
});

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("processLog: checks the hash, rejects bad gzip and gzip bombs, redacts again server side", async () => {
  const gz = new Uint8Array(gzipSync(Buffer.from(`Runner_1.log\ntoken ${FAKE_GH}\n`)));
  const r = await processLog(b64(gz), sha(gz));
  assert.ok(!gunzipSync(r.gz).toString().includes(FAKE_GH));
  assert.equal(r.redactions, 1);
  await assert.rejects(processLog(b64(gz), "0".repeat(64)), LogRejected);
  const junk = new Uint8Array([1, 2, 3, 4, 5]);
  await assert.rejects(processLog(b64(junk), sha(junk)), LogRejected);
  const bomb = new Uint8Array(gzipSync(Buffer.alloc(MAX_DECOMPRESSED_BYTES + 1024)));
  await assert.rejects(processLog(b64(bomb), sha(bomb)), (e: Error) => e instanceof LogRejected && /too large/.test(e.message));
});

test("/logs: a machine uploads only its own runners' logs, once; admins read them; 14-day expiry", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const other = await w.approved("tok-bob");
  const gz = new Uint8Array(gzipSync(Buffer.from("diag\n")));
  const body = (runner: string) => ({ runner_name: runner, content_base64: b64(gz), sha256: sha(gz) });
  // Logs are accepted only for runners the broker actually minted for this machine.
  const mine = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  assert.equal(mine, `sdrr-${m.id}-0-1`);
  const up = await w.signed(m, "POST", "/logs", body(mine));
  assert.equal(up.status, 201);
  const v = logsResponse(await up.json());
  assert.ok(v.ok && v.value.expires_at === new Date(w.nowMs + 14 * 24 * 3600_000).toISOString());
  assert.equal((await w.signed(m, "POST", "/logs", body(mine))).status, 409, "once per runner");
  assert.equal((await w.signed(m, "POST", "/logs", body(`sdrr-${other.id}-0-1`))).status, 403, "another machine's runner");
  for (const r of w.gh.runners.values()) w.gh.runners.delete(r.id); // the first job finished
  const second = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  assert.equal((await w.signed(m, "POST", "/logs", { ...body(second), sha256: "f".repeat(64) })).status, 400, "hash mismatch");
  const read = await w.req("GET", `/logs/${mine}`, { headers: { authorization: "Bearer tok-admin" } });
  assert.equal(read.status, 200);
  assert.equal(gunzipSync(Buffer.from(await read.arrayBuffer())).toString(), "diag\n");
  assert.equal((await w.req("GET", `/logs/${mine}`, { headers: { authorization: "Bearer tok-member" } })).status, 403);
  assert.equal((await w.req("GET", "/logs/sdrr-zzzzzzzzzz-0-1", { headers: { authorization: "Bearer tok-admin" } })).status, 404);
  assert.ok((await w.store.auditLog()).some((e) => e.event === "logs.read"));
});

test("keys: small-order and malformed Ed25519 keys are refused; a real key is accepted", async () => {
  const hex = (h: string) => Buffer.from(h, "hex").toString("base64url");
  for (const h of ["00".repeat(32), "01" + "00".repeat(31), "ec" + "ff".repeat(30) + "7f", "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"]) {
    assert.equal(await isAcceptableMachineKey(hex(h)), false, h);
  }
  assert.equal(await isAcceptableMachineKey("short"), false);
  assert.equal(await isAcceptableMachineKey((await generateMachineKey()).publicKey), true);
});

test("alerts: posted as {text} to an https webhook only, never following redirects; the result says what happened", async () => {
  const calls: Array<{ url: string; body: string; redirect: unknown }> = [];
  const f = async (url: string, init?: RequestInit) => { calls.push({ url, body: String(init?.body), redirect: init?.redirect }); return new Response("ok"); };
  assert.equal(await new WebhookAlerter("https://hooks.example/x", f).send("hello"), "sent");
  assert.deepEqual(JSON.parse(calls[0]!.body), { text: "[sd-runner-rack] hello" });
  assert.equal(calls[0]!.redirect, "manual");
  assert.equal(await new WebhookAlerter("http://insecure.example/x", f).send("no"), "not-configured");
  assert.equal(await new WebhookAlerter(undefined, f).send("no"), "not-configured");
  assert.equal(calls.length, 1);
  assert.equal(await new WebhookAlerter("https://hooks.example/x", async () => { throw new Error("down"); }).send("x"), "failed");
  assert.equal(await new WebhookAlerter("https://hooks.example/x", async () => new Response(null, { status: 302 })).send("x"), "failed", "a redirect isn't delivery");
  assert.equal(await new WebhookAlerter("https://hooks.example/x", async () => new Response("no", { status: 500 })).send("x"), "failed");
});
