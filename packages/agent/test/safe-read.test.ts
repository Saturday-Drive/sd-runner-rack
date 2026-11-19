/**
 * Root reads files another account can plant (security review of PR #8,
 * finding 4): the machine key in /etc/sdrr-agent (sdrr-agent's directory,
 * read by root's `sdrr remove`) and the status file the net side writes
 * (read by `sdrr status`, often as root). Each must refuse a symlink and a
 * FIFO without following it or hanging (every test has a timeout: a
 * regression that blocks on the FIFO fails instead of hanging the suite).
 * Also: a re-run of enroll's writeNetKey over an old /etc/sdrr-agent that
 * sdrr-agent filled with symlinks never writes through them.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateMachineKey } from "@sdrr/shared";
import { KEY_FILE, NET_KEY_DIR, loadMachineKey } from "../src/config.ts";
import { writeNetKey } from "../src/enroll.ts";
import type { InstallCtx } from "../src/install/ctx.ts";
import { NotRegularFile, readRegularFileNoFollow } from "../src/safe-read.ts";
import { readStatus, writeStatus, type Status } from "../src/state.ts";
import { fakeExec, quietLog, withTmp } from "./helpers.ts";

const T = { timeout: 30_000 };
const mkfifo = (p: string) => assert.equal(spawnSync("mkfifo", [p]).status, 0, "mkfifo");
const SRC = new URL("../src/", import.meta.url).href;

/**
 * Call one reader on a FIFO in a CHILD node with a 5 s limit and return what
 * it printed. An open() that blocks on the FIFO blocks the whole process,
 * which no in-process test timeout can interrupt: in a child, a regression
 * fails this test instead of hanging the suite.
 */
