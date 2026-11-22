import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TIMEOUT_CODE, realExec, must, CommandFailed } from "../src/sys.ts";
import { DOCKER_CLI_CONFIG, DOCKER_HOST, Docker, parseExitCode } from "../src/docker.ts";
import { collectDiag, makeScratch, readScratchJson, removeScratch, scratchPath, writeNewFile, writeRunnerConfig } from "../src/scratch.ts";
import { redact } from "../src/redact.ts";
import { RUNNER_CONFIG_FILES } from "@sdrr/shared";
import { tar, tarGz } from "../src/tar.ts";
import { dockerCalls, fakeExec, quietLog, withTmp } from "./helpers.ts";

// Fake secrets are built by concatenation so this file never contains a
// real-looking key or token (the project's write guard refuses those).
const FAKE_PEM = "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIB\n-----END " + "RSA PRIVATE KEY-----";
const FAKE_GH = "gh" + "s_" + "A".repeat(36);
const FAKE_PAT = "github" + "_pat_" + "x".repeat(40);

// ---------------------------------------------------------------- sys

test("realExec: no shell, captures output, timeout -> 124, undefined env vars are removed", async () => {
  const r = await realExec.run(process.execPath, ["-e", "console.log(process.argv[1]); console.error('e')", "$(id); `x`"]);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "$(id); `x`", "arguments reach the program verbatim (no shell)");
  assert.equal(r.stderr.trim(), "e");
  const t = await realExec.run(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], { timeoutMs: 200 });
  assert.equal(t.code, TIMEOUT_CODE);
  process.env.SDRR_TEST_VAR = "leak";
  const e = await realExec.run(process.execPath, ["-e", "console.log(process.env.SDRR_TEST_VAR ?? 'unset')"], { env: { SDRR_TEST_VAR: undefined } });
  delete process.env.SDRR_TEST_VAR;
  assert.equal(e.stdout.trim(), "unset");
  const big = await realExec.run(process.execPath, ["-e", "process.stdout.write('x'.repeat(100000))"], { maxOutput: 1000 });
  assert.equal(big.stdout.length, 1000);
  const missing = await realExec.run("/nonexistent/sdrr", []);
  assert.equal(missing.code, 127);
  await assert.rejects(must(realExec, process.execPath, ["-e", "process.exit(3)"]), CommandFailed);
});

// ---------------------------------------------------------------- docker

