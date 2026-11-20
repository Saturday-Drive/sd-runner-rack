/**
 * The cross-process mirrors lock (issue #27): exclusive, names its holder,
 * breaks a stale one safely, only the owner releases it, fails closed.
 * Two processes must never both believe they hold it (the races below).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MirrorLock, mirrorsLockPath, realLockFs, type LockFs } from "../src/mirror-lock.ts";
import { memLockFs, quietLog, withTmp } from "./helpers.ts";

const PATH = "/run/sdrr/mirrors.lock";
const NOW = Date.parse("2026-11-20T22:00:00Z");
/** A lock for pid `pid`; time moves only when it sleeps. */
function lockFor(fs: LockFs, pid: number, what: string, log = quietLog()) {
  let t = NOW;
  const sleeps: number[] = [];
  const lock = new MirrorLock({ fs, path: PATH, what, log, pid, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; } });
  return { lock, sleeps, log };
}
const record = (o: Partial<{ pid: number; started: string; nonce: string; what: string; since: string }> = {}) =>
  JSON.stringify({ pid: 999, started: "1", nonce: "n0", what: "sdrr cache purge", since: "2026-11-20T21:00:00.000Z", ...o });

test("exclusive between processes: the second holder is refused, naming the first; free again once released", async () => {
  const fs = memLockFs();
  const agent = lockFor(fs, 100, "the agent");
  const cli = lockFor(fs, 200, "sdrr cache purge");
  assert.deepEqual(await agent.lock.acquire(0), { ok: true });
  const rec = JSON.parse(fs.files.get(PATH)!);
  assert.deepEqual({ ...rec, nonce: typeof rec.nonce }, { pid: 100, started: "1", nonce: "string", what: "the agent", since: "2026-11-20T22:00:00.000Z" });
  assert.deepEqual(await cli.lock.acquire(0), { ok: false, why: "mirrors are locked by the agent (pid 100, since 2026-11-20T22:00:00.000Z)" });
  cli.lock.release(); // not its lock: nothing happens
  assert.ok(fs.files.has(PATH));
  agent.lock.release();
  assert.ok(!fs.files.has(PATH));
  assert.deepEqual(await cli.lock.acquire(0), { ok: true });
});

test("waits up to waitMs for the holder (time slept, at most 500 ms per poll), then refuses; a frozen clock still ends the wait", async () => {
  const fs = memLockFs();
  await lockFor(fs, 100, "the agent").lock.acquire(0);
  const cli = lockFor(fs, 200, "sdrr cache purge");
  assert.equal((await cli.lock.acquire(2_000)).ok, false);
  assert.equal(cli.sleeps.reduce((a, b) => a + b, 0), 2_000);
  assert.ok(cli.sleeps.every((s) => s <= 500 && s >= 1));
  let slept = 0;
  const frozen = new MirrorLock({ fs, path: PATH, what: "x", log: quietLog(), pid: 300, now: () => NOW, sleep: async (ms) => { slept += ms; } });
  assert.equal((await frozen.acquire(120_000)).ok, false);
  assert.equal(slept, 120_000);
  // The holder leaves while we wait: we get it.
  const fs2 = memLockFs();
  const holder = lockFor(fs2, 100, "the agent");
  await holder.lock.acquire(0);
  let waitedMs = 0;
  const waiter = new MirrorLock({ fs: fs2, path: PATH, what: "sdrr cache purge", log: quietLog(), pid: 200, sleep: async (ms) => { waitedMs += ms; if (waitedMs >= 1_000) holder.lock.release(); } });
  assert.deepEqual(await waiter.acquire(10_000), { ok: true });
  assert.equal(JSON.parse(fs2.files.get(PATH)!).pid, 200);
});

