/**
 * The machine commands through the real router (main), against a fake
 * machine (test/machine.ts): success, refusal and usage-error cases for
 * each. The broker here is scripted; test/e2e runs the real one.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateMachineKey } from "@sdrr/shared";
import { loadManifest, parseLocalConfig, readRegularFileNoFollow, saveManifest, writeStatus, type Status } from "@sdrr/agent";
import { EXIT, main } from "../src/index.ts";
import { buildAgentConfig } from "../src/rack.ts";
import { isolatedIO } from "../../agent/test/fakehost.ts";
import { seedAccounts, withTmp } from "../../agent/test/helpers.ts";
import { FIXTURE_BRIDGE, FIXTURE_INET } from "../../isolation/test/listing-fixtures.ts";
import { canRead } from "../src/machine.ts";
import { planHash } from "../src/commands.ts";
import { PERSON, TEST_STEPS, TEST_STEPS_WITH_NFT, fakeMachine, rackSettings, scriptedWeb, type FakeMachineOptions } from "./machine.ts";
import { BASE_IMAGE, DOCKER_FORWARD_DROP, nftChains } from "../../agent/test/fakehost.ts";
import { FOREIGN_FORWARD_DROP } from "@sdrr/isolation";
import { s5Like, wslDev } from "./helpers.ts";

async function run(argv: string[], root: string, o: FakeMachineOptions = {}, sys = s5Like()) {
  const m = fakeMachine(root, o);
  sys.machine = m;
  let out = "", err = "";
  const code = await main(argv, sys, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err, m };
}

const dockerRuns = (calls: Array<{ cmd: string; args: string[] }>) => calls.filter((c) => c.cmd === "docker" && c.args[2] === "run");
const KEY = "etc/sdrr-agent/machine.key";
const MANIFEST = "etc/sd-runner-rack/install-manifest.json";

/** What the fake root holds before enroll (the parents the steps write into). */
function seed(root: string): void {
  for (const d of ["etc/systemd/system", "var/lib", "opt", "run"]) mkdirSync(join(root, d), { recursive: true });
  seedAccounts(root);
}

const STATUS: Status = {
  schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "healthy", isolation: "ok", problems: [],
  paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base", "node"],
  slots: [{ slot: 0, state: "running", runner_name: "sdrr-abcdefghij-0-3", since: "2026-11-19T09:59:00.000Z" }],
};

// ---------------------------------------------------------------- rack settings

test("rack settings: the config = rack.json + this machine's slots and lan; machine-decided or bad fields refused", async () => {
  const ok = await buildAgentConfig(rackSettings(), { ram_gib: 15.5 });
  assert.ok(ok.ok, ok.ok ? "" : ok.error);
  if (ok.ok) { assert.equal(ok.value.config.slots, 2); assert.deepEqual(ok.value.config.lan, { hosts: [], names: [] }); assert.equal(ok.value.rack.version, 3); }
  const small = await buildAgentConfig(rackSettings(), { ram_gib: 7.1 });
  assert.equal(small.ok && small.value.config.slots, 1);
  const bad: Array<[string | null, RegExp]> = [
    [null, /missing/],
    ["{", /invalid JSON/],
    ["[]", /must be a JSON object/],
    [rackSettings({ slots: 9 }), /"slots" is decided per machine/],
    [rackSettings({ rack_config_version: 0 }), /isn't published yet/],
    [JSON.stringify({ rack_config_version: 0 }), /isn't published yet/],
    [rackSettings({ lan: { hosts: ["192.168.1.5"], names: [] } }), /"lan" is decided per machine/],
    [rackSettings({ images: { base: null } }), /images/],
    [rackSettings({ images: { base: "ghcr.io/saturday-drive/sdrr-base:latest" } }), /images/],
    [rackSettings({ runtime: "runc" }), /runtime/],
    [rackSettings({ broker_url: "http://broker.test" }), /broker_url/],
    [rackSettings({ extra: true }), /unknown field "extra"/],
    [rackSettings({ network: { job_subnet: "10.214.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9"], wan4: [] } }), /overlap/],
    [rackSettings({ network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "8.8.8.8"], wan4: [] } }), /resolvers may only be 9\.9\.9\.9, 1\.1\.1\.2 \(THREAT-MODEL rule 4\), not 8\.8\.8\.8/],
  ];
  for (const [text, want] of bad) {
    const r = await buildAgentConfig(text, { ram_gib: 7.1 });
    assert.equal(r.ok, false, String(text));
    if (!r.ok) assert.match(r.error, want);
  }
});

// ---------------------------------------------------------------- enroll

