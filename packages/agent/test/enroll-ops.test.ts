import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchLike } from "../src/broker.ts";
import { BrokerClient, BrokerError, MAX_RESPONSE, ResponseTooLarge, readCapped } from "../src/broker.ts";
import { Docker } from "../src/docker.ts";
import { EnrollRefused, enroll, enrollHostProblems, githubDeviceFlow, type EnrollDeps, type EnrollProbes } from "../src/enroll.ts";
import type { InstallCtx } from "../src/install/ctx.ts";
import { loadManifest } from "../src/install/manifest.ts";
import { removeAll } from "../src/install/run.ts";
import type { Step } from "../src/install/steps.ts";
import { mirrorCatalog, volumeName } from "@sdrr/mirrors";
import { mirrorOptions } from "../src/mirrors.ts";
import { cachePurge, isolateTest, pauseMachine, removeMachine, resumeMachine, status } from "../src/ops.ts";
import { pathsUnder, writeStatus } from "../src/state.ts";
import { spec } from "../../isolation/test/fixtures.ts";
import { fakeExec, quietLog, withTmp } from "./helpers.ts";

/** A scripted GitHub + broker. */
function webFake(over: { token?: Array<Record<string, unknown>> } = {}) {
  const seen: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const tokens = over.token ?? [{ error: "authorization_pending" }, { error: "slow_down" }, { access_token: "gho_user_token_x" }];
  const f: FetchLike = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    seen.push({ url, body, headers: init.headers });
    const reply = (status: number, b: unknown) => ({ status, text: async () => JSON.stringify(b) });
    if (url === "https://github.com/login/device/code") return reply(200, { device_code: "dc", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 });
    if (url === "https://github.com/login/oauth/access_token") return reply(200, tokens.shift() ?? { error: "expired_token" });
    if (url.endsWith("/enroll/start")) return reply(200, { enrollment_id: "enroll-id-0123456789", machine_id: "abcdefghij", github_client_id: "Iv1.abc123", expires_at: "2026-11-19T11:00:00Z" });
    if (url.endsWith("/enroll/finish")) return reply(200, { machine_id: "abcdefghij", owner: "nico", status: "pending" });
    if (url.endsWith("/revoke")) return reply(200, { machine_id: "abcdefghij", status: "revoked", runners_deleted: 1 });
    return reply(404, { error: "not_found", message: url });
  };
  return { f, seen };
}

