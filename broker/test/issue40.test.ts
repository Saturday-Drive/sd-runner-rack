/**
 * Issue #40 (whole-repo review), the broker findings. Each test here failed
 * before its fix (run against main at df463cf; see the PR):
 *
 *   S1  the installation token asks for Members read, and an ambiguous
 *       membership answer (403/404 from an under-scoped token, endpoints
 *       that disagree) never locks a machine out (markOwnerLeft)
 *   S2  the watchdog always compares the workflow restriction
 *       (restricted_workflows refs, or false as an accepted risk)
 *   B2  /jit for a slot beyond the enrolled RAM answers slot_out_of_range
 *   B5  stale log reservations expire; one GitHub error doesn't pause the
 *       rack; the runner ceiling is atomic; the jit table is pruned and
 *       indexed; slot_busy retries don't use up the mint budget
 *   P2  a heartbeat is 4 D1 statements, writes facts only when they
 *       changed, and its verdict hint is cached per isolate (fail closed)
 *   P3  /capacity's runner list is cached per isolate, conservatively
 *   S7  the schema comment no longer claims labels never follow the machine
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { ERROR_HTTP_STATUS } from "@sdrr/shared";
import { LIMITS } from "../src/app.ts";
import { checkGroup } from "../src/watchdog.ts";
import { GitHubClient, GitHubError, INSTALLATION_TOKEN_PERMISSIONS } from "../src/github.ts";
import { RUNNERS_TTL_MS, VERDICT_TTL_MS } from "../src/cache.ts";
import { OIDC_ISSUER } from "../src/oidc.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { APP_ID, CONFIG, FACTS, World, mintJwt, pkcs8Pem, rsaKeyPair, type Machine } from "./helpers/world.ts";

const DAY = 24 * 3600_000;
const jit = (w: World, m: Machine, slot = 0) => w.signed(m, "POST", "/jit", { slot });
const errCode = async (r: Response) => ((await r.json()) as { error: string }).error;
const clearRunners = (w: World) => { for (const r of w.gh.runners.values()) w.gh.runners.delete(r.id); };

// ---------------------------------------------------------------- S1

test("S1: the installation token request body is exactly runners write, metadata read, members read", async () => {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  const bodies: string[] = [];
  const client = new GitHubClient({
    appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey),
    fetch: async (i, init) => { if (i.endsWith("/access_tokens")) bodies.push(String(init?.body)); return await gh.fetch(i, init); },
  });
  await client.listRunners();
  assert.deepEqual(bodies.map((b) => JSON.parse(b)), [{ permissions: { organization_self_hosted_runners: "write", metadata: "read", members: "read" } }]);
  assert.deepEqual({ ...INSTALLATION_TOKEN_PERMISSIONS }, { organization_self_hosted_runners: "write", metadata: "read", members: "read" });
  // With that token the membership lookups work (the fake refuses Members routes for a token without `members`).
  gh.users.set("t", { login: "alice", member: true, admin: false });
  assert.equal(await client.isOrgMember("alice"), true);
  assert.equal(await client.ownerMembership("alice"), "member");
  assert.deepEqual(gh.violations, []);
});

test("S1: the fake models token scopes: without `members` the Members routes fail like GitHub (403, or 404)", async () => {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  gh.users.set("t", { login: "alice", member: true, admin: true });
  gh.withheldScopes.add("members");
  const client = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey), fetch: gh.fetch });
  await assert.rejects(client.isOrgMember("alice"), (e: unknown) => e instanceof GitHubError && e.status === 403);
  await assert.rejects(client.isAdmin("alice"), (e: unknown) => e instanceof GitHubError && e.status === 403);
  assert.equal(await client.ownerMembership("alice"), "unknown", "a member, but the token can't see it: unknown, not 'not_member'");
  gh.missingMembersStatus = 404;
  assert.equal(await client.ownerMembership("alice"), "unknown", "a 404 from an under-scoped token is not a definitive answer");
  // Asking for a permission the installation doesn't have: GitHub's 422, so no token at all (fail closed).
  const gh2 = new FakeGitHub(kp.publicKey, APP_ID);
  delete gh2.installationPermissions["members"];
  const c2 = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey), fetch: gh2.fetch });
  await assert.rejects(c2.listRunners(), (e: unknown) => e instanceof GitHubError && e.status === 422);
});

test("S1: a person's request whose membership lookup GitHub refuses gets 502 github_error, not 403 or an opaque 500", async () => {
  const w = await World.create();
  w.gh.withheldScopes.add("members");
  const r = await w.req("GET", "/machines", { headers: { authorization: "Bearer tok-member" } });
  assert.equal(r.status, 502);
  assert.equal(await errCode(r), "github_error");
});

for (const status of [403, 404] as const) {
  test(`S1 negative: a ${status} from an under-scoped token never marks the owner as left (no permanent lockout)`, async () => {
    const w = await World.create();
    await w.tick();
    const m = await w.approved("tok-bob");
    w.advance(LIMITS.ownerRecheckMs + 60_000);
    await w.tick();
    w.gh.withheldScopes.add("members");
    w.gh.missingMembersStatus = status;
    // The token cache: a new token is only fetched when the old one expires. Expire it.
    w.advance(3600_000);
    await w.tick();
    const r = await jit(w, m);
    assert.equal(r.status, 502, "fail closed for this request");
    assert.equal(await errCode(r), "github_error");
    let row = await w.store.getMachine(m.id);
    assert.equal(row?.owner_left_at, null, "never marked as left");
    assert.equal(row?.status, "approved");
    assert.ok(w.alerts.sent.some((s) => s.includes("couldn't confirm that its owner bob")), w.alerts.sent.join("\n"));
    const alerts = w.alerts.sent.length;
    // A heartbeat doesn't fail and doesn't flip health on an unknown answer; the alert isn't repeated.
    assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb())).status, 200);
    assert.equal((await jit(w, m)).status, 502);
    assert.equal(w.alerts.sent.length, alerts, "alerted at most once a day per machine");
    row = await w.store.getMachine(m.id);
    assert.equal(row?.owner_left_at, null);
    assert.equal(row?.status, "approved");
    // GitHub answers properly again: the machine works, nothing to undo.
    w.gh.withheldScopes.clear();
    w.advance(3600_000);
    await w.tick();
    clearRunners(w);
    assert.equal((await jit(w, m)).status, 201);
    assert.deepEqual(w.gh.violations, []);
  });
}

test("S1 negative: a 404 is definitive only when GitHub said the token holds Members, and both endpoints agree", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved("tok-bob");
  w.gh.users.get("tok-bob")!.member = false; // bob really left
  // 1. The token answer doesn't list `members`: a 404 can't be trusted.
  w.gh.tokenPermissionsAnswer = { organization_self_hosted_runners: "write", metadata: "read" };
  w.advance(LIMITS.ownerRecheckMs + 3600_000);
  await w.tick();
  assert.equal((await jit(w, m)).status, 502);
  assert.equal((await w.store.getMachine(m.id))?.owner_left_at, null);
  // 2. The token is fine, but /memberships says active: the endpoints disagree, so no lockout.
  w.gh.tokenPermissionsAnswer = undefined;
  w.gh.membershipStateOverride.set("bob", "active");
  w.advance(3600_000);
  await w.tick();
  assert.equal((await jit(w, m)).status, 502);
  assert.equal((await w.store.getMachine(m.id))?.owner_left_at, null);
  w.advance(LIMITS.ownerUnknownRetryMs); // past the remembered "unknown"
  // 3. Definitive: members 404, token holds Members, /memberships 404. Now it is a permanent flag.
  w.gh.membershipStateOverride.clear();
  const r = await jit(w, m);
  assert.equal(r.status, 403);
  assert.ok((await w.store.getMachine(m.id))?.owner_left_at);
  assert.ok(w.gh.calls.some((c) => c === "GET /orgs/Saturday-Drive/memberships/bob"), "the second endpoint was asked");
  // An invitation (state pending) after leaving is "not a member" too (a separate machine).
  const w2 = await World.create();
  await w2.tick();
  const m2 = await w2.approved("tok-bob");
  w2.gh.users.get("tok-bob")!.member = false;
  w2.gh.users.get("tok-bob")!.invited = true;
  w2.advance(LIMITS.ownerRecheckMs + 60_000);
  await w2.tick();
  assert.equal((await jit(w2, m2)).status, 403);
  assert.ok((await w2.store.getMachine(m2.id))?.owner_left_at);
});

// ---------------------------------------------------------------- S2

test("S2: the watchdog compares the workflow restriction for false too: a restricted live group is drift", async () => {
  assert.equal(CONFIG.restricted_workflows, false, "the test config states its decision");
  const w = await World.create();
  assert.equal((await w.tick()).watchdog.ok, true);
  w.gh.group.restricted_to_workflows = true;
  w.gh.group.selected_workflows = ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"];
  const v = (await w.tick()).watchdog;
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /says restricted_workflows: false/.test(p)), v.problems.join("; "));
});

test("S2 negative: a config with a group id but no restricted_workflows (unvalidated) fails the watchdog, never 'not checked'", async () => {
  const { restricted_workflows: _r, workflow_restriction_risk: _n, ...silent } = CONFIG;
  const w = await World.create({ config: silent });
  const v = (await w.tick()).watchdog;
  assert.equal(v.ok, false);
  assert.ok(v.problems.some((p) => /doesn't state restricted_workflows/.test(p)), v.problems.join("; "));
});

test("S2: with refs, the live group must be restricted to exactly those", async () => {
  const wf = ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"];
  const { workflow_restriction_risk: _n, ...rest } = CONFIG;
  const w = await World.create({ config: { ...rest, restricted_workflows: wf } });
  assert.equal((await w.tick()).watchdog.ok, false, "the fake group is unrestricted");
  w.gh.group.restricted_to_workflows = true;
  w.gh.group.selected_workflows = [...wf];
  assert.equal((await w.tick()).watchdog.ok, true);
  w.gh.group.selected_workflows = [...wf, "Saturday-Drive/nf-four/.github/workflows/deploy.yml@refs/heads/main"];
  assert.equal((await w.tick()).watchdog.ok, false);
});

// ---------------------------------------------------------------- B2

test("B2: a slot beyond the enrolled RAM is slot_out_of_range (409), even if live RAM grew; never forbidden", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved(); // 7.1 GiB at enrollment: one slot
  // The agent reports more RAM later (it counts slots from live RAM); the broker decides from enrollment.
  await w.signed(m, "POST", "/heartbeat", w.hb());
  const r = await jit(w, m, 1);
  assert.equal(r.status, ERROR_HTTP_STATUS.slot_out_of_range);
  assert.equal(await errCode(r), "slot_out_of_range");
  assert.equal((await w.store.getMachine(m.id))?.status, "approved", "the machine isn't refused");
  assert.equal(w.gh.calls.filter((c) => c.includes("generate-jitconfig")).length, 0, "nothing minted");
});

// ---------------------------------------------------------------- B5

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("B5: a log reservation that never completed expires after a few minutes instead of 409 for 14 days", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const name = ((await (await jit(w, m)).json()) as { runner_name: string }).runner_name;
  // A Worker died between the reservation and the R2 write.
  await w.store.reserveLog({ runner_name: name, machine_id: m.id, r2_key: `logs/${m.id}/${name}.tar.gz`, bytes: 1, stored_at: new Date(w.nowMs).toISOString(), expires_at: new Date(w.nowMs + 14 * DAY).toISOString() });
  const gz = new Uint8Array(gzipSync(Buffer.from("diag\n")));
  const up = () => w.signed(m, "POST", "/logs", { runner_name: name, content_base64: b64(gz), sha256: sha(gz) });
  assert.equal((await up()).status, 409, "a fresh reservation still blocks a second writer");
  w.advance(LIMITS.logReservationStaleMs + 1000);
  assert.equal((await up()).status, 201, "a stale one is taken over");
  assert.equal((await up()).status, 409, "a complete row is never released");
  // The cron drops stale reservations too.
  clearRunners(w);
  const second = ((await (await jit(w, m)).json()) as { runner_name: string }).runner_name;
  await w.store.reserveLog({ runner_name: second, machine_id: m.id, r2_key: "k", bytes: 1, stored_at: new Date(w.nowMs).toISOString(), expires_at: new Date(w.nowMs + 14 * DAY).toISOString() });
  w.advance(LIMITS.logReservationStaleMs + 1000);
  await w.tick();
  assert.equal(await w.store.logExists(second), false);
  assert.equal(await w.store.logExists(name), true);
});

test("B5: one GitHub error is retried once before it pauses minting; two in a row still pause", async () => {
  const w = await World.create();
  w.gh.failTimes.set("/orgs/Saturday-Drive/actions/runner-groups/7", 1);
  assert.equal((await w.tick()).watchdog.ok, true, "a single transient 502 doesn't pause the rack");
  w.gh.failTimes.set("/orgs/Saturday-Drive/actions/runner-groups/7/repositories", 2);
  const v = (await w.tick()).watchdog;
  assert.equal(v.ok, false, "fail closed when the retry fails too");
  assert.match(v.problems.join(";"), /could not read the runner group/);
  // A drift is never retried into a pass.
  w.gh.group.visibility = "all";
  assert.equal((await w.tick()).watchdog.ok, false);
});

test("B5: the runner ceiling is atomic: concurrent /jit from many machines never exceed it", async () => {
  const w = await World.create();
  w.deps.settings.maxRackRunners = 1;
  await w.tick();
  const ms: Machine[] = [];
  for (const t of ["tok-member", "tok-bob", "tok-admin"]) ms.push(await w.approved(t));
  const rs = await Promise.all(ms.map((m) => jit(w, m)));
  const statuses = rs.map((r) => r.status).sort();
  assert.deepEqual(statuses, [201, 503, 503], statuses.join(","));
  assert.equal(await w.store.countOpenJit(), 1);
  assert.equal(w.gh.runners.size, 1, "only one runner was ever created");
});

test("B5: closed jit rows past retention are pruned by the cron; open and recent rows stay; migration 0003 adds the indexes", async () => {
  const w = await World.create();
  const m = await w.enroll();
  const at = (ms: number) => new Date(ms).toISOString();
  const ins = w.db.raw.prepare("INSERT INTO jit (runner_name, machine_id, slot, runner_id, created_at, state, closed_at) VALUES (?, ?, 0, 1, ?, ?, ?)");
  ins.run(`sdrr-${m.id}-0-1`, m.id, at(w.nowMs - 40 * DAY), "closed", at(w.nowMs - 40 * DAY));
  ins.run(`sdrr-${m.id}-0-2`, m.id, at(w.nowMs - 2 * DAY), "closed", at(w.nowMs - 2 * DAY));
  ins.run(`sdrr-${m.id}-1-3`, m.id, at(w.nowMs - 40 * DAY), "open", null);
  await w.tick();
  const left = (w.db.raw.prepare("SELECT runner_name FROM jit ORDER BY runner_name").all() as Array<{ runner_name: string }>).map((r) => r.runner_name);
  assert.deepEqual(left, [`sdrr-${m.id}-0-2`, `sdrr-${m.id}-1-3`]);
  const idx = (w.db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jit' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  assert.ok(idx.includes("jit_machine_created") && idx.includes("jit_closed_at"), idx.join(","));
  const plan = JSON.stringify(w.db.raw.prepare("EXPLAIN QUERY PLAN SELECT count(*) FROM jit WHERE machine_id = ? AND created_at >= ?").all("x", "y"));
  assert.match(plan, /jit_machine_created/, "per-machine history uses the index");
});

test("B5: slot_busy retries don't count against jitPerMachinePerHour", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  assert.equal((await jit(w, m)).status, 201);
  for (const r of w.gh.runners.values()) { r.status = "online"; r.busy = true; } // the job is running
  const codes: number[] = [];
  for (let i = 0; i < LIMITS.jitPerMachinePerHour + 5; i++) codes.push((await jit(w, m)).status);
  assert.ok(codes.every((c) => c === 409), `all slot_busy: ${[...new Set(codes)].join(",")}`);
  clearRunners(w); // the job finished
  assert.equal((await jit(w, m)).status, 201, "the mint budget is untouched");
  // Every request still counts against the request limit (D1 and GitHub work stays bounded).
  assert.ok(LIMITS.jitRequestsPerMachinePerHour > LIMITS.jitPerMachinePerHour);
});

// ---------------------------------------------------------------- P2

/** Records every D1 statement (SQL and bound values) the broker runs. */
function recordSql(w: World): Array<{ sql: string; params: unknown[] }> {
  const log: Array<{ sql: string; params: unknown[] }> = [];
  const prepare = w.db.prepare.bind(w.db);
  w.db.prepare = (sql: string) => {
    const st = prepare(sql);
    const entry = { sql, params: [] as unknown[] };
    log.push(entry);
    const bind = st.bind.bind(st);
    st.bind = (...v: Array<string | number | null>) => { entry.params = v; return bind(...v); };
    return st;
  };
  return log;
}