test("enroll: doctor, plan, confirm, install, full self-test, key, device flow, pending; agent.json from rack.json", () => withTmp(async (root) => {
  seed(root);
  const web = scriptedWeb();
  const r = await run(["enroll"], root, { fetch: web.fetch });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, /This sets up the machine for the rack \(runtime gvisor, 1 slot, rack config version 3, broker https:\/\/broker\.test\)/);
  assert.match(r.out, /1\. Create the locked system user sdrr-agent/);
  assert.match(r.out, /2\. Create the rack's directories/);
  // Numbered phases, in order, each once.
  const steps = [...r.out.matchAll(/^Step (\d)\/7: /gm)].map((x) => Number(x[1]));
  assert.deepEqual(steps, [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(r.m.asked, ["Install all of this and enroll this machine? Type yes to continue: "], "one plan, one confirmation");
  // The device code, impossible to miss.
  assert.match(r.out, /\+-+\+\n {2}\| {2}Open: {2}https:\/\/github\.com\/login\/device +\|\n {2}\| {2}Code: {2}WDJB-MJHT +\|/);
  // The self-test as a PASS/FAIL list.
  assert.match(r.out, /Self-test: PASS\n {2}PASS {2}isolation rules loaded exactly as generated\n {2}PASS {2}the rack DNS cache is running\n {2}PASS {2}tcp:/);
  assert.doesNotMatch(r.out, /^ {2}FAIL/m);
  // The summary: who, what, what happens next, how to check and undo.
  assert.match(r.out, /machine id: +abcdefghij\n {2}owner: +nico\n {2}labels: +self-hosted, sd-rack, linux[^\n]*\n {2}slots: +1\n[\s\S]*waiting for a runner-rack-admins approval[\s\S]*Check it: +\.\/setup\.sh status\nUndo it: +\.\/setup\.sh remove/);
  const m = loadManifest(join(root, MANIFEST))!;
  assert.deepEqual(m.entries.map((e) => e.step), ["user", "dirs", "engine", "probe", "agent-code", "machine-key", "agent"]);
  assert.equal(statSync(join(root, KEY)).mode & 0o777, 0o600);
  // agent.json: this machine's values only (no rack setting), with its identity.
  const cfg = parseLocalConfig(readFileSync(join(root, "etc/sd-runner-rack/agent.json"), "utf8"));
  assert.ok(cfg.ok && cfg.value.slots === 1 && cfg.value.machine_id === "abcdefghij" && cfg.value.machine_public_key?.length === 43, JSON.stringify(cfg));
  assert.ok(!readFileSync(join(root, "etc/sd-runner-rack/agent.json"), "utf8").includes("broker"), "the broker URL lives in rack.json only");
  // rack.json went next to the code, verbatim.
  const dir = m.entries.find((e) => e.step === "agent-code")!.undo.find((u) => u.op === "rm-tree") as { path: string };
  assert.equal(readFileSync(join(root, dir.path, "config/rack.json"), "utf8"), rackSettings());
  // Both services, the net one as the locked user.
  assert.match(readFileSync(join(root, "etc/systemd/system/sdrr-agent-net.service"), "utf8"), /^User=sdrr-agent$/m);
  assert.match(readFileSync(join(root, "etc/passwd"), "utf8"), /^sdrr-agent:x:998:998:.*:\/nonexistent:\/usr\/sbin\/nologin$/m);
  // The full self-test ran in a job container, after the rules were verified.
  assert.ok(r.m.exec.calls.some((c) => c.cmd === "nft" && c.args.join(" ") === "list table inet sdrr"));
  // #25: first the rack DNS cache (enroll is before the agent, so nothing else starts it), then the self-test.
  assert.equal(dockerRuns(r.m.exec.calls).length, 2);
  assert.match(dockerRuns(r.m.exec.calls)[0]!.args.join(" "), /--label sdrr\.spec=[0-9a-f]{64} .*--name sdrr-mirror-dns .*--oom-score-adj -500 /);
  assert.match(dockerRuns(r.m.exec.calls)[1]!.args.join(" "), /--name sdrr-job-st-[0-9a-f]{10} /);
  assert.ok(existsSync(join(root, "var/lib/sdrr/mirrors/dns/unbound.conf")), "its config written under the machine's state dir");
  // Device flow before /enroll/finish; the user token is sent once and never written.
  assert.deepEqual(web.seen.map((s) => s.url.replace(/^https:\/\/[^/]+/, "")), ["/enroll/start", "/login/device/code", "/login/oauth/access_token", "/login/oauth/access_token", "/enroll/finish"]);
  assert.equal(web.seen.at(-1)!.headers["authorization"], "Bearer gho_scripted_user_token");
  for (const f of ["etc/sd-runner-rack/agent.json", MANIFEST, KEY]) assert.ok(!readFileSync(join(root, f), "utf8").includes("gho_scripted_user_token"), f);
}));

test("enroll: the wp-e2e image is pre-pulled only from the 8 GB RAM class (6.6 GiB: never; 7.1 GiB: yes)", async () => {
  const E2E_IMAGE = `ghcr.io/saturday-drive/sdrr-wp-e2e@sha256:${"e".repeat(64)}`;
  const settings = rackSettings({ images: { base: BASE_IMAGE, "wp-e2e": E2E_IMAGE } });
  for (const [kb, pulled] of [[6920000, false], [7445232, true]] as const) {
    await withTmp(async (root) => {
      seed(root);
      const sys = s5Like({ files: { "/proc/meminfo": `MemTotal:        ${kb} kB\n` } });
      // The test engine step doesn't pull; this step records what the real one (steps.ts) would pull: input.images.
      let pulls: string[] = [];
      const capture = { id: "capture", title: "Record the images the engine step pulls", apply: async (_c: unknown, input: { images: string[] }) => { pulls = [...input.images]; return []; } };
      const r = await run(["enroll"], root, { fetch: scriptedWeb().fetch, rackSettings: () => settings, steps: [...TEST_STEPS, capture] }, sys);
      assert.equal(r.code, EXIT.ok, r.err);
      assert.ok(pulls.includes(BASE_IMAGE), `${kb} kB: base pulled (${pulls.join(" ")})`);
      assert.equal(pulls.includes(E2E_IMAGE), pulled, `${kb} kB: wp-e2e ${pulled ? "" : "not "}pulled (${pulls.join(" ")})`);    });
  }
});

test("enroll: rule 6 refusals exit 3 before doctor, the plan or any network call (negative cases)", () => withTmp(async (root) => {
  const cases: Array<[Partial<FakeMachineOptions>, RegExp]> = [
    [{ enrollProbes: { ...PERSON, stdinIsTTY: false } }, /not running in a terminal/],
    [{ enrollProbes: { ...PERSON, stdoutIsTTY: false } }, /not running in a terminal/],
    [{ enrollProbes: { ...PERSON, env: { CI: "true" } } }, /CI is set/],
    [{ enrollProbes: { ...PERSON, env: { GITHUB_ACTIONS: "true" } } }, /GITHUB_ACTIONS is set/],
    [{ enrollProbes: { ...PERSON, uid: 1000 } }, /not running as root/],
  ];
  for (const [over, want] of cases) {
    const web = scriptedWeb();
    const sys = s5Like();
    const r = await run(["enroll"], root, { fetch: web.fetch, ...over }, sys);
    assert.equal(r.code, EXIT.refused, `${JSON.stringify(over)}: ${r.err}`);
    assert.match(r.err, want);
    assert.deepEqual(r.m.asked, [], "never asked");
    assert.deepEqual(web.seen, [], "nothing sent anywhere");
    assert.deepEqual(sys.ran, [], "doctor didn't even run");
    assert.ok(!existsSync(join(root, "etc")), "nothing installed");
  }
}));

// An attended Claude Code session on this machine (THREAT-MODEL rule 6): no TTY in
// Claude's shell, a `claude` ancestor with a terminal and no bypass flag.
const CLAUDE_TTY = 34816;
const ATTENDED = {
  ...PERSON, stdinIsTTY: false, stdoutIsTTY: false,
  ancestors: [{ pid: 20, comm: "bash", ttyNr: 0, argv: ["/bin/bash"], uids: { real: 1000, effective: 1000 } }, { pid: 10, comm: "claude", ttyNr: CLAUDE_TTY, argv: ["claude"], uids: { real: 1000, effective: 1000 } }],
};

test("enroll --claude: the plan first (nothing changed), then enrolls only with --plan-ok of exactly that plan", () => withTmp(async (root) => {
  seed(root);
  // Step 1: no --plan-ok: the plan and its hash, then stop (exit 3) before anything is installed or sent.
  let web = scriptedWeb();
  const first = await run(["enroll", "--claude"], root, { fetch: web.fetch, enrollProbes: ATTENDED });
  assert.equal(first.code, EXIT.refused, first.err);
  assert.match(first.out, /1\. Create the locked system user sdrr-agent/, "the real plan is printed");
  const m = first.out.match(/approve:\n {2}\.\/setup\.sh install --claude --plan-ok ([0-9a-f]{12})\n/);
  assert.ok(m, first.out);
  assert.deepEqual(first.m.asked, [], "no terminal question (there is no terminal)");
  assert.deepEqual(web.seen, [], "nothing sent anywhere");
  assert.ok(!existsSync(join(root, MANIFEST)), "nothing installed");
  // The hash is of the printed plan text.
  const planText = first.out.slice(first.out.indexOf("This sets up the machine"), first.out.indexOf("Nothing was changed by enroll"));
  assert.equal(planHash(planText), m![1]!);
  // A wrong (or stale) hash: stops again, says so (negative case).
  web = scriptedWeb();
  const stale = await run(["enroll", "--claude", "--plan-ok", "0123456789ab"], root, { fetch: web.fetch, enrollProbes: ATTENDED });
  assert.equal(stale.code, EXIT.refused);
  assert.match(stale.out, /The plan changed since --plan-ok 0123456789ab was approved/);
  assert.deepEqual(web.seen, []);
  // Step 2: the approved hash: enrolls.
  web = scriptedWeb();
  const r = await run(["enroll", "--claude", "--plan-ok", m![1]!], root, { fetch: web.fetch, enrollProbes: ATTENDED });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, new RegExp(`Confirmed in Claude Code: you approved exactly this plan \\(--plan-ok ${m![1]!}\\)`));
  assert.deepEqual(r.m.asked, []);
  assert.match(r.out, /Code: {2}WDJB-MJHT/, "the device code is printed for Claude to relay");
  assert.match(r.out, /waiting for a runner-rack-admins approval/);
}));

test("enroll --plan-ok: only with --claude, only a 12-hex hash (usage errors, negative cases)", () => withTmp(async (root) => {
  for (const args of [["enroll", "--plan-ok", "0123456789ab"], ["enroll", "--claude", "--plan-ok", "yes"], ["enroll", "--claude", "--plan-ok", "0123456789AB"]]) {
    const r = await run(args, root, { enrollProbes: ATTENDED });
    assert.equal(r.code, EXIT.usage, args.join(" "));
    assert.ok(!existsSync(join(root, "etc")));
  }
}));

test("enroll --claude: refused without an attended Claude Code session, and still in CI or not root (negative cases)", () => withTmp(async (root) => {
  const cases: Array<[Partial<FakeMachineOptions>, RegExp]> = [
    // The flag alone, from a plain script with no Claude Code above it.
    [{ enrollProbes: { ...ATTENDED, ancestors: [{ pid: 20, comm: "bash", ttyNr: 0, argv: ["bash"], uids: { real: 1000, effective: 1000 } }] } }, /not started from a Claude Code session/],
    [{ enrollProbes: { ...ATTENDED, ancestors: undefined } }, /not started from a Claude Code session/],
    // Headless: no terminal, or -p, or a bypass mode.
    [{ enrollProbes: { ...ATTENDED, ancestors: [{ pid: 10, comm: "claude", ttyNr: 0, argv: ["claude"], uids: { real: 1000, effective: 1000 } }] } }, /has no terminal/],
    [{ enrollProbes: { ...ATTENDED, ancestors: [{ pid: 10, comm: "claude", ttyNr: CLAUDE_TTY, argv: ["claude", "-p", "enroll"], uids: { real: 1000, effective: 1000 } }] } }, /started with -p/],
    // Claude Code as root (a root login on a VPS, sudo claude): no password step, refused (rule 6).
    [{ enrollProbes: { ...ATTENDED, ancestors: [{ pid: 10, comm: "claude", ttyNr: CLAUDE_TTY, argv: ["claude"], uids: { real: 0, effective: 0 } }] } }, /runs as root/],
    [{ enrollProbes: { ...ATTENDED, ancestors: [{ pid: 10, comm: "claude", ttyNr: CLAUDE_TTY, argv: ["claude", "--dangerously-skip-permissions"], uids: { real: 1000, effective: 1000 } }] } }, /dangerously-skip-permissions/],
    [{ enrollProbes: { ...ATTENDED, env: { CI: "true" } } }, /CI is set/],
    [{ enrollProbes: { ...ATTENDED, uid: 1000 } }, /not running as root/],
  ];
  for (const [over, want] of cases) {
    const web = scriptedWeb();
    const sys = s5Like();
    const r = await run(["enroll", "--claude"], root, { fetch: web.fetch, ...over }, sys);
    assert.equal(r.code, EXIT.refused, `${JSON.stringify(over)}: ${r.err}`);
    assert.match(r.err, want);
    assert.deepEqual(web.seen, [], "nothing sent anywhere");
    assert.deepEqual(sys.ran, [], "doctor didn't even run");
    assert.ok(!existsSync(join(root, "etc")), "nothing installed");
  }
  // Claude Code's shell without --claude: the terminal rule refuses, and says how.
  const r = await run(["enroll"], root, { enrollProbes: ATTENDED });
  assert.equal(r.code, EXIT.refused);
  assert.match(r.err, /not running in a terminal[\s\S]*--claude/);
}));

test("update --claude: the same attended check (negative case: no Claude Code above it)", () => withTmp(async (root) => {
  const r = await run(["update", "--claude"], root, { enrollProbes: { ...ATTENDED, ancestors: [] } });
  assert.equal(r.code, EXIT.refused, r.err);
  assert.match(r.err, /not started from a Claude Code session/);
  // Without --claude, Claude Code's shell (no TTY) is refused by the terminal rule, even with Claude Code above it.
  const t = await run(["update"], root, { enrollProbes: ATTENDED });
  assert.equal(t.code, EXIT.refused, t.err);
  assert.match(t.err, /not running in a terminal/);
}));

test("enroll: there is no --yes (usage error, exit 2); unknown flags too", () => withTmp(async (root) => {
  for (const flag of ["--yes", "-y", "--assume-yes", "--non-interactive"]) {
    const r = await run(["enroll", flag], root);
    assert.equal(r.code, EXIT.usage, flag);
    assert.match(r.err, /a person confirms enrollment at the terminal/);
    assert.deepEqual(r.m.asked, []);
  }
  const r = await run(["enroll", "--frob"], root);
  assert.equal(r.code, EXIT.usage);
  assert.ok(!existsSync(join(root, "etc")));
  assert.equal((await run(["enroll", "--help"], root)).code, EXIT.ok);
}));

test("enroll: no 'yes', no terminal answer, doctor not ready, or bad rack settings: nothing changed", () => withTmp(async (root) => {
  for (const answers of [["no"], [""], ["yess"], ["y"], ["yes please"], [null]]) {
    const web = scriptedWeb();
    const r = await run(["enroll"], root, { answers, fetch: web.fetch });
    assert.equal(r.code, EXIT.refused, String(answers));
    assert.match(r.err, /cancelled: nothing was changed/);
    assert.deepEqual(web.seen, []);
    assert.ok(!existsSync(join(root, MANIFEST)));
  }
  // Doctor's FAIL lines refuse enrollment (WSL is not a supported host).
  const wsl = await run(["enroll"], root, {}, wslDev());
  assert.equal(wsl.code, EXIT.refused);
  assert.match(wsl.err, /can't enroll yet[\s\S]*WSL/i);
  assert.ok(!existsSync(join(root, MANIFEST)));
  // Rack settings missing or unpinned: exit 1, never asked.
  for (const text of [null, rackSettings({ images: { base: null } })]) {
    const r = await run(["enroll"], root, { rackSettings: () => text });
    assert.equal(r.code, EXIT.problem);
    assert.match(r.err, /config\/rack\.json[\s\S]*Nothing was changed/);
    assert.deepEqual(r.m.asked, []);
  }
}));

test("enroll: a failing self-test stops before the broker and the key (exit 3, says how to undo)", () => withTmp(async (root) => {
  seed(root);
  const web = scriptedWeb();
  const leaky = await run(["enroll"], root, { fetch: web.fetch, knobs: { probeIO: isolatedIO({ tcp: async (ip) => (ip === "192.168.77.1" ? "connected" : "blocked") }) } });
  assert.equal(leaky.code, EXIT.refused);
  assert.match(leaky.err, /self-test failed[\s\S]*tcp:router[\s\S]*sudo sdrr remove/);
  assert.deepEqual(web.seen, []);
  assert.ok(!existsSync(join(root, KEY)));
  // Tampered rules fail it too.
  const tampered = await run(["enroll"], root, { fetch: web.fetch, knobs: { listing: { inet: FIXTURE_INET.replace("1.1.1.2, 9.9.9.9", "1.1.1.2, 8.8.8.8, 9.9.9.9"), bridge: FIXTURE_BRIDGE } } });
  assert.equal(tampered.code, EXIT.refused);
  assert.match(tampered.err, /rules: set resolvers4 differs/);
}));

test("enroll: the broker refusing the person (not an org member) is exit 1 and says how to undo what's installed", () => withTmp(async (root) => {
  seed(root);
  const web = scriptedWeb({ finish: { status: 403, body: { error: "forbidden", message: "not an active member of Saturday-Drive" } } });
  const r = await run(["enroll"], root, { fetch: web.fetch });
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /broker 403 forbidden: not an active member[\s\S]*Undo all of it with: \.\/setup\.sh remove/);
  assert.ok(!loadManifest(join(root, MANIFEST))!.entries.some((e) => e.step === "agent"), "the agent is never installed");
}));

// ---------------------------------------------------------------- status

test("status: not enrolled, healthy, unhealthy, invalid file; no root needed; --json", () => withTmp(async (root) => {
  const nonRoot = { uid: () => 1000, readable: canRead };
  const none = await run(["status"], root, nonRoot);
  assert.equal(none.code, EXIT.ok);
  assert.match(none.out, /isn't enrolled/);
  // Enrolled, but the root-only manifest can't be read and no status yet: never claims "not enrolled".
  const blind = await run(["status"], root, { uid: () => 1000, readable: () => false });
  assert.match(blind.out, /enrolled, but the agent hasn't reported yet/);
  const p = fakeMachine(root).paths;
  writeStatus(p.statusFile, STATUS);
  const ok = await run(["status"], root, nonRoot);
  assert.equal(ok.code, EXIT.ok, ok.err);
  assert.match(ok.out, /machine abcdefghij[\s\S]*approval: +approved[\s\S]*health: +healthy, isolation ok[\s\S]*slot 0: +running \(sdrr-abcdefghij-0-3\)/);
  const j = JSON.parse((await run(["status", "--json"], root, nonRoot)).out);
  assert.equal(j.status_file, "ok");
  assert.equal(j.agent.machine_id, "abcdefghij");
  writeStatus(p.statusFile, { ...STATUS, health: "unhealthy", isolation: "failed", problems: ["rules: table inet sdrr is missing"] });
  const sick = await run(["status"], root, nonRoot);
  assert.equal(sick.code, EXIT.problem);
  assert.match(sick.out, /isolation FAILED[\s\S]*- rules: table inet sdrr is missing/);
  // A tampered file is refused by the shared validator and never printed raw.
  const leak = ["ghs", "q".repeat(36)].join("_");
  writeFileSync(p.statusFile, JSON.stringify({ ...STATUS, note: leak }));
  const bad = await run(["status"], root, nonRoot);
  assert.equal(bad.code, EXIT.problem);
  assert.match(bad.out, /status file is INVALID/);
  assert.ok(!bad.out.includes(leak));
  assert.equal(JSON.parse((await run(["status", "--json"], root, nonRoot)).out).status_file, "invalid");
  assert.equal((await run(["status", "--frob"], root)).code, EXIT.usage);
}));

// ---------------------------------------------------------------- pause / resume

test("pause / resume: root only, enrolled only (never creates the config dir), flag file round trip", () => withTmp(async (root) => {
  const p = fakeMachine(root).paths;
  for (const cmd of ["pause", "resume"]) {
    const r = await run([cmd], root, { uid: () => 1000 });
    assert.equal(r.code, EXIT.refused, cmd);
    assert.match(r.err, new RegExp(`run it as root, through the installed copy \\(\\./setup\\.sh asks for sudo itself; sudo sdrr-setup ${cmd} is the same\\), never sudo with a CLI from a clone`));
    const n = await run([cmd], root);
    assert.equal(n.code, EXIT.problem);
    assert.match(n.err, /isn't enrolled/);
    assert.ok(!existsSync(join(root, "etc")), "nothing created on a machine that isn't enrolled");
    assert.equal((await run([cmd, "now"], root)).code, EXIT.usage);
  }
  saveManifest(p.manifestFile, { schema: 1, tool: "sdrr", created_at: "2026-11-19T10:00:00.000Z", entries: [] });
  const paused = await run(["pause"], root);
  assert.equal(paused.code, EXIT.ok);
  assert.ok(existsSync(p.pauseFile) && (statSync(p.pauseFile).mode & 0o777) === 0o600);
  writeStatus(p.statusFile, STATUS);
  assert.match((await run(["status"], root)).out, /paused: +yes/);
  assert.match((await run(["resume"], root)).out, /Resumed/);
  assert.ok(!existsSync(p.pauseFile));
  assert.match((await run(["resume"], root)).out, /Not paused/);
}));

// ---------------------------------------------------------------- remove

test("remove: revokes (signed), undoes every manifest entry, leaves the root as it was", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const web = scriptedWeb();
  const r = await run(["remove"], root, { fetch: web.fetch });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, /Revoked machine abcdefghij[\s\S]*Undid \d+ recorded changes[\s\S]*Everything sdrr enroll installed is removed/);
  const revoke = web.seen.find((s) => s.url.endsWith("/machines/abcdefghij/revoke"))!;
  assert.match(revoke.headers["x-sdrr-signature"] ?? "", /^[A-Za-z0-9_-]{80,}$/, "signed with the machine key");
  for (const gone of ["etc/sd-runner-rack", "etc/sdrr-agent", "var/lib/sdrr", "var/lib/sdrr-spool", "opt/sdrr", "run/sdrr-status", "run/sdrr-agent",
    "etc/systemd/system/sdrr-agent.service", "etc/systemd/system/sdrr-agent-net.service"]) assert.ok(!existsSync(join(root, gone)), gone);
  assert.ok(r.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === "stop sdrr-agent.service"));
  assert.ok(r.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === "stop sdrr-agent-net.service"));
  // The locked user is gone too.
  assert.doesNotMatch(readFileSync(join(root, "etc/passwd"), "utf8"), /^sdrr-agent:/m);
  assert.doesNotMatch(readFileSync(join(root, "etc/group"), "utf8"), /^sdrr-agent:/m);
  // Nothing left: a second remove says so.
  const again = await run(["remove"], root);
  assert.equal(again.code, EXIT.ok);
  assert.match(again.out, /Nothing to remove/);
}));