test("stale = gone, reused pid (another start time), unreadable, or our pid with another nonce: removed, said so, taken; a live holder never is", async () => {
  const cases: Array<[string, string, Parameters<typeof memLockFs>[0]]> = [
    ["its pid is gone", record(), { dead: new Set([999]) }],
    ["pid reused by another process", record({ started: "1" }), { starts: new Map([[999, "77777"]]) }],
    ["unreadable", "not json", {}],
    ["an old record format", JSON.stringify({ pid: 999, what: "x", since: "x" }), {}],
    ["our pid, an earlier lock", record({ pid: 100, nonce: "old" }), {}],
  ];
  for (const [why, seed, o] of cases) {
    const fs = memLockFs(o);
    fs.files.set(PATH, seed);
    const { lock, log } = lockFor(fs, 100, "the agent");
    assert.deepEqual(await lock.acquire(0), { ok: true }, why);
    assert.equal(JSON.parse(fs.files.get(PATH)!).nonce, lock.nonce, why);
    assert.ok(log.lines.some((l) => /removed \(stale\)/.test(l)), `${why}: ${log.lines.join("|")}`);
  }
  const live = memLockFs();
  live.files.set(PATH, record());
  assert.equal((await lockFor(live, 100, "the agent").lock.acquire(0)).ok, false);
  assert.equal(live.files.get(PATH), record(), "a live holder's lock is never touched");
});