test("docker: every call targets the rack socket with a credential-free CLI config", async () => {
  const exec = fakeExec((c) => (c.args[2] === "ps" ? { stdout: "sdrr-job-0-aaa\nmy-sdrr-job-x\nsdrr-job-1-bbb\n" } : c.args[2] === "wait" ? { stdout: "0\n" } : undefined));
  const d = new Docker(exec);
  assert.deepEqual(await d.jobContainers(), ["sdrr-job-0-aaa", "sdrr-job-1-bbb"], "exact prefix only");
  assert.equal(await d.wait("sdrr-job-0-aaa", 1000), 0);
  assert.equal(await d.remove("sdrr-job-0-aaa"), false, "ps still lists it: not gone");
  await d.pull("ghcr.io/x/y@sha256:" + "a".repeat(64));
  for (const c of exec.calls) {
    assert.deepEqual(c.args.slice(0, 2), ["--host", DOCKER_HOST]);
    assert.equal(c.opts?.env?.DOCKER_CONFIG, DOCKER_CLI_CONFIG);
    assert.ok("DOCKER_HOST" in (c.opts?.env ?? {}) && c.opts?.env?.DOCKER_HOST === undefined, "DOCKER_HOST is cleared");
  }
  assert.deepEqual(dockerCalls(exec.calls).map((a) => a[0]), ["ps", "wait", "rm", "ps", "pull"]);
  await assert.rejects(d.run(["exec", "x"]), /expects `run/);
  await assert.rejects(d.networkCreate(["network", "rm", "x"]), /network create/);
});

test("#46 review: Docker.run and raw take no environment; the CLI child's env is exactly the three Docker variables (negative case)", async () => {
  const exec = fakeExec((c) => (c.args[2] === "run" ? { stdout: "cid\n" } : undefined));
  const d = new Docker(exec);
  // A typed caller can't pass one (typecheck fails if the parameter comes back) ...
  // @ts-expect-error Docker.run takes the run args only
  assert.equal(await d.run(["run", "img"], { SDRR_JIT_CONFIG: "SECRET-JIT" }), "cid");
  // @ts-expect-error Docker.raw takes args and a timeout only
  await d.raw(["ps"], 1000, { SDRR_JIT_CONFIG: "SECRET-JIT" });
  // ... and an untyped one gets nothing through: the extra argument is ignored.
  assert.equal(exec.calls.length, 2);
  for (const c of exec.calls) {
    assert.deepEqual(Object.keys(c.opts?.env ?? {}).sort(), ["DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_HOST"]);
    assert.ok(!JSON.stringify(c).includes("SECRET-JIT"));
  }
});

test("docker wait: 0 stays 0, garbage or CLI errors are failures, timeout is 'timeout'", async () => {
  assert.equal(parseExitCode("0\n"), 0);
  assert.equal(parseExitCode("137"), 137);
  assert.equal(parseExitCode(""), 1);
  assert.equal(parseExitCode("Error: no such container"), 1);
  const gone = new Docker(fakeExec(() => ({ code: 1, stderr: "No such container" })));
  assert.equal(await gone.wait("sdrr-job-x", 1000), 1, "a vanished container is a failed job, never success");
  const slow = new Docker(fakeExec(() => ({ code: TIMEOUT_CODE })));
  assert.equal(await slow.wait("sdrr-job-x", 1000), "timeout");
});

// ---------------------------------------------------------------- scratch

test("scratch: fresh per job, never reused, the writable dirs exist", () => withTmp((dir) => {
  const log = quietLog();
  const s = makeScratch(join(dir, "scratch"), "0-abc123", { uid: 61001, gid: 61001 }, { chown: null, log });
  for (const sub of ["work", "work/_home", "diag", "tmp", "cfg"]) assert.ok(statSync(join(s, sub)).isDirectory(), sub);
  assert.throws(() => makeScratch(join(dir, "scratch"), "0-abc123", { uid: 61001, gid: 61001 }, { chown: null, log }), /EEXIST/);
  assert.throws(() => makeScratch(join(dir, "scratch"), "../evil", { uid: 1, gid: 1 }, { chown: null, log }), /bad scratch id/);
  const owned: string[] = [];
  makeScratch(join(dir, "scratch"), "1-def456", { uid: 61001, gid: 61001 }, { chown: (p, u, g) => { owned.push(`${p}:${u}:${g}`); }, log });
  assert.ok(owned.every((o) => o.endsWith(":61001:61001")) && owned.length === 6);
  assert.ok(removeScratch(s, log) && !existsSync(s));
}));

test("#40 writeRunnerConfig: the files land in cfg, 0600, owned by the runner; never through a link, into a used dir or under an odd name (negative cases)", () => withTmp((dir) => {
  const log = quietLog();
  const owner = { uid: 61001, gid: 61001 };
  const files = [{ name: ".runner", bytes: Buffer.from("{\"a\":1}") }, { name: ".credentials", bytes: Buffer.from("{}") }, { name: ".credentials_rsaparams", bytes: Buffer.from("{}") }];
  const owned: string[] = [];
  const s = makeScratch(join(dir, "scratch"), "0-abc123", owner, { chown: null, log });
  writeRunnerConfig(s, files, owner, { chown: (p, u, g) => { owned.push(`${p}:${u}:${g}`); }, log });
  assert.equal(readFileSync(join(s, "cfg", ".runner"), "utf8"), "{\"a\":1}");
  for (const f of RUNNER_CONFIG_FILES) assert.equal(statSync(join(s, "cfg", f)).mode & 0o777, 0o600, f);
  assert.deepEqual(owned, RUNNER_CONFIG_FILES.map((f) => `${join(s, "cfg", f)}:61001:61001`));
  // A second write (cfg no longer fresh) is refused.
  assert.throws(() => writeRunnerConfig(s, files, owner, { chown: null, log }), /not empty/);
  // cfg replaced by a link: refused, nothing written at the target.
  const s2 = makeScratch(join(dir, "scratch"), "1-def456", owner, { chown: null, log });
  const target = join(dir, "elsewhere");
  mkdirSync(target);
  rmSync(join(s2, "cfg"), { recursive: true });
  symlinkSync(target, join(s2, "cfg"));
  assert.throws(() => writeRunnerConfig(s2, files, owner, { chown: null, log }), /not a plain directory/);
  assert.equal(readdirSync(target).length, 0);
  // A name that isn't a plain dot-file is refused.
  const s3 = makeScratch(join(dir, "scratch"), "2-ghi789", owner, { chown: null, log });
  assert.throws(() => writeRunnerConfig(s3, [{ name: "../../etc/x", bytes: Buffer.from("{}") }], owner, { chown: null, log }), /bad runner config file name/);
}));

test("#46 review: writeRunnerConfig takes exactly the three RUNNER_CONFIG_FILES, each once, on its own (negative cases)", () => withTmp((dir) => {
  const log = quietLog();
  const owner = { uid: 61001, gid: 61001 };
  const f = (name: string) => ({ name, bytes: Buffer.from("{}") });
  const all = RUNNER_CONFIG_FILES.map(f);
  let n = 0;
  const refused = (files: Array<{ name: string; bytes: Uint8Array }>, why: string) => {
    const s = makeScratch(join(dir, "scratch"), `${n++}-abc123`, owner, { chown: null, log });
    assert.throws(() => writeRunnerConfig(s, files, owner, { chown: null, log }), /bad runner config file names: want exactly \.runner, \.credentials, \.credentials_rsaparams, each once/, why);
    assert.deepEqual(readdirSync(join(s, "cfg")), [], `${why}: nothing written`);
  };
  refused([], "none");
  refused(all.slice(0, 2), "two of three");
  refused([...all, f(".runner")], "four, one twice");
  refused([all[0]!, all[1]!, f(".runner")], "three, one twice and one missing");
  refused([all[0]!, all[1]!, f(".netrc")], "three, one not a runner file (a valid dot-file name)");
  refused([...all, f(".env")], "the three plus another");
  // Any order of the three is fine.
  const s = makeScratch(join(dir, "scratch"), `${n++}-abc123`, owner, { chown: null, log });
  writeRunnerConfig(s, [...all].reverse(), owner, { chown: null, log });
  assert.deepEqual(readdirSync(join(s, "cfg")).sort(), [...RUNNER_CONFIG_FILES].sort());
}));

test("scratch reads never follow a job-planted symlink (negative cases)", () => withTmp((dir) => {
  const log = quietLog();
  const s = join(dir, "s"), secret = join(dir, "host-secret");
  mkdirSync(join(s, "tmp", "out"), { recursive: true });
  mkdirSync(secret);
  writeFileSync(join(secret, "config.json"), '{"auths":{"x":"SECRET"}}');
  writeFileSync(join(s, "tmp", "out", "ok.json"), '{"ok":true}');
  assert.deepEqual(readScratchJson(s, "tmp/out/ok.json", log), { ok: true });
  symlinkSync(secret, join(s, "tmp", "linked"));
  assert.equal(scratchPath(s, "tmp/linked", "dir", log), null);
  assert.equal(readScratchJson(s, "tmp/linked/config.json", log), null);
  symlinkSync(join(secret, "config.json"), join(s, "tmp", "out", "evil.json"));
  assert.equal(readScratchJson(s, "tmp/out/evil.json", log), null);
  assert.equal(scratchPath(s, "tmp/../../host-secret", "dir", log), null);
  assert.ok(log.lines.some((l) => /symlink/.test(l)));
  writeFileSync(join(s, "tmp", "out", "big.json"), "1".repeat(100));
  assert.equal(readScratchJson(s, "tmp/out/big.json", log, 10), null, "size cap");
}));

test("collectDiag: runner-named regular files only, capped, symlinks refused", () => withTmp((dir) => {
  const log = quietLog();
  const s = join(dir, "s");
  mkdirSync(join(s, "diag"), { recursive: true });
  writeFileSync(join(s, "diag", "Runner_20261119-1.log"), "runner log");
  writeFileSync(join(s, "diag", "Worker_20261119-1.log"), "x".repeat(50));
  writeFileSync(join(s, "diag", "notes.txt"), "ignored");
  writeFileSync(join(dir, "shadow"), "root:x:0:0");
  symlinkSync(join(dir, "shadow"), join(s, "diag", "Worker_evil.log"));
  const files = collectDiag(s, log, 30);
  assert.deepEqual(files.map((f) => f.name), ["Runner_20261119-1.log", "Worker_20261119-1.log"]);
  assert.equal(files[1]!.data.length, 20, "total cap 30 bytes: the second file keeps 20");
  assert.ok(files[1]!.truncated);
}));

test("writeNewFile: new file only, 0600, never through a symlink", () => withTmp((dir) => {
  writeNewFile(join(dir, "a"), "x");
  assert.equal(statSync(join(dir, "a")).mode & 0o777, 0o600);
  assert.throws(() => writeNewFile(join(dir, "a"), "y"), /EEXIST/);
  symlinkSync(join(dir, "target"), join(dir, "l"));
  assert.throws(() => writeNewFile(join(dir, "l"), "y"));
  assert.ok(!existsSync(join(dir, "target")));
}));

// ---------------------------------------------------------------- redact

test("redact: tokens, JWTs, auth headers, SAS signatures, secret fields, long blobs", () => {
  const jwt = "eyJ" + "a".repeat(20) + ".eyJ" + "b".repeat(20) + "." + "c".repeat(20);
  const s = redact([
    `token ${FAKE_GH}`, `Authorization: Bearer ${jwt}`, `https://x.blob.core.windows.net/c?sv=2024&sig=AbC%2Bdef&se=2026`,
    `{"AccessToken":"abc.def.ghi","name":"ok"}`, `ACTIONS_RUNTIME_TOKEN=${jwt}`, "A".repeat(250),
    FAKE_PEM, FAKE_PAT, "plain text stays",
  ].join("\n"));
  for (const leak of [FAKE_GH, jwt, "AbC%2Bdef", "abc.def.ghi", "A".repeat(250), "MIIB", FAKE_PAT]) assert.ok(!s.includes(leak), leak);
  assert.ok(s.includes('"name":"ok"') && s.includes("plain text stays") && s.includes("?sv=[REDACTED:sas]"));
});