test("remove: refusals and failures (negative cases): non-root, broker unreachable, an undo that fails", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const nonRoot = await run(["remove"], root, { uid: () => 1000 });
  assert.equal(nonRoot.code, EXIT.refused);
  assert.ok(existsSync(join(root, KEY)), "nothing removed");
  assert.equal((await run(["remove", "--force"], root)).code, EXIT.usage);
  assert.ok(existsSync(join(root, KEY)));
  // The broker down: local cleanup still completes, exit 1 with what to do.
  const down = await run(["remove"], root, { fetch: async () => { throw new Error("ENOTFOUND broker.test"); } });
  assert.equal(down.code, EXIT.problem);
  assert.match(down.err, /couldn't revoke machine abcdefghij[\s\S]*ENOTFOUND[\s\S]*ask a rack admin/);
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack")), "local cleanup done anyway");
  // An undo action that can't run: exit 1, the manifest is kept for a re-run.
  const p = fakeMachine(root).paths;
  saveManifest(p.manifestFile, { schema: 1, tool: "sdrr", created_at: "2026-11-19T10:00:00.000Z", entries: [
    { step: "evil", title: "evil", at: "2026-11-19T10:00:00.000Z", undo: [{ op: "rm-tree", path: "/home/nico" }] },
  ] });
  const stuck = await run(["remove"], root);
  assert.equal(stuck.code, EXIT.problem);
  assert.match(stuck.err, /couldn't undo: evil: refusing to remove \/home\/nico[\s\S]*manifest is kept/);
  assert.ok(existsSync(p.manifestFile));
}));