test("device flow: waits, slows down on request, returns the token; denial and expiry are clean refusals", async () => {
  const { f, seen } = webFake();
  const waits: number[] = [];
  const shown: string[] = [];
  const token = await githubDeviceFlow("Iv1.abc123", f, (c) => shown.push(c.user_code), async (ms) => { waits.push(ms); });
  assert.equal(token, "gho_user_token_x");
  assert.deepEqual(shown, ["ABCD-1234"]);
  assert.deepEqual(waits, [5000, 5000, 10000], "slow_down adds 5 s");
  assert.equal(seen[1]!.body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  await assert.rejects(githubDeviceFlow("x", webFake({ token: [{ error: "access_denied" }] }).f, () => undefined, async () => undefined), EnrollRefused);
  await assert.rejects(githubDeviceFlow("x", webFake({ token: [{ error: "expired_token" }] }).f, () => undefined, async () => undefined), /expired/);
});

test("every outbound request says redirect: manual, and a 3xx is an error, never followed (device flow and broker)", async () => {
  // Record the init of every call.
  const inits: Array<{ url: string; redirect: unknown }> = [];
  const { f } = webFake();
  const spy: FetchLike = async (url, init) => { inits.push({ url, redirect: init.redirect }); return f(url, init); };
  await githubDeviceFlow("Iv1.abc123", spy, () => undefined, async () => undefined);
  const key = await import("@sdrr/shared").then((s) => s.generateMachineKey());
  const b = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: spy, identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  await b.revokeSelf("test");
  assert.ok(inits.length >= 4);
  for (const i of inits) assert.equal(i.redirect, "manual", i.url);
  // A redirect from GitHub: refused before the body is used, and no further request goes out.
  const hops: string[] = [];
  const redirecting: FetchLike = async (url) => { hops.push(url); return { status: 302, text: async () => JSON.stringify({ device_code: "dc", user_code: "X", verification_uri: "https://evil.example" }) }; };
  await assert.rejects(githubDeviceFlow("x", redirecting, () => assert.fail("no code shown from a redirect"), async () => undefined), /redirect \(HTTP 302\): not followed/);
  assert.deepEqual(hops, ["https://github.com/login/device/code"]);
  // From the broker too (even with a body that would validate).
  const rb = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: async () => ({ status: 307, text: async () => JSON.stringify({ machine_id: "abcdefghij", status: "revoked", runners_deleted: 0 }) }), identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  await assert.rejects(rb.revokeSelf("x"), (e: unknown) => e instanceof BrokerError && e.status === 307 && /not followed/.test(e.message));
});

/** A person at a terminal, as root, outside CI. */
const PERSON: EnrollProbes = { stdinIsTTY: true, stdoutIsTTY: true, env: { HOME: "/root" }, uid: 0 };

/** Tiny install steps that write a marker file (the real ones are tested in install.test.ts). */
const marker = (id: string): Step => ({
  id, title: `step ${id}`,
  async apply(ctx) { mkdirSync(join(ctx.root, "opt/sdrr"), { recursive: true }); writeFileSync(join(ctx.root, `opt/sdrr/${id}`), id); return [{ op: "rm", path: `/opt/sdrr/${id}` }]; },
});

function enrollDeps(root: string, over: Partial<EnrollDeps> = {}) {
  const web = webFake();
  const ctx: InstallCtx = { exec: fakeExec(), root, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z") };
  const d: EnrollDeps = {
    ctx, manifestPath: "/etc/sd-runner-rack/install-manifest.json",
    preflight: async () => [], probes: PERSON, confirm: async () => true, selftest: async () => ({ ok: true, problems: [] }),
    brokerUrl: "https://broker.example.org", fetch: web.f,
    facts: { arch: "x64", cpus: 4, ram_gib: 7.1, x64_level: "v3", ssd: true, flavors: ["base"] },
    showDeviceCode: () => undefined, sleep: async () => undefined,
    steps: [marker("dirs"), marker("engine"), { ...marker("agent"), id: "agent" }],
    ...over,
  };
  return { d, web };
}
const INPUT = { runtime: "gvisor" as const, spec: spec(), local: { slots: 1, lan: { hosts: [], names: [] } }, rackJson: "{}", images: [], probeSource: "/x", agentSource: "/x", nodeBin: "/usr/bin/node" };

test("enroll: install, full self-test, key (0600), device flow, pending; the agent goes in last; remove undoes all", () => withTmp(async (root) => {
  const { d, web } = enrollDeps(root);
  const r = await enroll(d, INPUT);
  assert.deepEqual(r, { machine_id: "abcdefghij", owner: "nico", status: "pending", group: "sd-runner-rack" });
  const key = join(root, "etc/sdrr-agent/machine.key");
  assert.equal(statSync(key).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "etc/sdrr-agent")).mode & 0o777, 0o700);
  // Handed to the locked net user (key and its directory), never left to root alone or to anyone else.
  const chowns = (d.ctx.exec as ReturnType<typeof fakeExec>).calls.filter((c) => c.cmd === "chown").map((c) => `${c.args.slice(0, -1).join(" ")} ${c.args.at(-1)!.slice(root.length)}`);
  assert.deepEqual(chowns, ["-h sdrr-agent:sdrr-agent /etc/sdrr-agent/machine.key", "-h sdrr-agent:sdrr-agent /etc/sdrr-agent"]);
  assert.equal(JSON.parse(readFileSync(key, "utf8")).machine_id, "abcdefghij");
  const m = loadManifest(join(root, d.manifestPath))!;
  assert.deepEqual(m.entries.map((e) => e.step), ["dirs", "engine", "machine-key", "agent"], "the agent is installed after registration");
  const finish = web.seen.find((s) => s.url.endsWith("/enroll/finish"))!;
  assert.equal(finish.headers["authorization"], "Bearer gho_user_token_x");
  assert.ok(!JSON.stringify(m).includes("gho_user_token_x"), "the user token is never written anywhere");
  assert.deepEqual((await removeAll(d.ctx, d.manifestPath)).errors, []);
  assert.ok(!existsSync(key));
}));

