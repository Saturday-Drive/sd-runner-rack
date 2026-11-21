/**
 * Fixes from the PR #4 security review. Each test is named after its
 * finding; the mutation script (scratchpad m3-mutants.sh) shows each one
 * fails when its fix is removed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { generateMachineKey } from "@sdrr/shared";
import { OIDC_ISSUER, JwksCache, verifyActionsToken } from "../src/oidc.ts";
import { CARRY, LogTooLarge, MAX_DECOMPRESSED_BYTES, Redactor, processLog } from "../src/logs.ts";
import { GitHubError } from "../src/github.ts";
import { clientKey } from "../src/http.ts";
import { compareGroup } from "../src/watchdog.ts";
import { parseOrgId } from "../src/index.ts";
import { World, mintJwt, oidcSigningKey, FACTS, CONFIG } from "./helpers/world.ts";

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const logBody = (runner: string, text = "diag\n") => {
  const gz = new Uint8Array(gzipSync(Buffer.from(text)));
  return { runner_name: runner, content_base64: b64(gz), sha256: sha(gz) };
};
const HB = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] };

// ---------------------------------------------------------------- 1. /logs gating and write order

test("1: a pending machine can't upload logs", async () => {
  const w = await World.create();
  const m = await w.enroll(); // pending
  assert.equal((await w.signed(m, "POST", "/logs", logBody(`sdrr-${m.id}-0-1`))).status, 403);
  assert.equal([...w.r2.objects.keys()].filter((k) => k.startsWith("logs/")).length, 0);
});

test("1: the status check holds on its own (a pending machine with a JIT row still can't upload)", async () => {
  const w = await World.create();
  const m = await w.enroll(); // pending
  const name = `sdrr-${m.id}-0-1`;
  // Break the outer layer on purpose: a JIT row a pending machine should never have.
  await w.store.reserveSlot(name, m.id, 0, new Date(w.nowMs).toISOString());
  await w.store.setRunnerId(name, 1);
  assert.equal((await w.signed(m, "POST", "/logs", logBody(name))).status, 403);
});

test("1: the name check holds on its own (a JIT row under this machine for another machine's name)", async () => {
  const w = await World.create();
  await w.tick();
  const a = await w.approved();
  const b = await w.approved("tok-bob");
  const foreign = `sdrr-${b.id}-0-1`;
  await w.store.reserveSlot(foreign, a.id, 0, new Date(w.nowMs).toISOString());
  await w.store.setRunnerId(foreign, 1);
  assert.equal((await w.signed(a, "POST", "/logs", logBody(foreign))).status, 403);
});

test("1: logs only for a runner the broker minted for that machine", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  assert.equal((await w.signed(m, "POST", "/logs", logBody(`sdrr-${m.id}-0-7`))).status, 403, "a well-formed name it never got");
  const minted = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  assert.equal((await w.signed(m, "POST", "/logs", logBody(minted))).status, 201);
});

test("1: two concurrent uploads for one runner: one wins, the object is written once", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const minted = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  let puts = 0;
  const realPut = w.r2.put.bind(w.r2);
  w.r2.put = async (k, v, o) => { if (k.startsWith("logs/")) puts++; await new Promise((r) => setTimeout(r, 20)); return await realPut(k, v, o); };
  const [a, b] = await Promise.all([w.signed(m, "POST", "/logs", logBody(minted, "first\n")), w.signed(m, "POST", "/logs", logBody(minted, "second\n"))]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  assert.equal(puts, 1, "only the reservation holder wrote the log object");
});

test("1: a failed R2 write releases the reservation (a retry can succeed)", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const minted = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  const realPut = w.r2.put.bind(w.r2);
  w.r2.put = async () => { throw new Error("R2 down"); };
  assert.equal((await w.signed(m, "POST", "/logs", logBody(minted))).status, 502);
  assert.equal(await w.store.getLog(minted), null);
  w.r2.put = realPut;
  assert.equal((await w.signed(m, "POST", "/logs", logBody(minted))).status, 201);
});

// ---------------------------------------------------------------- 2. /capacity limits

test("2: an unknown kid forces at most one JWKS refresh per minute", async () => {
  const keys = [{ ...((await oidcSigningKey()).jwk as object), kid: "k1", alg: "RS256", kty: "RSA" }];
  let fetches = 0;
  const cache = new JwksCache(async () => { fetches++; return new Response(JSON.stringify({ keys }), { status: 200 }); });
  const NOW = 1_800_000_000;
  const unknown = await mintJwt({ alg: "RS256", kid: "rotated-away" }, { iss: OIDC_ISSUER, exp: NOW + 100 });
  const opts = { jwks: cache, audience: "sdrr-broker", orgId: 4242, allowedRepos: ["Saturday-Drive/nf-four"] };
  for (let i = 0; i < 20; i++) assert.equal((await verifyActionsToken(unknown, { ...opts, nowS: NOW + i })).ok, false);
  assert.equal(fetches, 2, "one initial fill + one forced refresh, not 21");
  await verifyActionsToken(unknown, { ...opts, nowS: NOW + 61 });
  assert.equal(fetches, 3, "another forced refresh allowed after 60 s");
});

test("2: /capacity rate-limits by client before verifying any token", async () => {
  const w = await World.create();
  const codes: number[] = [];
  for (let i = 0; i < 602; i++) codes.push((await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: "Bearer junk.junk.junk" } })).status);
  assert.equal(codes.filter((c) => c === 401).length, 600);
  assert.equal(codes.at(-1), 429);
  assert.equal(w.gh.jwksFetches <= 2, true, "junk tokens don't hammer the JWKS endpoint");
});

test("2: a token from another org id (same name) is refused; no configured org id: /capacity refuses", async () => {
  const w = await World.create();
  await w.tick();
  const t = await mintJwt({ alg: "RS256", kid: "k1" }, { iss: OIDC_ISSUER, aud: "sdrr-broker", repository_owner_id: "999", exp: Math.floor(w.nowMs / 1000) + 100,
    repository_owner: "Saturday-Drive", repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted" });
  assert.equal((await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${t}` } })).status, 401);
  const unconf = await World.create();
  unconf.deps.settings.orgId = null;
  assert.equal((await unconf.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${t}` } })).status, 503);
});

test("2/notes: the dedicated audience: a token for the default org audience is refused", async () => {
  const w = await World.create();
  await w.tick();
  const t = await mintJwt({ alg: "RS256", kid: "k1" }, { iss: OIDC_ISSUER, aud: "https://github.com/Saturday-Drive", repository_owner_id: "4242",
    exp: Math.floor(w.nowMs / 1000) + 100, repository_owner: "Saturday-Drive", repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted" });
  assert.equal((await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${t}` } })).status, 401);
});

// ---------------------------------------------------------------- 3. redirects and alert failures

test("3: GitHub redirects are never followed and are errors", async () => {
  const w = await World.create();
  w.gh.redirectPaths.add("/orgs/Saturday-Drive/actions/runners");
  await assert.rejects(w.deps.github.listRunners(), (e: Error) => e instanceof GitHubError && e.status === 302);
  assert.ok(!w.gh.calls.some((c) => c.includes("evil.example")));
  assert.deepEqual(w.gh.violations, [], "every fetch used redirect: manual");
});

test("3: the raw GitHub call itself turns any 3xx into an error", async () => {
  const w = await World.create();
  w.gh.redirectPaths.add("/user");
  const client = w.deps.users as unknown as { call(m: string, p: string, c: string, b?: unknown, t?: string): Promise<Response> };
  await assert.rejects(client.call("GET", "/user", "user", undefined, "tok-member"), (e: Error) => e instanceof GitHubError && e.status === 302);
});

test("3: a redirected JWKS fetch fails (not followed)", async () => {
  const w = await World.create();
  w.gh.redirectPaths.add("/.well-known/jwks");
  await assert.rejects(w.deps.jwks.get(1_800_000_000));
});

test("3: a failed alert is audited and shown on /health", async () => {
  const w = await World.create();
  w.alerts.fail = true;
  w.gh.group.allows_public_repositories = true;
  await w.tick(); // drift → alert → fails
  assert.ok((await w.store.auditLog()).some((e) => e.event === "alert.failed"));
  const h = await w.req("GET", "/health", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(h.status, 200);
  const j = (await h.json()) as { alerts: { failures: number; last_failure_at: string | null }; minting: { allowed: boolean } };
  assert.equal(j.alerts.failures, 1);
  assert.ok(j.alerts.last_failure_at);
  assert.equal(j.minting.allowed, false);
  assert.equal((await w.req("GET", "/health")).status, 401);
});

// ---------------------------------------------------------------- 4. bounded log processing

test("4: a gzip bomb (small upload, decompresses past 16 MiB) is a 413", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const minted = ((await (await w.signed(m, "POST", "/jit", { slot: 0 })).json()) as { runner_name: string }).runner_name;
  const bomb = new Uint8Array(gzipSync(Buffer.alloc(MAX_DECOMPRESSED_BYTES + 64 * 1024)));
  assert.ok(bomb.byteLength < 100 * 1024, "the upload itself is small");
  const r = await w.signed(m, "POST", "/logs", { runner_name: minted, content_base64: b64(bomb), sha256: sha(bomb) });
  assert.equal(r.status, 413);
  assert.equal([...w.r2.objects.keys()].filter((k) => k.startsWith("logs/")).length, 0);
});

test("4: processing holds a bounded window, never the whole decompressed log", async () => {
  const big = Buffer.alloc(12 * 1024 * 1024, "a"); // 12 MiB, under the cap
  const gz = new Uint8Array(gzipSync(big));
  const r = await processLog(b64(gz), sha(gz));
  assert.ok(r.peak <= CARRY + 1024 * 1024, `peak ${r.peak} chars held`);
  await assert.rejects(processLog(b64(new Uint8Array(gzipSync(Buffer.alloc(MAX_DECOMPRESSED_BYTES + 1)))), sha(new Uint8Array(gzipSync(Buffer.alloc(MAX_DECOMPRESSED_BYTES + 1))))), LogTooLarge);
});

test("4: a token split across chunk boundaries is redacted whole", () => {
  const token = "gh" + "s_" + "Q".repeat(40);
  const filler = "x".repeat(CARRY + 10);
  for (let cut = 1; cut < token.length; cut += 7) {
    const text = `${filler}Authorization: Bearer ${token} done`;
    const at = filler.length + "Authorization: Bearer ".length + cut;
    const r = new Redactor();
    const out = Buffer.concat([r.push(Buffer.from(text.slice(0, at), "latin1")), r.push(Buffer.from(text.slice(at), "latin1")), r.end()]).toString("latin1");
    assert.equal(out.length, text.length);
    assert.ok(!out.includes("Q".repeat(8)), `cut at ${cut}: no part of the token survives`);
    assert.ok(out.endsWith(" done"));
  }
});

// ---------------------------------------------------------------- 5. /jit vs revoke

test("5: a machine revoked while GitHub creates its runner gets nothing, and the runner is deleted", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const real = w.deps.github.generateJitConfig.bind(w.deps.github);
  w.deps.github.generateJitConfig = async (name, group, labels) => {
    const out = await real(name, group, labels);
    await w.store.transition(m.id, ["approved"], "revoked", new Date(w.nowMs).toISOString()); // revoke lands mid-mint
    return out;
  };
  const r = await w.signed(m, "POST", "/jit", { slot: 0 });
  assert.equal(r.status, 403);
  assert.ok(!(await r.text()).includes("encoded_jit_config"));
  assert.equal(w.gh.runners.size, 0, "the runner made during the race is gone");
  assert.equal(await w.store.countOpenJit(), 0);
  assert.ok((await w.store.auditLog()).some((e) => e.event === "jit.revoked_during_mint"));
});

// ---------------------------------------------------------------- 6. observability off

test("6: Workers observability is disabled in wrangler.toml (fail safe)", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");
  const block = /\[observability\]\s*\n([^[]*)/.exec(toml)?.[1] ?? "";
  assert.match(block, /^\s*enabled\s*=\s*false\s*$/m);
});

// ---------------------------------------------------------------- notes

test("notes: reconcile deletes each runner on its own; one failure is audited, the rest still go", async () => {
  const w = await World.create();
  const a = w.gh.addRunner({ name: "sdrr-zzzzzzzzzz-0-1", status: "offline", busy: false, labels: [] });
  const b = w.gh.addRunner({ name: "sdrr-zzzzzzzzzz-0-2", status: "offline", busy: false, labels: [] });
  const c = w.gh.addRunner({ name: "sdrr-zzzzzzzzzz-0-3", status: "offline", busy: false, labels: [] });
  w.gh.failDeletes.add(a.id);
  const r = await w.tick();
  assert.deepEqual(r.errors, []);
  assert.ok(w.gh.runners.has(a.id) && !w.gh.runners.has(b.id) && !w.gh.runners.has(c.id));
  assert.ok((await w.store.auditLog()).some((e) => e.event === "runner.delete_failed"));
});

test("notes: runtime must be gvisor, kata-qemu or kata-clh (never runc)", async () => {
  const w = await World.create();
  for (const runtime of ["runc", "docker", "none"]) {
    const k = await generateMachineKey();
    assert.equal((await w.req("POST", "/enroll/start", { body: { public_key: k.publicKey, facts: FACTS, runtime } })).status, 400, runtime);
  }
  for (const runtime of ["gvisor", "kata-qemu", "kata-clh"]) {
    const k = await generateMachineKey();
    assert.equal((await w.req("POST", "/enroll/start", { body: { public_key: k.publicKey, facts: FACTS, runtime } })).status, 201, runtime);
  }
});

test("notes: enroll start and finish have separate counters", async () => {
  const w = await World.create();
  // Use up the finish counter (30/hour) with junk enrollment ids …
  const junk = { enrollment_id: "x".repeat(32), proof: "A".repeat(86) };
  const codes: number[] = [];
  for (let i = 0; i < 31; i++) codes.push((await w.req("POST", "/enroll/finish", { body: junk, headers: { authorization: "Bearer tok-member" } })).status);
  assert.equal(codes.at(-1), 429);
  // … and starting an enrollment from the same address still works.
  const k = await generateMachineKey();
  assert.equal((await w.req("POST", "/enroll/start", { body: { public_key: k.publicKey, facts: FACTS, runtime: "gvisor" } })).status, 201);
});

test("notes: IPv6 clients are rate-limited by /64; IPv4 by address", () => {
  const k = (ip: string) => clientKey(new Request("https://x/", { headers: { "cf-connecting-ip": ip } }));
  assert.equal(k("2001:db8:1:2:aaaa::1"), k("2001:db8:1:2:ffff:ffff:ffff:ffff"));
  assert.equal(k("2001:db8:1:2::1"), "2001:0db8:0001:0002::/64");
  assert.notEqual(k("2001:db8:1:2::1"), k("2001:db8:1:3::1"));
  assert.equal(k("::ffff:203.0.113.7"), "0000:0000:0000:0000::/64");
  assert.equal(k("203.0.113.7"), "203.0.113.7");
  assert.equal(k("not-an-ip"), "unknown");
  assert.equal(k("1:2:3:4:5:6:7:8:9"), "unknown");
  assert.equal(k("2001:db8::1::2"), "unknown");
});

test("notes: the cron purges old rate-limit rows, stale pending machines and old enrollments", async () => {
  const w = await World.create();
  const m = await w.enroll(); // pending
  await w.store.rateHit("old", 5, 3600_000, w.nowMs - 5 * 3600_000);
  w.advance(8 * 24 * 3600_000);
  await w.tick();
  assert.equal((await w.store.getMachine(m.id))?.status, "revoked");
  assert.ok((await w.store.auditLog()).some((e) => e.event === "machine.expired"));
  assert.equal((w.db.raw.prepare("SELECT count(*) AS n FROM rate_limits WHERE key = 'old'").get() as { n: number }).n, 0);
  assert.equal((w.db.raw.prepare("SELECT count(*) AS n FROM enrollments").get() as { n: number }).n, 0);
});

test("notes: a machine whose owner left the org gets no JIT, is flagged, and a heartbeat can't clear it; checked at most daily", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved("tok-bob");
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 201);
  const lookups = w.gh.memberLookups;
  for (const r of w.gh.runners.values()) w.gh.runners.delete(r.id);
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 201);
  assert.equal(w.gh.memberLookups, lookups, "cached within a day");

  w.gh.users.get("tok-bob")!.member = false; // bob left Saturday-Drive
  w.advance(25 * 3600_000);
  await w.tick();
  for (const r of w.gh.runners.values()) w.gh.runners.delete(r.id);
  const mints = w.gh.calls.filter((c) => c.includes("generate-jitconfig")).length;
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 403);
  assert.equal(w.gh.calls.filter((c) => c.includes("generate-jitconfig")).length, mints, "refused before any runner is created");
  assert.ok((await w.store.getMachine(m.id))?.owner_left_at);
  assert.equal((await w.store.getMachine(m.id))?.status, "unhealthy");
  assert.ok(w.alerts.sent.some((s) => s.includes("no longer in Saturday-Drive")));
  await w.signed(m, "POST", "/heartbeat", HB);
  assert.equal((await w.store.getMachine(m.id))?.status, "unhealthy", "a healthy heartbeat doesn't bring it back");
  w.gh.users.get("tok-bob")!.member = true;
  w.advance(25 * 3600_000);
  await w.tick();
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 403, "flag is permanent: re-enroll");
});

test("notes: the watchdog compares workflow restrictions when config/runner-group.json lists them", async () => {
  const wf = ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"];
  const g = { id: 7, name: "sd-runner-rack", visibility: "selected", allows_public_repositories: false, restricted_to_workflows: true, selected_workflows: wf };
  const repos = [{ full_name: "Saturday-Drive/nf-four", private: true }, { full_name: "Saturday-Drive/ninja-forms", private: true }];
  const { workflow_restriction_risk: _risk, ...unrestricted } = CONFIG;
  const WFC = { ...unrestricted, restricted_workflows: wf };
  assert.deepEqual(compareGroup(WFC, g, repos), []);
  assert.ok(compareGroup(WFC, { ...g, restricted_to_workflows: false }, repos).some((p) => /not restricted/.test(p)));
  assert.ok(compareGroup(WFC, { ...g, selected_workflows: [...wf, "Saturday-Drive/nf-four/.github/workflows/deploy.yml@refs/heads/main"] }, repos).some((p) => /unexpected selected workflow/.test(p)));
  assert.ok(compareGroup(WFC, { ...g, selected_workflows: [] }, repos).some((p) => /missing/.test(p)));
  // restricted_workflows: false (the accepted risk): an unrestricted group matches, a restricted one is drift (#40 S2).
  assert.deepEqual(compareGroup(CONFIG, { ...g, restricted_to_workflows: false, selected_workflows: [] }, repos), [], "false: an unrestricted group matches");
  assert.ok(compareGroup(CONFIG, g, repos).some((p) => /says restricted_workflows: false/.test(p)), "false: a restricted group is drift");

  const w = await World.create();
  w.deps.config = { ...w.deps.config, restricted_workflows: wf };
  assert.equal((await w.tick()).watchdog.ok, false, "the fake group isn't restricted: drift");
  w.gh.group.restricted_to_workflows = true;
  w.gh.group.selected_workflows = wf;
  assert.equal((await w.tick()).watchdog.ok, true);
});

test("notes: env parsing for the org id fails safe", () => {
  assert.equal(parseOrgId("4242"), 4242);
  for (const bad of [undefined, "", "abc", "-1", "0", "1e9"]) assert.equal(parseOrgId(bad), null, String(bad));
});