test("remove: a container still in the rack's containerd namespace -> the rules are KEPT, exit 1, a re-run finishes once it's gone", () => withTmp(async (root) => {
  seed(root);
  const o: FakeMachineOptions = { steps: TEST_STEPS_WITH_NFT, ipForward: "0" };
  assert.equal((await run(["enroll"], root, o)).code, EXIT.ok);
  const r = await run(["remove"], root, { ...o, extraExec: (c) => (c.cmd === "ctr" ? { stdout: "4f2a9c0d1e\n" } : undefined) });
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /the isolation rules were KEPT, with everything installed before them, because a job might still be running:\s+1 container\(s\) still exist in the rack's containerd namespace sdrr \(4f2a9c0d1e\)[\s\S]*run \.\/setup\.sh remove again/);
  assert.ok(!r.m.exec.calls.some((c) => c.cmd === "systemctl" && c.args.join(" ") === "disable --now sdrr-nft.service"), "the rules' unit is never stopped");
  assert.ok(!r.m.exec.calls.some((c) => c.cmd === "sysctl" && c.args[0] === "-w"), "forwarding is left as it is");
  assert.ok(existsSync(join(root, "etc/sd-runner-rack/sdrr.nft")) && existsSync(join(root, MANIFEST)));
  const again = await run(["remove"], root, o);
  assert.equal(again.code, EXIT.ok, again.err); // the key went in the first run (newer than the rules): nothing to revoke now
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack")), again.err);
}));

