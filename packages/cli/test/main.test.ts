import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, HELP, MACHINE_COMMANDS, main, parseFlags, printable, VERSION } from "../src/index.ts";
import { fakeDeps } from "../../scanner/test/helpers.ts";
import { s5Like, wslDev } from "./helpers.ts";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");

async function call(argv: string[], sys = s5Like()) {
  let out = "";
  let err = "";
  const code = await main(argv, sys, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err };
}

test("help and version", async () => {
  assert.deepEqual(await call(["--help"]), { code: EXIT.ok, out: HELP, err: "" });
  assert.equal((await call(["-h"])).code, EXIT.ok);
  assert.equal((await call(["help"])).code, EXIT.ok);
  const none = await call([]);
  assert.equal(none.code, EXIT.usage, "no command is a usage error");
  assert.equal(none.out, HELP);
  assert.deepEqual(await call(["--version"]), { code: EXIT.ok, out: `${VERSION}\n`, err: "" });
});

test("unknown command: exit 2, control characters never echoed", async () => {
  const r = await call(["frobnicate"]);
  assert.equal(r.code, EXIT.usage);
  assert.match(r.err, /unknown command 'frobnicate'/);
  const evil = await call(["\x1b]52;c;ZXZpbA==\x07"]);
  assert.ok(!evil.err.includes("\x1b"));
  assert.equal(printable("a\x1bb\x07c\x9b"), "a?b?c?");
});

test("every machine command is wired (nothing says \"not implemented\" any more)", async () => {
  assert.deepEqual(Object.keys(MACHINE_COMMANDS), ["enroll", "status", "pause", "resume", "remove", "isolate", "cache", "update", "rack"]);
  for (const cmd of Object.keys(MACHINE_COMMANDS)) {
    assert.match(HELP, new RegExp(`^  ${cmd} `, "m"), `${cmd} is in --help`);
    assert.doesNotMatch(HELP, /not in this build/);
  }
});

test("doctor: exit 0 when ready, 1 when not; --json and --profile are valid JSON", async () => {
  const ready = await call(["doctor", "--no-bench"]);
  assert.equal(ready.code, EXIT.ok);
  assert.match(ready.out, /Ready: this machine can host a runner/);
  const notReady = await call(["doctor", "--no-bench"], wslDev());
  assert.equal(notReady.code, EXIT.problem);
  const json = JSON.parse((await call(["doctor", "--json", "--no-bench"])).out);
  assert.equal(json.schema, 1);
  assert.equal(json.ready, true);
  const profile = JSON.parse((await call(["doctor", "--profile", "--no-bench"])).out);
  assert.equal(profile.checks, undefined);
  assert.deepEqual(profile.facts.arch, "x64");
});

test("flag errors are usage errors (exit 2)", async () => {
  assert.equal((await call(["doctor", "--frob"])).code, EXIT.usage);
  assert.equal((await call(["doctor", "stray"])).code, EXIT.usage);
  assert.equal((await call(["scan", "--timeout"])).code, EXIT.usage);
  assert.equal((await call(["scan", "--timeout", "-5"])).code, EXIT.usage);
  assert.equal((await call(["scan", "--concurrency", "99999"])).code, EXIT.usage);
  assert.match((await call(["scan", "--timeout", "abc"])).err, /--timeout must be a whole number/);
});

test("parseFlags", () => {
  assert.deepEqual(parseFlags(["--json", "--timeout", "500"], ["json"], ["timeout"]), { json: true, timeout: "500" });
  assert.throws(() => parseFlags(["--timeout", "--json"], ["json"], ["timeout"]), /needs a value/);
  assert.throws(() => parseFlags(["-j"], ["json"]), /unexpected argument/);
});

test("scan: guard refusal is exit 3 and nothing is probed", async () => {
  const sys = s5Like();
  const scanDeps = fakeDeps({ env: { GITHUB_ACTIONS: "true" } });
  sys.scan = scanDeps;
  const r = await call(["scan"], sys);
  assert.equal(r.code, EXIT.refused);
  assert.match(r.err, /refuses to run in CI/);
  assert.deepEqual(scanDeps.probed, []);
});

test("scan: a person at a terminal gets the report (fake LAN, no packets)", async () => {
  const sys = s5Like();
  sys.scan = fakeDeps({ tools: ["ip"], commands: {} });
  const r = await call(["scan", "--no-sweep", "--no-names"], sys);
  assert.equal(r.code, EXIT.ok);
  assert.match(r.out, /^sdrr scan: 0 devices found/);
  const j = JSON.parse((await call(["scan", "--no-sweep", "--json"], sys)).out);
  assert.deepEqual(j.candidates, []);
});

test("an unexpected error is exit 1 with the message", async () => {
  const sys = s5Like();
  sys.statfs = () => { throw new Error("disk exploded"); };
  const r = await call(["doctor", "--no-bench"], sys);
  assert.equal(r.code, EXIT.problem);
  assert.match(r.err, /disk exploded/);
});

// ---- The real binary, as a person would run it. These never reach a
// network: the guards refuse first, or the command only prints.

function sdrr(args: string[], env: Record<string, string> = {}) {
  // stdin is a pipe here, i.e. NOT a TTY, like a script or a CI job.
  return spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input: "", env: { PATH: process.env.PATH ?? "", ...env } });
}

test("real binary: --version, --help, unknown command", () => {
  assert.equal(sdrr(["--version"]).stdout, `${VERSION}\n`);
  assert.equal(sdrr(["--help"]).status, 0);
  assert.equal(sdrr(["nope"]).status, 2);
});

test("real binary: scan refuses without a TTY, and in CI (exit 3)", () => {
  const noTty = sdrr(["scan"]);
  assert.equal(noTty.status, 3);
  assert.match(noTty.stderr, /without a terminal/);
  const ci = sdrr(["scan"], { CI: "true" });
  assert.equal(ci.status, 3);
  assert.match(ci.stderr, /refuses to run in CI/);
});

test("real binary: enroll refuses without a TTY (exit 3), and --yes doesn't exist (exit 2)", () => {
  const r = sdrr(["enroll"]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /not running in a terminal/);
  const ci = sdrr(["enroll"], { CI: "true" });
  assert.equal(ci.status, 3);
  assert.match(ci.stderr, /CI is set/);
  const yes = sdrr(["enroll", "--yes"]);
  assert.equal(yes.status, 2);
  assert.match(yes.stderr, /a person confirms enrollment at the terminal/);
});

test("real binary: the root-only commands refuse without root (exit 3); status runs without root", () => {
  if (process.getuid?.() === 0) return; // only meaningful as a normal user
  for (const args of [["pause"], ["resume"], ["remove"], ["isolate", "--test"], ["cache", "purge"]]) {
    const r = sdrr(args);
    assert.equal(r.status, 3, args.join(" "));
    assert.match(r.stderr, /run it as root/);
  }
  const st = sdrr(["status", "--json"]);
  assert.ok(st.status === 0 || st.status === 1, st.stderr);
  assert.equal(typeof JSON.parse(st.stdout).enrolled, "boolean");
});