test("enroll re-run: a symlink planted in the net user's key directory is never written through", () => withTmp(async (root) => {
  const { d } = enrollDeps(root);
  writeFileSync(join(root, "victim"), "root's file\n");
  mkdirSync(join(root, "etc/sdrr-agent"), { recursive: true });
  symlinkSync(join(root, "victim"), join(root, "etc/sdrr-agent/machine.key"));
  await enroll(d, INPUT);
  assert.equal(readFileSync(join(root, "victim"), "utf8"), "root's file\n", "the link target is untouched");
  assert.ok(!lstatSync(join(root, "etc/sdrr-agent/machine.key")).isSymbolicLink(), "a fresh regular key file");
}));

test("enroll refuses (nothing changed) on preflight problems or no confirmation", () => withTmp(async (root) => {
  const pre = enrollDeps(root, { preflight: async () => ["running inside CI (CI is set): only a person may enroll a machine"] });
  await assert.rejects(enroll(pre.d, INPUT), /only a person may enroll/);
  const no = enrollDeps(root, { confirm: async () => false });
  await assert.rejects(enroll(no.d, INPUT), /cancelled: nothing was changed/);
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack/install-manifest.json")));
}));

test("enroll stops before registering when the full self-test fails (and says how to undo)", () => withTmp(async (root) => {
  const { d, web } = enrollDeps(root, { selftest: async () => ({ ok: false, problems: ["check tcp:router failed"] }) });
  await assert.rejects(enroll(d, INPUT), /self-test failed[\s\S]*tcp:router[\s\S]*sudo sdrr remove/);
  assert.ok(!web.seen.some((s) => s.url.includes("/enroll/")), "nothing sent to the broker");
  assert.ok(!existsSync(join(root, "etc/sdrr-agent/machine.key")), "no key created");
  assert.ok(!loadManifest(join(root, d.manifestPath))!.entries.some((e) => e.step === "agent"), "no agent installed");
}));

test("status / pause / resume", () => withTmp((root) => {
  const p = pathsUnder(root);
  assert.deepEqual(status(p), { enrolled: false, paused: false, agent: null, problems: [] });
  writeStatus(p.statusFile, { schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "unhealthy", isolation: "failed", problems: ["self-test: \x1b]52;c;x\x07check failed"], paused: false, broker_status: "approved", runtime: "gvisor", flavors: [], slots: [] });
  const s = status(p);
  assert.ok(s.enrolled);
  assert.deepEqual(s.problems, ["self-test: check failed"], "escape sequences never reach the terminal");
  pauseMachine(p);
  assert.ok(status(p).paused);
  resumeMachine(p);
  assert.ok(!status(p).paused);
}));

test("isolate --test: rules first, then the full self-test; either failing fails it", async () => {
  const ok = { ok: true, problems: [] };
  assert.deepEqual(await isolateTest(async () => ok, async () => ok), ok);
  assert.deepEqual(await isolateTest(async () => ({ ok: false, problems: ["set wan4 differs"] }), async () => ok), { ok: false, problems: ["rules: set wan4 differs"] });
  assert.deepEqual(await isolateTest(async () => ok, async () => ({ ok: false, problems: ["check arp_table failed"] })), { ok: false, problems: ["self-test: check arp_table failed"] });
});