test("remove: a machine key others can read is refused, reported, and the rest still undone", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const r = await run(["remove"], root, { keyFile: (p: string) => ({ ...readRegularFileNoFollow(p), mode: 0o100644, uid: 998 }) });
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /machine key: .*readable by others/);
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack")));
}));

test("remove: a symlink planted where the machine key was (by sdrr-agent, whose directory it is) is reported, never followed; the rest is still undone", { timeout: 20_000 }, () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const key = join(root, "etc/sdrr-agent/machine.key");
  const secret = join(root, "secret-elsewhere");
  writeFileSync(secret, readFileSync(key)); // a perfectly valid key, so only the no-follow rule can refuse it
  rmSync(key);
  symlinkSync(secret, key);
  // The real reader (O_NOFOLLOW + fstat), with the test's owner taken as root.
  const r = await run(["remove"], root, { keyFile: (p: string) => ({ ...readRegularFileNoFollow(p), uid: 0 }) });
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /machine key: .*machine\.key is a symlink: refusing to use it/);
  assert.ok(!r.out.includes("Revoked machine"), "nothing was revoked with a key read through a link");
  assert.ok(!existsSync(join(root, "etc/sd-runner-rack")));
}));

// ---------------------------------------------------------------- isolate --test

test("isolate --test: usage, root, enrolled; passes when isolated, fails (exit 1) on tampered rules or a leaky network", () => withTmp(async (root) => {
  assert.equal((await run(["isolate"], root)).code, EXIT.usage);
  assert.equal((await run(["isolate", "--fix"], root)).code, EXIT.usage);
  assert.equal((await run(["isolate", "--test"], root, { uid: () => 1000 })).code, EXIT.refused);
  const none = await run(["isolate", "--test"], root);
  assert.equal(none.code, EXIT.problem);
  assert.match(none.err, /isn't enrolled/);
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const ok = await run(["isolate", "--test"], root);
  assert.equal(ok.code, EXIT.ok, ok.err);
  assert.match(ok.out, /Isolation OK/);
  assert.ok(!ok.m.exec.calls.some((c) => c.cmd === "nft" && c.args[0] === "-f"), "it only tests: rules are never re-applied");
  const rules = await run(["isolate", "--test"], root, { knobs: { listing: { inet: FIXTURE_INET, bridge: "" } } });
  assert.equal(rules.code, EXIT.problem);
  assert.match(rules.err, /Isolation FAILED[\s\S]*rules: table bridge sdrr is missing/);
  assert.equal(dockerRuns(rules.m.exec.calls).length, 0, "no self-test container when the rules are wrong");
  const leaky = await run(["isolate", "--test"], root, { knobs: { probeIO: isolatedIO({ tcp: async (ip) => (ip === "192.168.77.1" ? "connected" : "blocked") }) } });
  assert.equal(leaky.code, EXIT.problem);
  assert.match(leaky.err, /self-test: check tcp:router failed/);
}));

test("enroll + isolate --test with the real sysctl and nft steps: the CLI expects the drop exactly as the nft step and the agent decide it", () => withTmp(async (root) => {
  const docker = nftChains([DOCKER_FORWARD_DROP]);
  // [ip_forward before enroll, the host's firewall now, drop expected]
  const cases: Array<[string, string, boolean]> = [["1", docker, false], ["1", nftChains(), true], ["0", docker, true], ["0", nftChains(), true]];
  for (const [fwd, chains, drop] of cases) {
    rmSync(root, { recursive: true, force: true });
    seed(root);
    const o: FakeMachineOptions = { steps: TEST_STEPS_WITH_NFT, ipForward: fwd, knobs: { chains } };
    const e = await run(["enroll"], root, o);
    // Before the fix, a recorded "1" + Docker made enroll fail its own self-test here (the CLI demanded a drop that wasn't loaded).
    assert.equal(e.code, EXIT.ok, `ip_forward ${fwd}, drop ${drop}: ${e.err}`);
    assert.deepEqual(loadManifest(join(root, MANIFEST))!.entries.map((x) => x.step).slice(0, 4), ["user", "dirs", "sysctl", "nft"]);
    assert.equal(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FOREIGN_FORWARD_DROP), drop);
    const iso = await run(["isolate", "--test"], root, o);
    assert.equal(iso.code, EXIT.ok, `ip_forward ${fwd}, drop ${drop}: ${iso.err}`);
  }
}));