test("P2: a steady heartbeat is 4 D1 statements and doesn't rewrite facts or labels", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved(); // its first heartbeat already sent
  await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: FACTS.flavors })); // warms the verdict cache
  const log = recordSql(w);
  const r = await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: FACTS.flavors }));
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { status: "approved", paused_by_watchdog: false });
  assert.ok(log.length <= 4, `${log.length} statements:\n${log.map((x) => x.sql.replace(/\s+/g, " ")).join("\n")}`);
  assert.ok(!log.some((x) => x.params.some((p) => typeof p === "string" && p.includes("ram_gib"))), "facts not rewritten");
  assert.ok(!log.some((x) => /FROM state/.test(x.sql)), "verdict from the isolate cache");
  // Changed flavors: the labels are re-derived and written.
  const changed = await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: ["base", "node", "php"] }));
  assert.equal(changed.status, 200);
  assert.ok((await w.store.getMachine(m.id))?.labels.includes("img-php"));
});

test("P2: the heartbeat's health flip still works in its single UPDATE (and never touches pending or an owner who left)", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const sick = await w.signed(m, "POST", "/heartbeat", w.hb({ healthy: false, isolation: "failed" }));
  assert.equal(((await sick.json()) as { status: string }).status, "unhealthy");
  assert.equal(w.alerts.sent.filter((s) => s.includes("is unhealthy")).length, 1);
  await w.signed(m, "POST", "/heartbeat", w.hb({ healthy: false, isolation: "failed" }));
  assert.equal(w.alerts.sent.filter((s) => s.includes("is unhealthy")).length, 1, "alerted once");
  const well = await w.signed(m, "POST", "/heartbeat", w.hb());
  assert.equal(((await well.json()) as { status: string }).status, "approved");
  const events = (await w.store.auditLog()).map((e) => e.event);
  assert.equal(events.filter((e) => e === "machine.unhealthy").length, 1);
  assert.equal(events.filter((e) => e === "machine.healthy").length, 1);
  const p = await w.enroll("tok-bob");
  assert.equal(((await (await w.signed(p, "POST", "/heartbeat", w.hb())).json()) as { status: string }).status, "pending");
  // The SQL itself refuses to bring back a machine whose owner left, whatever the caller says.
  await w.store.markOwnerLeft(m.id, new Date(w.nowMs).toISOString());
  await w.store.transition(m.id, ["approved"], "unhealthy", new Date(w.nowMs).toISOString());
  assert.equal(await w.store.heartbeatUpdate(m.id, new Date(w.nowMs).toISOString(), "", "2.338.2", null,
    { agent_version: null, agent_commit: null, rack_config_hash: null }, true), "unhealthy");
});