function onFifo(call: "readRegularFileNoFollow" | "loadMachineKey" | "readStatus", path: string): string {
  const body = `
    const { readRegularFileNoFollow } = await import(process.env.SRC + "safe-read.ts");
    const { loadMachineKey } = await import(process.env.SRC + "config.ts");
    const { readStatus } = await import(process.env.SRC + "state.ts");
    try { const r = ${call}(process.env.P); console.log("RETURNED " + JSON.stringify(r)); }
    catch (e) { console.log("THREW " + e.message); }`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", body], { encoding: "utf8", timeout: 5_000, env: { ...process.env, SRC, P: path } });
  assert.ok(!r.error && r.signal === null, `${call} on a FIFO blocked (killed after 5 s): ${r.error?.message ?? r.signal}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const STATUS: Status = { schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "healthy", isolation: "ok",
  problems: [], paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base"], slots: [] };

test("readRegularFileNoFollow: a regular file is read with fstat's mode and owner; a symlink, a FIFO, a directory or an oversized file is refused", T, () => withTmp((dir) => {
  writeFileSync(join(dir, "f"), "x", { mode: 0o600 });
  const f = readRegularFileNoFollow(join(dir, "f"));
  assert.equal(f.data.toString(), "x");
  assert.equal(f.mode & 0o777, 0o600);
  assert.equal(f.uid, process.getuid!());
  symlinkSync(join(dir, "f"), join(dir, "link"));
  assert.throws(() => readRegularFileNoFollow(join(dir, "link")), (e: unknown) => e instanceof NotRegularFile && e.reason === "symlink");
  mkfifo(join(dir, "pipe"));
  assert.match(onFifo("readRegularFileNoFollow", join(dir, "pipe")), /^THREW .*pipe isn.t a regular file$/);
  mkdirSync(join(dir, "d"));
  assert.throws(() => readRegularFileNoFollow(join(dir, "d")), NotRegularFile);
  writeFileSync(join(dir, "big"), Buffer.alloc(2048));
  assert.throws(() => readRegularFileNoFollow(join(dir, "big"), 1024), (e: unknown) => e instanceof NotRegularFile && e.reason === "too-big");
  assert.throws(() => readRegularFileNoFollow(join(dir, "missing")), (e: unknown) => e instanceof NotRegularFile && e.reason === "unreadable" && /ENOENT/.test(e.message));
}));

test("machine key: a symlink planted where the key is (pointing at a real, valid key) is refused, never followed", T, () => withTmp(async (dir) => {
  const k = await generateMachineKey();
  const real = join(dir, "victim.key");
  writeFileSync(real, JSON.stringify({ machine_id: "abcdefghij", public_key: k.publicKey, private_key: k.privateKey }), { mode: 0o600 });
  assert.equal(loadMachineKey(real).machine_id, "abcdefghij", "the target itself is a good key");
  symlinkSync(real, join(dir, "machine.key"));
  assert.throws(() => loadMachineKey(join(dir, "machine.key")), /machine\.key is a symlink: refusing to use it as the machine key/);
}));

test("machine key: a FIFO planted where the key is is refused at once (no hang)", T, () => withTmp((dir) => {
  mkfifo(join(dir, "machine.key"));
  assert.match(onFifo("loadMachineKey", join(dir, "machine.key")), /^THREW .*isn't a regular file: refusing to use it as the machine key$/);
}));

test("status file: a symlink to a valid status file or a FIFO reads as no status (never followed, no hang)", T, () => withTmp((dir) => {
  const real = join(dir, "real-status.json");
  writeStatus(real, STATUS);
  assert.equal(readStatus(real)?.machine_id, "abcdefghij", "the target itself is a good status");
  symlinkSync(real, join(dir, "status.json"));
  assert.equal(readStatus(join(dir, "status.json")), null);
  mkfifo(join(dir, "fifo.json"));
  assert.equal(onFifo("readStatus", join(dir, "fifo.json")), "RETURNED null");
}));

test("writeNetKey over an old /etc/sdrr-agent full of planted symlinks writes only a fresh directory, never through a link", T, () => withTmp(async (root) => {
  const victimFile = join(root, "victim-file");
  const victimDir = join(root, "victim-dir");
  writeFileSync(victimFile, "untouched\n");
  mkdirSync(victimDir);
  const exec = fakeExec();
  const ctx: InstallCtx = { exec, root, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z") };
  // 1. The old directory holds the key as a symlink to a file root must not overwrite.
  mkdirSync(join(root, NET_KEY_DIR), { recursive: true });
  symlinkSync(victimFile, join(root, KEY_FILE));
  await writeNetKey(ctx, "NEW KEY\n");
  assert.equal(readFileSync(victimFile, "utf8"), "untouched\n", "the symlink's target is untouched");
  assert.ok(lstatSync(join(root, KEY_FILE)).isFile(), "the key is a fresh regular file");
  assert.equal(readFileSync(join(root, KEY_FILE), "utf8"), "NEW KEY\n");
  assert.equal(lstatSync(join(root, KEY_FILE)).mode & 0o777, 0o600);
  // chown never follows a link either.
  assert.ok(exec.calls.filter((c) => c.cmd === "chown").every((c) => c.args[0] === "-h"), JSON.stringify(exec.calls));
  // 2. The directory itself replaced by a symlink to another directory.
  rmSync(join(root, NET_KEY_DIR), { recursive: true });
  symlinkSync(victimDir, join(root, NET_KEY_DIR));
  await writeNetKey(ctx, "NEWER KEY\n");
  assert.deepEqual(spawnSync("ls", ["-A", victimDir], { encoding: "utf8" }).stdout, "", "nothing written into the link's target");
  assert.ok(lstatSync(join(root, NET_KEY_DIR)).isDirectory() && !lstatSync(join(root, NET_KEY_DIR)).isSymbolicLink());
  assert.equal(lstatSync(join(root, NET_KEY_DIR)).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(root, KEY_FILE), "utf8"), "NEWER KEY\n");
  assert.throws(() => readlinkSync(join(root, NET_KEY_DIR)));
}));
