/**
 * PR #8 commands through the real router, on the fake machine:
 *   sdrr update   refresh the agent copy + rack.json, rules, full self-test,
 *                 restart both services, before/after versions; refusals;
 *   sdrr rack     the admin view of every machine (device flow, GET /machines);
 *   no local overrides: an agent.json with a rack setting stops every command
 *                 that loads the config;
 *   status        shows the versions and an outdated machine's fix.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installedAgentDir, loadManifest, writeStatus, type Status } from "@sdrr/agent";
import { EXIT, main } from "../src/index.ts";
import { isolatedIO } from "../../agent/test/fakehost.ts";
import { seedAccounts, withTmp } from "../../agent/test/helpers.ts";
import { PERSON, TEST_STEPS_WITH_NFT, fakeMachine, rackSettings, scriptedWeb, type FakeMachineOptions } from "./machine.ts";
import { s5Like } from "./helpers.ts";

async function run(argv: string[], root: string, o: FakeMachineOptions = {}) {
  const sys = s5Like();
  const m = fakeMachine(root, o);
  sys.machine = m;
  let out = "", err = "";
  const code = await main(argv, sys, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err, m };
}

const MANIFEST = "etc/sd-runner-rack/install-manifest.json";
function seed(root: string): void {
  for (const d of ["etc/systemd/system", "var/lib", "opt", "run"]) mkdirSync(join(root, d), { recursive: true });
  seedAccounts(root);
}
const installedDir = (root: string) => installedAgentDir(loadManifest(join(root, MANIFEST))!)!;
const O: FakeMachineOptions = { steps: TEST_STEPS_WITH_NFT, ipForward: "0" };

// ---------------------------------------------------------------- update

test("update: a new rack.json -> new root-owned copy, rules verified, full self-test, both services restarted, before/after shown", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root, O)).code, EXIT.ok);
  const oldDir = installedDir(root);
  const v4 = rackSettings({ rack_config_version: 4, job_max_hours: 4 });
  const r = await run(["update"], root, { ...O, rackSettings: () => v4 });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.deepEqual([...r.out.matchAll(/^Step (\d)\/4: /gm)].map((x) => Number(x[1])), [1, 2, 3, 4]);
  assert.match(r.out, /before: agent 0\.0\.0 \(commit c0ffeec0ffee\), rack config version 3 \([0-9a-f]{12}\)\n {2}after: {2}agent 0\.0\.0 \(commit c0ffeec0ffee\), rack config version 4 \([0-9a-f]{12}\)/);
  assert.match(r.out, /Self-test: PASS/);
  const newDir = installedDir(root);
  assert.notEqual(newDir, oldDir, "a new content-addressed copy");
  assert.equal(readFileSync(join(root, newDir, "config/rack.json"), "utf8"), v4, "the new rack.json next to the new code");
  for (const unit of ["sdrr-agent.service", "sdrr-agent-net.service"]) {
    assert.match(readFileSync(join(root, "etc/systemd/system", unit), "utf8"), new RegExp(` ${newDir}/packages/agent/src/(main|net-main)\\.ts$`, "m"), unit);
    assert.ok(r.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === `restart ${unit}`), `${unit} restarted`);
  }
  // The self-test ran BEFORE any restart.
  const iRun = r.m.exec.calls.findIndex((c) => c.cmd === "docker" && c.args[2] === "run");
  const iRestart = r.m.exec.calls.findIndex((c) => c.cmd === "systemctl" && c.args[0] === "restart");
  assert.ok(iRun >= 0 && iRun < iRestart, "self-test first, restart after");
  // agent.json (this machine's values) is unchanged by an update.
  assert.match(readFileSync(join(root, "etc/sd-runner-rack/agent.json"), "utf8"), /"machine_id": "abcdefghij"/);
  // Removal still undoes everything, both copies included.
  assert.equal((await run(["remove"], root, O)).code, EXIT.ok);
  assert.ok(!existsSync(join(root, "opt/sdrr")));
}));

test("update: only a person at a terminal, outside CI (rule 6; negative cases)", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root, O)).code, EXIT.ok);
  for (const [probes, why] of [[{ stdinIsTTY: false }, /not running in a terminal/], [{ env: { CI: "true" } }, /CI is set/]] as const) {
    const r = await run(["update"], root, { ...O, enrollProbes: { ...PERSON, ...probes }, rackSettings: () => rackSettings({ rack_config_version: 4 }) });
    assert.equal(r.code, EXIT.refused, r.err);
    assert.match(r.err, why);
    assert.ok(!r.m.exec.calls.some((c) => c.cmd === "systemctl"), "nothing touched");
  }
}));

test("update: refusals (negative cases): not root, not enrolled, unpublished rack, runtime or network changed, a failed self-test", () => withTmp(async (root) => {
  assert.equal((await run(["update"], root, { uid: () => 1000 })).code, EXIT.refused);
  const none = await run(["update"], root);
  assert.equal(none.code, EXIT.problem);
  assert.match(none.err, /isn't enrolled/);
  seed(root);
  assert.equal((await run(["enroll"], root, O)).code, EXIT.ok);
  const dir = installedDir(root);
  const cases: Array<[string, string, number, RegExp]> = [
    ["unpublished", JSON.stringify({ rack_config_version: 0 }), EXIT.problem, /isn't published yet[\s\S]*Nothing was changed/],
    ["runtime changed", rackSettings({ rack_config_version: 4, runtime: "kata-qemu" }), EXIT.refused, /runtime changed \(gvisor -> kata-qemu\)[\s\S]*remove, then sudo \.\/setup\.sh/],
    ["network changed", rackSettings({ rack_config_version: 4, network: { job_subnet: "10.215.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: ["203.0.113.99"] } }), EXIT.refused, /network job_subnet changed/],
    ["foreign resolver", rackSettings({ rack_config_version: 4, network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["8.8.8.8"], wan4: [] } }), EXIT.problem, /resolvers may only be/],
  ];
  for (const [name, text, code, why] of cases) {
    const r = await run(["update"], root, { ...O, rackSettings: () => text });
    assert.equal(r.code, code, `${name}: ${r.err}`);
    assert.match(r.err, why, name);
    assert.equal(installedDir(root), dir, `${name}: nothing changed`);
    assert.ok(!r.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args[0] === "restart"), `${name}: nothing restarted`);
  }
  // The self-test fails after the copy: exit 1, the services are NOT restarted on the new version.
  const leaky = await run(["update"], root, { ...O, rackSettings: () => rackSettings({ rack_config_version: 4, job_max_hours: 2 }),
    knobs: { probeIO: isolatedIO({ tcp: async (ip) => (ip === "192.168.77.1" ? "connected" : "blocked") }) } });
  assert.equal(leaky.code, EXIT.problem);
  assert.match(leaky.out, /Self-test: FAIL[\s\S]*FAIL {2}tcp:router/);
  assert.match(leaky.err, /self-test FAILED: the services were NOT restarted/);
  assert.ok(!leaky.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args[0] === "restart"));
}));

// ---------------------------------------------------------------- no local overrides

test("no local overrides: an agent.json carrying a rack setting stops isolate, cache purge and update (the CLI refuses it)", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root, O)).code, EXIT.ok);
  const cfg = join(root, "etc/sd-runner-rack/agent.json");
  const local = JSON.parse(readFileSync(cfg, "utf8"));
  for (const [field, value] of [["runtime", "runc"], ["network", { resolvers: ["8.8.8.8"] }], ["broker_url", "https://evil.example"], ["mirrors", []]] as const) {
    writeFileSync(cfg, JSON.stringify({ ...local, [field]: value }));
    for (const argv of [["isolate", "--test"], ["cache", "purge"], ["update"]]) {
      const r = await run(argv, root, O);
      assert.notEqual(r.code, EXIT.ok, `${field}: ${argv.join(" ")}`);
      assert.match(r.err, /agent\.json: may hold only this machine's own values[\s\S]*must come from config\/rack\.json/, `${field}: ${argv.join(" ")}`);
    }
  }
  writeFileSync(cfg, JSON.stringify(local));
  assert.equal((await run(["isolate", "--test"], root, O)).code, EXIT.ok);
}));

// ---------------------------------------------------------------- rack

const SUMMARY = {
  machine_id: "abcdefghij", owner: "nico", status: "approved", labels: ["self-hosted", "sd-rack"], runtime: "gvisor",
  last_seen: "2026-11-19T12:00:00.000Z", enrolled_at: "2026-11-18T12:00:00.000Z",
  agent_version: "0.0.0", agent_commit: "c0ffee".repeat(6) + "abcd", rack_config_hash: "a".repeat(64), runner_version: "2.338.2", rack_config: "current",
};

test("rack: device flow, then GET /machines with the user token; a table with versions and current/outdated, and the fix", () => withTmp(async (root) => {
  const web = scriptedWeb({ machines: { status: 200, body: { machines: [SUMMARY, { ...SUMMARY, machine_id: "zyxwvutsrq", owner: "kr", rack_config: "outdated", agent_version: null, agent_commit: null, rack_config_hash: null }] } } });
  const r = await run(["rack"], root, { fetch: web.fetch, uid: () => 1000 });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.err, /Code: {2}WDJB-MJHT/, "the device code goes to stderr (stdout stays the table)");
  assert.match(r.out, /^MACHINE +OWNER +STATUS +RACK CONFIG +AGENT +RUNNER +LAST SEEN +LABELS$/m);
  assert.match(r.out, /^abcdefghij +nico +approved +current +0\.0\.0 c0ffeec +2\.338\.2 +2026-11-19T12:00:00\.000Z +self-hosted,sd-rack$/m);
  assert.match(r.out, /^zyxwvutsrq +kr +approved +outdated +\? /m);
  assert.match(r.out, /1 machine gets no jobs until updated \(zyxwvutsrq\): run \.\/setup\.sh update on that machine/);
  const calls = web.seen.map((s) => s.url.replace(/^https:\/\/[^/]+/, ""));
  assert.deepEqual(calls, ["/client-id", "/login/device/code", "/login/oauth/access_token", "/login/oauth/access_token", "/machines"]);
  assert.equal(web.seen.at(-1)!.headers["authorization"], "Bearer gho_scripted_user_token");
  const j = await run(["rack", "--json"], root, { fetch: scriptedWeb({ machines: { status: 200, body: { machines: [SUMMARY] } } }).fetch });
  assert.equal(JSON.parse(j.out).machines[0].rack_config, "current");
}));

test("rack: refusals (negative cases): not an org member (403), a malformed answer, an unpublished rack.json", () => withTmp(async (root) => {
  const forbidden = await run(["rack"], root, { fetch: scriptedWeb({ machines: { status: 403, body: { error: "forbidden", message: "not an active member of Saturday-Drive" } } }).fetch });
  assert.equal(forbidden.code, EXIT.problem);
  assert.match(forbidden.err, /broker 403 forbidden: not an active member/);
  const bad = await run(["rack"], root, { fetch: scriptedWeb({ machines: { status: 200, body: { machines: [{ ...SUMMARY, rack_config: "fine" }] } } }).fetch });
  assert.equal(bad.code, EXIT.problem);
  assert.match(bad.err, /bad_response/);
  const web = scriptedWeb();
  const unpublished = await run(["rack"], root, { fetch: web.fetch, rackSettings: () => JSON.stringify({ rack_config_version: 0 }) });
  assert.equal(unpublished.code, EXIT.problem);
  assert.match(unpublished.err, /isn't published yet/);
  assert.deepEqual(web.seen, [], "nothing asked of anyone");
}));

// ---------------------------------------------------------------- status

test("status: the versions this machine runs, and an outdated machine's fix", () => withTmp(async (root) => {
  const p = fakeMachine(root).paths;
  const st: Status = {
    schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "healthy", isolation: "ok",
    problems: ["OUTDATED: the broker gives this machine no jobs until it runs the rack's current config and agent (x). Fix: run ./setup.sh update on that machine"],
    paused: true, broker_status: "approved", runtime: "gvisor", flavors: ["base"], slots: [],
    versions: { agent: "0.0.0", commit: "c0ffee".repeat(6) + "abcd", rack_config_version: 3, rack_config_hash: "a".repeat(64) },
  };
  writeStatus(p.statusFile, st);
  const r = await run(["status"], root, { uid: () => 1000 });
  assert.equal(r.code, EXIT.ok);
  assert.match(r.out, /agent: +0\.0\.0 \(commit c0ffeec0ffee\)\n {2}rack: +config version 3 \(aaaaaaaaaaaa\)/);
  assert.match(r.out, /OUTDATED: +the broker gives this machine no jobs: run \.\/setup\.sh update/);
}));