test("P2: the verdict hint is cached ~30 s per isolate, /jit always reads it fresh, and a read error on a miss is 'paused'", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const hb = async () => ((await (await w.signed(m, "POST", "/heartbeat", w.hb())).json()) as { paused_by_watchdog: boolean }).paused_by_watchdog;
  assert.equal(await hb(), false);
  // Another isolate's cron records a drift.
  await w.store.setState("watchdog", JSON.stringify({ ok: false, problems: ["x"], checked_at: new Date(w.nowMs).toISOString() }));
  assert.equal(await hb(), false, "this isolate's hint is up to 30 s old");
  const r = await jit(w, m);
  assert.equal(r.status, 503, "the mint gate is never cached");
  assert.equal(await errCode(r), "rack_paused");
  w.advance(VERDICT_TTL_MS);
  assert.equal(await hb(), true, "refreshed after the TTL");
  // Fail closed on a cache miss that can't read D1.
  const w2 = await World.create();
  await w2.tick();
  const m2 = await w2.approved();
  w2.advance(VERDICT_TTL_MS);
  const getState = w2.store.getState.bind(w2.store);
  w2.store.getState = async (k: string) => { if (k === "watchdog") throw new Error("D1 down"); return await getState(k); };
  const r2 = await w2.signed(m2, "POST", "/heartbeat", w2.hb());
  assert.equal(r2.status, 200);
  assert.equal(((await r2.json()) as { paused_by_watchdog: boolean }).paused_by_watchdog, true);
});