test("#46 review: redact removes RSA key parameters (.credentials_rsaparams fields), leaves ordinary log lines alone", () => {
  // Fake, deterministic base64 of the lengths a 2048-bit key has: modulus/d 344,
  // p/q/dp/dq/inverseQ 172 (under the 200-character blob rule, so this rule is what catches them).
  // Base64 text with + and / in it (so the escaped forms below really escape something).
  const b64 = (seed: string, n: number) => (Buffer.from(seed.repeat(n)).toString("base64") + "+/").repeat(2).replace(/(.{7})/g, "$1+").slice(0, n);
  const v = { modulus: b64("m", 344), exponent: b64("e", 24), d: b64("d", 344), p: b64("p", 172), q: b64("q", 172), dp: b64("P", 172), dq: b64("Q", 172), inverseQ: b64("i", 171) + "=" };
  const json = JSON.stringify(v);
  const lines = [
    json,
    JSON.stringify(v, null, 2),
    JSON.stringify({ msg: json }), // escaped quotes: a JSON string inside a JSON log line
    `{"D": "${v.d.slice(0, 120)}`, // other case, cut-off line
    `{"dq":"${b64("x", 40).replace(/\+/g, "-").replace(/\//g, "_")}"}`, // base64url
    JSON.stringify(v).replace(/\+/g, "\\u002B"), // System.Text.Json's escaping of +
    JSON.stringify(v).replace(/\//g, "\\/"), // PHP json_encode's escaping of /
    JSON.stringify({ outer: JSON.stringify({ msg: json }) }), // JSON in JSON in JSON: \\\"p\\\"
  ];
  for (const line of lines) {
    const out = redact(line);
    for (const [k, val] of Object.entries(v)) {
      for (const piece of [val.slice(0, 40), val.slice(-40, -2)]) assert.ok(!out.includes(piece), `${k} leaked from: ${line.slice(0, 40)}`);
    }
    // Nothing of a value is left, escapes included (12+ value characters in a row, \\u002B or \\/ counting as one).
    assert.ok(!/(?:[A-Za-z0-9+/_-]|\\+u002[bB]|\\+\/){12,}/.test(out.replace(/REDACTED:field/g, "")), `no base64 left: ${out.slice(0, 160)}`);
    assert.match(out, /\[REDACTED:field\]/);
  }
  // The field names stay (so a log still says what was there).
  assert.match(redact(json), /"modulus":"\[REDACTED:field\]","exponent":"\[REDACTED:field\]","d":"\[REDACTED:field\]"/);
  // Ordinary lines: short values, numbers, prose, other keys with long values that aren't base64.
  for (const ok of [
    `{"p":"page-2","q":"search term","d":"2026-11-22"}`,
    `{"exponent": 2, "modulus": 97, "dp": null}`,
    "backoff exponent 1.5, modulus check ok, inverseQ not set",
    `{"name":"sdrr-job-0-abc123","dq":"short"}`,
    `{"description":"a long sentence that is clearly not base64 at all, with spaces"}`,
    `{"pp":"${"A".repeat(60)}","dd":"${"B".repeat(60)}"}`,
  ]) assert.equal(redact(ok), ok, ok);
});

// ---------------------------------------------------------------- tar

test("tar: the system tar lists and extracts it; only regular files with safe names", () => withTmp((dir) => {
  const gz = tarGz([{ name: "Runner_1.log", data: Buffer.from("hello\n") }, { name: "Worker_1.log", data: Buffer.alloc(1000, 65) }], 1_700_000_000);
  writeFileSync(join(dir, "a.tar.gz"), gz);
  const list = spawnSync("tar", ["-tvzf", join(dir, "a.tar.gz")], { encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^-rw-r--r-- 0\/0 +6 .* Runner_1\.log$/m);
  assert.match(list.stdout, /^-rw-r--r-- 0\/0 +1000 .* Worker_1\.log$/m);
  mkdirSync(join(dir, "x"));
  assert.equal(spawnSync("tar", ["-xzf", join(dir, "a.tar.gz"), "-C", join(dir, "x")]).status, 0);
  assert.equal(readFileSync(join(dir, "x", "Runner_1.log"), "utf8"), "hello\n");
  assert.ok(lstatSync(join(dir, "x", "Worker_1.log")).isFile());
  assert.throws(() => tar([{ name: "../etc/passwd", data: Buffer.alloc(1) }]), /unsupported name/);
  assert.throws(() => tar([{ name: "a/b", data: Buffer.alloc(1) }]), /unsupported name/);
}));