test("isolate --test: Docker's FORWARD drop went away since the rules were loaded -> FAILED, saying the drop is expected (negative case)", () => withTmp(async (root) => {
  seed(root);
  const o: FakeMachineOptions = { steps: TEST_STEPS_WITH_NFT, ipForward: "1", knobs: { chains: nftChains([DOCKER_FORWARD_DROP]) } };
  assert.equal((await run(["enroll"], root, o)).code, EXIT.ok);
  // The owner uninstalls Docker; the loaded rules (no drop) are now wrong until the agent's next preflight.
  const r = await run(["isolate", "--test"], root, { ...o, knobs: { chains: nftChains() } });
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /rules: chain forward lacks: iifname != \{ "sdrr0", "sdrr-svc" \}/);
  assert.match(r.err, /foreign forwarding expected dropped: IPv4 forwarding was on before enroll, but no other firewall drops forwarded traffic/);
  assert.equal(dockerRuns(r.m.exec.calls).length, 0, "no self-test container when the rules are wrong");
  // nft can't list the chains: the drop is expected too (fail closed).
  const blind = await run(["isolate", "--test"], root, { ...o, knobs: { chainsFail: true } });
  assert.equal(blind.code, EXIT.problem);
  assert.match(blind.err, /foreign forwarding expected dropped/);
}));