// ---------------------------------------------------------------- P3

const oidc = (w: World) => mintJwt({ alg: "RS256", kid: "k1" }, {
  iss: OIDC_ISSUER, aud: "sdrr-broker", repository_owner_id: "4242", exp: Math.floor(w.nowMs / 1000) + 3600, iat: Math.floor(w.nowMs / 1000) - 5,
  repository_owner: "Saturday-Drive", repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted",
});

test("P3: /capacity reads GitHub's runner list at most once per 15 s per isolate, and stays conservative", async () => {
  const w = await World.create();
  await w.tick();
  const tok = await oidc(w);
  const idle = async () => {
    const r = await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(r.status, 200);
    return ((await r.json()) as { idle: number }).idle;
  };
  const lists = () => w.gh.calls.filter((c) => c.startsWith("GET /orgs/Saturday-Drive/actions/runners?")).length;
  w.gh.addRunner({ name: "sdrr-abcdefgh23-0-1", status: "online", busy: false, labels: ["self-hosted", "sd-rack"] });
  w.gh.addRunner({ name: "sdrr-abcdefgh23-1-2", status: "online", busy: false, labels: ["self-hosted", "sd-rack"] });
  const before = lists();
  assert.equal(await idle(), 2);
  assert.equal(await idle(), 1, "the runner counted by the first answer is claimed");
  assert.equal(await idle(), 0, "never more jobs routed than runners seen");
  assert.equal(await idle(), 0);
  assert.equal(lists() - before, 1, "one GitHub list for four answers");
  w.advance(RUNNERS_TTL_MS);
  assert.equal(await idle(), 2, "a new list after the TTL");
  assert.equal(lists() - before, 2);
  // An error is never cached: GitHub down → error; GitHub back → a fresh answer at once.
  w.advance(RUNNERS_TTL_MS);
  w.gh.down = true;
  assert.equal((await w.req("GET", "/capacity?labels=sd-rack", { headers: { authorization: `Bearer ${tok}` } })).status, 500);
  w.gh.down = false;
  assert.equal(await idle(), 2);
});