test("RACE (review S1a): two processes break the same stale lock at once -> exactly one holds it, never both", async () => {
  const fs = memLockFs({ dead: new Set([999]) });
  fs.files.set(PATH, record());
  const a = lockFor(fs, 100, "the agent");
  const b = lockFor(fs, 200, "sdrr cache purge");
  // B judged the lock stale; right before B breaks it, A breaks it too and takes a fresh lock.
  let aResult: Awaited<ReturnType<MirrorLock["acquire"]>> | null = null;
  fs.beforeBreak = () => {
    fs.files.delete(PATH); // A's break
    fs.files.set(PATH, JSON.stringify({ pid: 100, started: "1", nonce: a.lock.nonce, what: "the agent", since: "x" })); // A's create
    aResult = { ok: true };
  };
  const rb = await b.lock.acquire(0);
  assert.deepEqual(aResult, { ok: true });
  assert.equal(rb.ok, false, "B must not also think it holds the lock");
  assert.match(rb.ok ? "" : rb.why, /mirrors are locked by the agent \(pid 100/);
  assert.equal(JSON.parse(fs.files.get(PATH)!).pid, 100, "A's fresh lock is still there");
  assert.ok(b.log.lines.some((l) => /changed while breaking a stale lock/.test(l)));
});

test("RACE (review S1b): a lock is never seen half-written (created in one step); an empty file is refused, not 'free'", async () => withTmp(async (dir) => {
  const p = mirrorsLockPath(join(dir, "run", "sdrr"));
  const rec = record({ pid: process.pid, nonce: "x" });
  assert.equal(realLockFs.create(p, rec), true);
  assert.equal(readFileSync(p, "utf8"), rec, "complete from the moment it exists");
  assert.deepEqual(readdirSync(join(dir, "run", "sdrr")), ["mirrors.lock"], "no temp file left behind");
  assert.equal(realLockFs.create(p, "other"), false);
  assert.equal(readFileSync(p, "utf8"), rec);
}));

test("realLockFs.breakStale: removes only what was judged stale; a lock that changed is put back", () => withTmp((dir) => {
  const p = join(dir, "mirrors.lock");
  writeFileSync(p, "old");
  assert.equal(realLockFs.breakStale(p, "old"), true);
  assert.equal(existsSync(p), false);
  writeFileSync(p, "fresh");
  assert.equal(realLockFs.breakStale(p, "old"), false, "it was replaced: not ours to break");
  assert.equal(readFileSync(p, "utf8"), "fresh", "put back");
  assert.deepEqual(readdirSync(dir), ["mirrors.lock"]);
  assert.equal(realLockFs.breakStale(join(dir, "gone"), "x"), false);
}));

test("fails closed: a symlink (review N1), an error, or a lock that keeps vanishing is a refusal; the work never runs without the lock", async () => {
  await withTmp(async (dir) => {
    const p = join(dir, "mirrors.lock");
    symlinkSync(join(dir, "nowhere"), p); // dangling: an exclusive create says EEXIST, a plain read says ENOENT
    const r = await new MirrorLock({ fs: realLockFs, path: p, what: "the agent", log: quietLog(), sleep: async () => {} }).acquire(0);
    assert.match(r.ok ? "" : r.why, /not a regular file/);
  });
  const broken: LockFs = { create: () => { throw new Error("EROFS: read-only file system"); }, read: () => null, breakStale: () => false, remove: () => {}, processStart: () => "1" };
  assert.match(((await lockFor(broken, 100, "the agent").lock.acquire(0)) as { why: string }).why, /couldn't take the mirrors lock .*EROFS/);
  const vanishing: LockFs = { create: () => false, read: () => null, breakStale: () => false, remove: () => {}, processStart: () => "1" };
  assert.match(((await lockFor(vanishing, 100, "the agent").lock.acquire(0)) as { why: string }).why, /keeps changing/, "bounded, never a busy loop");
  const fs = memLockFs();
  await lockFor(fs, 200, "sdrr cache purge").lock.acquire(0);
  let ran = false;
  assert.match(await lockFor(fs, 100, "the agent").lock.with(0, async () => { ran = true; return "done"; }, (why) => `refused: ${why}`), /^refused: mirrors are locked by sdrr cache purge/);
  assert.equal(ran, false);
});

test("with(): releases after the work, after a throw, and on a signal (onSignal), never someone else's lock", async () => {
  const fs = memLockFs();
  const { lock } = lockFor(fs, 100, "the agent");
  assert.equal(await lock.with(0, async () => { assert.ok(fs.files.has(PATH)); return "done"; }, () => "refused"), "done");
  assert.ok(!fs.files.has(PATH));
  await assert.rejects(lock.with(0, async () => { throw new Error("boom"); }, () => "refused"), /boom/);
  assert.ok(!fs.files.has(PATH), "released after a throw");
  // Ctrl-C while held: the installed handler releases it; uninstalled afterwards.
  let fire: (() => void) | null = null;
  let uninstalled = false;
  const sig = new MirrorLock({ fs, path: PATH, what: "sdrr cache purge", log: quietLog(), pid: 300, onSignal: (rel) => { fire = rel; return () => { uninstalled = true; }; } });
  await sig.with(0, async () => { assert.ok(fs.files.has(PATH)); fire!(); assert.ok(!fs.files.has(PATH), "the signal released it"); return 1; }, () => 0);
  assert.equal(uninstalled, true);
  // A released lock that someone else then took is never removed by the old owner.
  const a = lockFor(fs, 100, "the agent");
  await a.lock.acquire(0);
  a.lock.release();
  await lockFor(fs, 200, "sdrr cache purge").lock.acquire(0);
  a.lock.release();
  assert.equal(JSON.parse(fs.files.get(PATH)!).pid, 200);
});

test("realLockFs: 0600 lock, 0700 dir; our own process start time is read from /proc; a pid above pid_max is gone", () => withTmp((dir) => {
  const p = mirrorsLockPath(join(dir, "run", "sdrr"));
  assert.equal(realLockFs.create(p, "a"), true);
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "run", "sdrr")).mode & 0o777, 0o700);
  assert.equal(realLockFs.read(p), "a");
  realLockFs.remove(p);
  assert.equal(realLockFs.read(p), null);
  const me = realLockFs.processStart(process.pid);
  assert.ok(me !== null && /^\d*$/.test(me), String(me));
  if (existsSync("/proc/self/stat")) assert.match(me!, /^\d+$/, "a real start time on Linux");
  assert.equal(realLockFs.processStart(2 ** 22 + 12345), null);
}));

test("release() by an owner whose lock was replaced (judged stale and taken by another) never removes the new holder's lock", async () => {
  const fs = memLockFs();
  const a = lockFor(fs, 100, "the agent");
  await a.lock.acquire(0);
  // B took over (as if A had looked dead to B): the file now holds B's record.
  const bRecord = JSON.stringify({ pid: 200, started: "1", nonce: "b-nonce", what: "sdrr cache purge", since: "x" });
  fs.files.set(PATH, bRecord);
  a.lock.release();
  assert.equal(fs.files.get(PATH), bRecord, "B's lock stays");
  // Same pid, another nonce (an earlier MirrorLock of this process): not ours to remove either.
  const other = JSON.stringify({ pid: 100, started: "1", nonce: "someone-else", what: "the agent", since: "x" });
  const a2 = lockFor(fs, 100, "the agent");
  fs.files.delete(PATH);
  await a2.lock.acquire(0);
  fs.files.set(PATH, other);
  a2.lock.release();
  assert.equal(fs.files.get(PATH), other);
});