// ---------------------------------------------------------------- cache purge

test("cache purge: usage, root, enrolled; wipes each mirror; uninstalled mirrors are fine, real failures exit 1", () => withTmp(async (root) => {
  assert.equal((await run(["cache"], root)).code, EXIT.usage);
  assert.equal((await run(["cache", "wipe"], root)).code, EXIT.usage);
  assert.equal((await run(["cache", "purge", "--all"], root)).code, EXIT.usage);
  assert.equal((await run(["cache", "purge"], root, { uid: () => 1000 })).code, EXIT.refused);
  assert.match((await run(["cache", "purge"], root)).err, /isn't enrolled/);
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  // Every docker call succeeds: each mirror's container and data volume go.
  const calls: string[][] = [];
  const ok = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "docker" ? (calls.push(c.args), {}) : undefined) });
  assert.equal(ok.code, EXIT.ok, ok.err);
  assert.match(ok.out, /npm: cache emptied[\s\S]*Cache purged/);
  assert.ok(calls.some((a) => a.join(" ").endsWith("volume rm -f sdrr-mirror-npm-data")), JSON.stringify(calls));
  // Never a host directory: the data lives in the rack engine's volumes only.
  assert.ok(!calls.some((a) => a.some((x) => x.startsWith("/var/lib/sdrr/mirrors"))));
  // Nothing installed yet: "no such container/volume" is fine.
  // (stop/rm/volume rm say "no such ..."; the start of a mirror that may run still works).
  const missing = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd !== "docker" ? undefined
    : c.args.includes("run") || c.args.includes("pull") ? {} : { code: 1, stderr: "Error response from daemon: No such container: x" }) });
  assert.equal(missing.code, EXIT.ok, missing.err);
  // A real failure (the engine is down while removing a volume) exits 1 and names it.
  const broken = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "docker" && c.args.includes("volume") ? { code: 1, stderr: "Cannot connect to the Docker daemon" } : c.cmd === "docker" ? {} : undefined) });
  assert.equal(broken.code, EXIT.problem);
  assert.match(broken.err, /rm-volume failed: Cannot connect/);
}));

test("cache purge: refused (exit 3, nothing purged or started) unless the isolation rules are loaded as generated", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  for (const [why, knobs] of [
    ["bridge table missing", { listing: { inet: FIXTURE_INET, bridge: "" } }],
    ["inet table changed", { listing: { inet: FIXTURE_INET.replace(/counter packets \d+ bytes \d+ drop/, "accept"), bridge: FIXTURE_BRIDGE } }],
  ] as const) {
    const docker: string[][] = [];
    const r = await run(["cache", "purge"], root, { knobs, extraExec: (c) => (c.cmd === "docker" ? (docker.push(c.args), {}) : undefined) });
    assert.equal(r.code, EXIT.refused, `${why}: ${r.err}`);
    assert.match(r.err, /isolation rules aren't loaded as generated, so no mirror is \(re\)started[\s\S]*Nothing was purged/);
    assert.deepEqual(docker, [], `${why}: no docker call at all`);
  }
  // nft itself failing: refused too.
  const nftDown = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "nft" && c.args[0] === "list" ? { code: 1, stderr: "Error: No such file or directory" } : c.cmd === "docker" ? {} : undefined) });
  assert.equal(nftDown.code, EXIT.refused);
  // Loaded: it goes ahead (and checked the rules first).
  const ok = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "docker" ? {} : undefined) });
  assert.equal(ok.code, EXIT.ok, ok.err);
  const firstDocker = ok.m.exec.calls.findIndex((c) => c.cmd === "docker");
  const lastNft = ok.m.exec.calls.findLastIndex((c) => c.cmd === "nft" && c.args[0] === "list");
  assert.ok(lastNft >= 0 && lastNft < firstDocker, "rules verified before any mirror is touched");
}));