// ---------------------------------------------------------------- S7

test("S7: the schema comment says what happens: heartbeat flavors re-derive the img-* labels (accepted risk)", async () => {
  const sql = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", "0001_init.sql"), "utf8");
  const line = sql.split("\n").find((l) => l.includes("labels_json"))!;
  assert.doesNotMatch(line, /never chosen by the machine/);
  assert.match(line, /flavors its heartbeat reports/);
  // The behaviour it describes: only the img-* labels follow the heartbeat; never sd-rack, ram or the group.
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  const before = (await w.store.getMachine(m.id))!.labels;
  await w.signed(m, "POST", "/heartbeat", w.hb({ flavors: ["base", "node", "php", "wp", "wp-e2e"] }));
  const after = (await w.store.getMachine(m.id))!.labels;
  assert.deepEqual(after.filter((l) => !l.startsWith("img-")), before.filter((l) => !l.startsWith("img-")));
});

// ---------------------------------------------------------------- rack-security-reviewer follow-ups

test("review: slot_busy retries stay bounded in GitHub calls (jitGithubChecksPerMachinePerHour), and the request limit trips", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved();
  assert.equal((await jit(w, m)).status, 201);
  for (const r of w.gh.runners.values()) { r.status = "online"; r.busy = true; }
  const lookups = () => w.gh.calls.filter((c) => /^GET \/orgs\/Saturday-Drive\/actions\/runners\/\d+$/.test(c)).length;
  const before = lookups();
  const codes: number[] = [];
  for (let i = 0; i < LIMITS.jitGithubChecksPerMachinePerHour + 10; i++) codes.push((await jit(w, m)).status);
  assert.equal(codes.at(-1), 429, "the GitHub-check limit trips");
  assert.ok(lookups() - before <= LIMITS.jitGithubChecksPerMachinePerHour, `${lookups() - before} runner lookups`);
  // Negative case for the request limit: outdated answers never reach GitHub, but still count.
  const w2 = await World.create();
  await w2.tick();
  const m2 = await w2.approved();
  await w2.signed(m2, "POST", "/heartbeat", w2.hb({ agent_version: "0.9.9" }));
  const c2: number[] = [];
  for (let i = 0; i <= LIMITS.jitRequestsPerMachinePerHour; i++) c2.push((await jit(w2, m2)).status);
  assert.ok(c2.slice(0, -1).every((c) => c === 409));
  assert.equal(c2.at(-1), 429);
});