test("cache purge removes each mirror's Docker volume (the mirrors package's plan) and restarts what may run; no host dir is touched", async () => {
  const pinned = mirrorCatalog().map((m) => ({ ...m, image: { ...m.image, digest: `sha256:${"d".repeat(64)}` } }));
  // A mirror never started: stop/rm say "No such container", which is fine.
  const exec = fakeExec((c) => (c.args[2] === "stop" || c.args[2] === "rm" ? { code: 1, stderr: "Error: No such container: x" } : undefined));
  assert.deepEqual(await cachePurge(new Docker(exec), pinned, mirrorOptions("gvisor", 7.1)), []);
  const calls = exec.calls.map((c) => c.args.slice(2));
  assert.ok(exec.calls.every((c) => c.cmd === "docker"), "only the rack engine: no rm of /var/lib/sdrr/mirrors/<name>");
  for (const m of pinned) assert.ok(calls.some((a) => a.join(" ") === `volume rm -f ${volumeName(m)}`), m.name);
  // Every volume gone before any start; only runnable mirrors start (dns, npm, pypi here: apt/cache are off).
  const firstRun = calls.findIndex((a) => a[0] === "run");
  assert.ok(calls.findLastIndex((a) => a[0] === "volume") < firstRun);
  assert.deepEqual(calls.filter((a) => a[0] === "run").map((a) => a[a.indexOf("--name") + 1]), ["sdrr-mirror-dns", "sdrr-mirror-npm", "sdrr-mirror-pypi"]);
  // Failures are reported per mirror (negative cases).
  const busy = fakeExec((c) => (c.args[2] === "volume" && c.args.at(-1) === "sdrr-mirror-npm-data" ? { code: 1, stderr: "volume is in use" } : undefined));
  assert.deepEqual(await cachePurge(new Docker(busy), pinned, mirrorOptions("gvisor", 7.1)), ["npm: rm-volume failed: volume is in use"]);
  const noStart = fakeExec((c) => (c.args[2] === "run" && c.args.includes("sdrr-mirror-pypi") ? { code: 125, stderr: "boom" } : undefined));
  assert.deepEqual(await cachePurge(new Docker(noStart), pinned, mirrorOptions("gvisor", 7.1)), ["pypi: start failed: boom"]);
  // A plan that can't be built (runc) runs nothing.
  const none = fakeExec();
  const e = await cachePurge(new Docker(none), pinned, (m) => ({ ...mirrorOptions("gvisor", 7.1)(m), runtime: "runc" }));
  assert.match(e[0]!, /purge plan: .*never allowed/);
  assert.equal(none.calls.length, 0);
});

test("remove: revokes with the broker, stops the agent, undoes the manifest; an unreachable broker doesn't stop the cleanup", () => withTmp(async (root) => {
  const { d } = enrollDeps(root);
  await enroll(d, INPUT);
  const key = await import("@sdrr/shared").then((s) => s.generateMachineKey());
  const web = webFake();
  const broker = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: web.f, identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  const r = await removeMachine(d.ctx, d.manifestPath, broker);
  assert.equal(r.revoked, true);
  assert.deepEqual(r.errors, []);
  assert.ok(web.seen.some((s) => s.url === "https://broker.example.org/machines/abcdefghij/revoke"));
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack/machine.key")));

  const again = enrollDeps(root);
  await enroll(again.d, INPUT);
  const down = new BrokerClient({ baseUrl: "https://broker.example.org", identity: { machineId: "abcdefghij", privateKey: key.privateKey }, fetch: async () => { throw new Error("ENOTFOUND broker"); } });
  const r2 = await removeMachine(again.d.ctx, again.d.manifestPath, down);
  assert.equal(r2.revoked, false);
  assert.match(r2.brokerError!, /ENOTFOUND/);
  assert.deepEqual(r2.errors, [], "local cleanup still completed");
}));