test("every machine command answers --help without touching the machine", () => withTmp(async (root) => {
  for (const argv of [["enroll", "--help"], ["status", "--help"], ["pause", "--help"], ["resume", "--help"], ["remove", "--help"], ["isolate", "--help"], ["cache", "--help"], ["cache", "purge", "--help"], ["update", "--help"], ["rack", "--help"]]) {
    const r = await run(argv, root, { uid: () => 1000 });
    assert.equal(r.code, EXIT.ok, argv.join(" "));
    assert.match(r.out, /^sdrr 0\.0\.0/);
    assert.deepEqual(r.m.exec.calls, []);
  }
  assert.ok(!existsSync(join(root, "etc")));
}));

test("canRead (status without root): an absent dir is plainly absent; a root-only file isn't readable", () => withTmp((dir) => {
  assert.equal(canRead(join(dir, "etc/sd-runner-rack/install-manifest.json")), true, "no config dir: not enrolled, and we can tell");
  mkdirSync(join(dir, "cfg"));
  writeFileSync(join(dir, "cfg/m.json"), "{}");
  assert.equal(canRead(join(dir, "cfg/m.json")), true);
  if (process.getuid?.() === 0) return; // root reads everything
  chmodSync(join(dir, "cfg/m.json"), 0o000);
  assert.equal(canRead(join(dir, "cfg/m.json")), false);
  chmodSync(join(dir, "cfg/m.json"), 0o600);
}));

// Machine keys are real Ed25519 keys (the CLI signs revoke with them).
test("an enrolled key is a real Ed25519 key the broker client can sign with", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const k = JSON.parse(readFileSync(join(root, KEY), "utf8"));
  assert.equal(k.public_key.length, (await generateMachineKey()).publicKey.length);
}));

test("#25: the rack DNS cache that won't start fails isolate --test and enroll, before any self-test container (negative cases)", () => withTmp(async (root) => {
  const noDns = { extraExec: (c: { cmd: string; args: string[] }) => (c.cmd === "docker" && c.args.includes("run") && c.args.includes("sdrr-mirror-dns") ? { code: 125, stderr: "Error response from daemon: unknown runtime" } : undefined) };
  seed(root);
  const enrolled = await run(["enroll"], root, noDns);
  assert.notEqual(enrolled.code, EXIT.ok, "no machine is registered without its DNS cache");
  assert.match(enrolled.out + enrolled.err, /mirrors: the rack DNS cache isn't running: couldn't start it: Error response from daemon: unknown runtime/);
  assert.ok(!dockerRuns(enrolled.m.exec.calls).some((c) => c.args.join(" ").includes("sdrr-job-st-")), "the self-test never ran");
  assert.equal((await run(["enroll"], root)).code, EXIT.ok, "with a working engine it enrolls");
  const iso = await run(["isolate", "--test"], root, noDns);
  assert.equal(iso.code, EXIT.problem);
  assert.match(iso.err, /Isolation FAILED[\s\S]*mirrors: the rack DNS cache isn't running/);
  assert.match(iso.out + iso.err, /FAIL {2}the rack DNS cache is running/);
  assert.ok(!dockerRuns(iso.m.exec.calls).some((c) => c.args.join(" ").includes("sdrr-job-st-")));
}));

test("#27: cache purge waits for the mirrors lock, then refuses (exit 1), naming the holder, and purges nothing; a stale lock is cleared", () => withTmp(async (root) => {
  seed(root);
  assert.equal((await run(["enroll"], root)).code, EXIT.ok);
  const lock = join(root, "run/sdrr/mirrors.lock");
  // The agent holds it (a live pid: 1 always exists).
  writeFileSync(lock, JSON.stringify({ pid: 1, started: "", nonce: "n", what: "the agent", since: "2026-11-19T10:00:00.000Z" }));
  const calls: string[][] = [];
  const held = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "docker" ? (calls.push(c.args), {}) : undefined) });
  assert.equal(held.code, EXIT.problem);
  assert.match(held.err, /sdrr cache purge: nothing was purged: mirrors are locked by the agent \(pid 1, since 2026-11-19T10:00:00\.000Z\)\nTry again once/);
  assert.doesNotMatch(held.out, /cache emptied|Cache purged/, "never says a cache was emptied when nothing was purged (review S2)");
  assert.ok(!calls.some((a) => a.includes("volume") || a.includes("run")), "nothing removed or started");
  assert.ok(existsSync(lock), "someone else's lock is never removed");
  // Its holder is gone: stale, cleared, and the purge runs (and releases the lock).
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 4321, started: "1", nonce: "n", what: "the agent", since: "x" }));
  const ok = await run(["cache", "purge"], root, { extraExec: (c) => (c.cmd === "docker" ? {} : undefined) });
  assert.equal(ok.code, EXIT.ok, ok.err);
  assert.match(ok.out, /Cache purged/);
  assert.ok(!existsSync(lock), "released");
}));