test("review: an unknown owner answer is remembered for a few minutes: no GitHub call on every /jit", async () => {
  const w = await World.create();
  await w.tick();
  const m = await w.approved("tok-bob");
  w.gh.withheldScopes.add("members");
  w.advance(LIMITS.ownerRecheckMs + 3600_000);
  await w.tick();
  assert.equal((await jit(w, m)).status, 502);
  const asked = w.gh.memberLookups;
  for (let i = 0; i < 5; i++) assert.equal((await jit(w, m)).status, 502);
  assert.equal((await w.signed(m, "POST", "/heartbeat", w.hb())).status, 200);
  assert.equal(w.gh.memberLookups, asked, "not asked again within ownerUnknownRetryMs");
  w.advance(LIMITS.ownerUnknownRetryMs);
  assert.equal((await jit(w, m)).status, 502);
  assert.equal(w.gh.memberLookups, asked + 1, "asked again after it");
  assert.equal((await w.store.getMachine(m.id))?.owner_left_at, null);
});

test("review: an upload whose reservation was taken over can't complete or overwrite the new upload's logs", async () => {
  const w = await World.create();
  const m = await w.enroll();
  const t = (ms: number) => new Date(ms).toISOString();
  const row = (key: string) => ({ runner_name: `sdrr-${m.id}-0-1`, machine_id: m.id, r2_key: key, bytes: 1, stored_at: t(w.nowMs), expires_at: t(w.nowMs + 14 * DAY) });
  assert.ok(await w.store.reserveLog(row("logs/a")));
  w.advance(LIMITS.logReservationStaleMs + 1000);
  assert.equal(await w.store.releaseStaleLogs(t(w.nowMs - LIMITS.logReservationStaleMs)), 1);
  assert.ok(await w.store.reserveLog(row("logs/b")));
  assert.equal(await w.store.completeLog(`sdrr-${m.id}-0-1`, "logs/a"), false, "the old upload's completion is refused");
  await w.store.releaseLog(`sdrr-${m.id}-0-1`, "logs/a");
  assert.equal(await w.store.logExists(`sdrr-${m.id}-0-1`), true, "and its failure can't drop the new reservation");
  assert.equal(await w.store.completeLog(`sdrr-${m.id}-0-1`, "logs/b"), true);
  assert.equal((await w.store.getLog(`sdrr-${m.id}-0-1`))?.r2_key, "logs/b");
});