test("S7: rule 6 is enforced inside enroll itself, whatever preflight callback is passed (negative cases)", () => withTmp(async (root) => {
  const cases: Array<[Partial<EnrollProbes>, RegExp]> = [
    [{ stdinIsTTY: false }, /not running in a terminal/],
    [{ stdoutIsTTY: false }, /not running in a terminal/],
    [{ env: { CI: "true" } }, /CI is set/],
    [{ env: { CI: "false" } }, /CI is set/],
    [{ env: { GITHUB_ACTIONS: "true" } }, /GITHUB_ACTIONS is set/],
    [{ env: { GITLAB_CI: "1" } }, /GITLAB_CI is set/],
    [{ uid: 1000 }, /not running as root/],
    [{ uid: undefined }, /not running as root/],
  ];
  for (const [over, want] of cases) {
    // An "always fine" preflight callback can't skip the checks.
    const { d, web } = enrollDeps(root, { probes: { ...PERSON, ...over }, preflight: async () => [] });
    let confirmed = false;
    d.confirm = async () => { confirmed = true; return true; };
    await assert.rejects(enroll(d, INPUT), (e: unknown) => e instanceof EnrollRefused && want.test((e as Error).message), JSON.stringify(over));
    assert.equal(confirmed, false, "refused before the plan is even shown");
    assert.deepEqual(web.seen, [], "nothing sent anywhere");
    assert.ok(!existsSync(join(root, "etc/sd-runner-rack/install-manifest.json")), "nothing installed");
  }
  assert.deepEqual(enrollHostProblems(PERSON), []);
  assert.deepEqual(enrollHostProblems({ ...PERSON, env: { CI: "" } }), [], "an empty variable isn't set");
}));

test("S7: with no probes passed, enroll reads the real process (this test runner: no TTY, not root) and refuses", () => withTmp(async (root) => {
  const { d } = enrollDeps(root);
  delete d.probes;
  await assert.rejects(enroll(d, INPUT), EnrollRefused);
}));

/** An endless streamed body (64 KiB chunks of "a"), recording how much was pulled and whether it was cancelled. */
function endlessBody() {
  const seen = { pulled: 0, cancelled: false };
  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  const body = new ReadableStream<Uint8Array>({
    pull(c) { seen.pulled += chunk.byteLength; c.enqueue(chunk); },
    cancel() { seen.cancelled = true; },
  });
  return { body, seen };
}

test("a huge streamed response is cut off at MAX_RESPONSE, never read whole (broker and device flow)", async () => {
  const key = await import("@sdrr/shared").then((s) => s.generateMachineKey());
  // The broker: a real Response over an endless stream.
  const b1 = endlessBody();
  const broker = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: async () => new Response(b1.body, { status: 200 }) as never, identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  await assert.rejects(broker.heartbeat({ healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: [] }),
    (e: unknown) => e instanceof BrokerError && e.code === "response_too_large");
  assert.ok(b1.seen.cancelled, "the stream is cancelled");
  assert.ok(b1.seen.pulled <= MAX_RESPONSE + 3 * 64 * 1024, `read ${b1.seen.pulled} bytes`);
  // GitHub's device flow, the same.
  const b2 = endlessBody();
  await assert.rejects(githubDeviceFlow("Iv1.x", async () => ({ status: 200, text: async () => assert.fail("never text()"), body: b2.body }), () => undefined, async () => undefined), ResponseTooLarge);
  assert.ok(b2.seen.cancelled && b2.seen.pulled <= MAX_RESPONSE + 3 * 64 * 1024);
  // Exactly at the cap is fine; one byte over isn't.
  const at = new Response("x".repeat(MAX_RESPONSE));
  assert.equal((await readCapped(at)).length, MAX_RESPONSE);
  await assert.rejects(readCapped(new Response("x".repeat(MAX_RESPONSE + 1))), ResponseTooLarge);
  // A stand-in without a stream (tests): text(), length checked.
  await assert.rejects(readCapped({ text: async () => "x".repeat(MAX_RESPONSE + 1) }), ResponseTooLarge);
  // Multi-byte text is counted in bytes, and decoded whole across chunk boundaries.
  assert.equal(await readCapped(new Response("é".repeat(1000))), "é".repeat(1000));
});