test("review: a drift seen before a GitHub error is the verdict; the retry can't turn it into a pass", async () => {
  // The error comes after the group comparison (a workflow-repo lookup), and the
  // drift (visibility "all") is only there on the first read: a retry would pass.
  const { workflow_restriction_risk: _n, ...rest } = CONFIG;
  const withWf = { ...rest, restricted_workflows: ["Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main"], workflow_repositories: ["Saturday-Drive/nf-workflows"] };
  const repos = [{ full_name: "Saturday-Drive/nf-four", private: true }, { full_name: "Saturday-Drive/ninja-forms", private: true }];
  let n = 0;
  const live = { full_name: "Saturday-Drive/nf-workflows", private: true, visibility: "private", owner_login: "Saturday-Drive" };
  const drifting = {
    getRunnerGroup: async () => ({ id: 7, name: "sd-runner-rack", visibility: n === 0 ? "all" : "selected", allows_public_repositories: false,
      restricted_to_workflows: true, selected_workflows: [...withWf.restricted_workflows] }),
    listRunnerGroupRepos: async () => repos,
    getOrgRepo: async () => { if (n++ === 0) throw new Error("HTTP 502"); return live; },
  };
  const v = await checkGroup(withWf, drifting, "t");
  assert.equal(v.ok, false, JSON.stringify(v));
  assert.ok(v.problems.some((p) => /visibility is "all"/.test(p)), v.problems.join("; "));
  // Without a drift, the same transient error is retried into the clean answer.
  n = 0;
  const clean = { ...drifting, getRunnerGroup: async () => ({ ...(await drifting.getRunnerGroup()), visibility: "selected" }) };
  assert.equal((await checkGroup(withWf, clean, "t")).ok, true);
});
