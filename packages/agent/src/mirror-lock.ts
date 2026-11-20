/**
 * The one lock for every mirror lifecycle action (issue #27): the root
 * agent's MirrorManager.ensure() and quota rounds, and the CLI's
 * `sdrr cache purge` and its DNS-cache start (enroll, isolate --test).
 * They run in different processes, so an in-process chain isn't enough: a
 * preflight starting a mirror between a purge's `rm` and its `volume rm`
 * would keep the old (maybe poisoned) volume (CACHING C9).
 *
 * A file under the rack engine's root-only run dir (/run/sdrr, removed by
 * `sdrr remove`) holding its owner: pid, that process's start time, a random
 * nonce, what it is doing and since when.
 *
 * - Created in ONE step: the record is written to a private temp file, then
 *   hard-linked to the lock path (link fails if it exists). Nobody ever
 *   sees a half-written lock.
 * - Stale = its pid isn't running, or runs but is another process (its start
 *   time differs: pid reuse), or the record is ours by pid but not by nonce.
 *   A stale lock is broken by RENAMING it away and comparing what was renamed
 *   with what was judged stale: if they differ, a fresh lock was taken by
 *   someone else meanwhile; it is put back and we refuse. Two processes can
 *   therefore never both believe they hold it.
 * - Only the owner (same nonce) removes it. Any error refuses (fail closed).
 */

import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { printable } from "@sdrr/isolation";

export const MIRRORS_LOCK_FILE = "mirrors.lock";

/** Where the lock lives for a given run dir (AgentPaths.runDir, /run/sdrr on a machine). */
export const mirrorsLockPath = (runDir: string) => join(runDir, MIRRORS_LOCK_FILE);

export interface LockHolder { pid: number; started: string; nonce: string; what: string; since: string }

/** What the lock needs from the system (faked in tests). */
export interface LockFs {
  /** Create the lock with exactly `text`, atomically; false when one exists. Anything else throws. */
  create(path: string, text: string): boolean;
  /** Its text, or null when it's gone. Throws on anything else (a symlink included). */
  read(path: string): string | null;
  /**
   * Break a stale lock: rename it away, and remove it only if it still says
   * exactly `expected`. Otherwise put it back (if nothing took its place)
   * and return false: it was replaced by a fresh lock meanwhile.
   */
  breakStale(path: string, expected: string): boolean;
  /** Remove the lock (the owner's release). */
  remove(path: string): void;
  /** The start time of the running process `pid` ("" when unknown but running), or null when no such process. */
  processStart(pid: number): string | null;
}

/** Field 22 of /proc/<pid>/stat (start time in clock ticks since boot): different for a reused pid. */
function procStart(pid: number): string | null {
  let stat: string;
  try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return null;
    // No /proc (not Linux): fall back to "is it running".
    try { process.kill(pid, 0); return ""; } catch (k) { return (k as NodeJS.ErrnoException).code === "EPERM" ? "" : null; }
  }
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return rest[19] ?? "";
}

const tmpName = (path: string, tag: string) => `${path}.${tag}.${process.pid}.${randomBytes(6).toString("hex")}`;

export const realLockFs: LockFs = {
  create(path, text) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = tmpName(path, "new");
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try { linkSync(tmp, path); return true; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    } finally { rmSync(tmp, { force: true }); }
  },
  read(path) {
    let st;
    try { st = lstatSync(path); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
    if (!st.isFile()) throw new Error(`${path} is not a regular file (a symlink or something else was put there)`);
    try { return readFileSync(path, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  breakStale(path, expected) {
    const aside = tmpName(path, "stale");
    try { renameSync(path, aside); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; // someone else broke it: start over
      throw e;
    }
    let got: string | null = null;
    try { got = readFileSync(aside, "utf8"); } catch { /* unreadable: treat as changed */ }
    if (got === expected) { rmSync(aside, { force: true }); return true; }
    // A fresh lock was taken between our read and the rename: give it back.
    try { linkSync(aside, path); } catch { /* something already took its place: leave that one */ }
    rmSync(aside, { force: true });
    return false;
  },
  remove(path) { rmSync(path, { force: true }); },
  processStart: procStart,
};

function parseHolder(text: string | null): LockHolder | null {
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as Partial<LockHolder>;
    if (Number.isInteger(v.pid) && (v.pid as number) > 0 && typeof v.started === "string" && typeof v.nonce === "string"
      && typeof v.what === "string" && typeof v.since === "string") {
      return { pid: v.pid as number, started: v.started, nonce: v.nonce, what: printable(v.what, 80), since: printable(v.since, 40) };
    }
  } catch { /* not a lock record */ }
  return null;
}

export type Acquired = { ok: true } | { ok: false; why: string };

export interface MirrorLockOptions {
  fs: LockFs;
  path: string;
  /** Who takes it, as people should read it: "the agent", "sdrr cache purge". */
  what: string;
  log: (m: string) => void;
  pid?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * While held, release it if the process is interrupted (the CLI: Ctrl-C
   * during a long purge must not leave it behind). Returns the uninstaller.
   */
  onSignal?: (release: () => void) => () => void;
}

/** For the CLI: on SIGINT/SIGTERM release the lock, then exit as interrupted. */
export function releaseOnSignal(release: () => void): () => void {
  const handler = (sig: NodeJS.Signals) => { release(); process.exit(sig === "SIGINT" ? 130 : 143); };
  process.once("SIGINT", handler);
  process.once("SIGTERM", handler);
  return () => { process.off("SIGINT", handler); process.off("SIGTERM", handler); };
}

export class MirrorLock {
  readonly o: Required<Omit<MirrorLockOptions, "onSignal">> & Pick<MirrorLockOptions, "onSignal">;
  /** This instance's identity in the record: a lock with our pid but another nonce is not ours. */
  readonly nonce = randomBytes(8).toString("hex");
  private held = false;

  constructor(o: MirrorLockOptions) {
    this.o = { pid: process.pid, now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), ...o };
  }

  private stale(h: LockHolder | null): string | null {
    if (!h) return "unreadable";
    if (h.pid === this.o.pid) return h.nonce === this.nonce ? null : `left by an earlier lock of this process (${h.what})`;
    const started = this.o.fs.processStart(h.pid);
    if (started === null) return `its holder (pid ${h.pid}, ${h.what}) is gone`;
    if (h.started !== "" && started !== "" && started !== h.started) return `pid ${h.pid} is now another process (${h.what} is gone)`;
    return null;
  }

  /**
   * Take the lock, waiting up to `waitMs` for another holder (0: try once;
   * the wait is counted in time slept, so a clock that doesn't move can't
   * make it loop). Fails closed: any error, or a lock that keeps changing
   * under us, is a refusal with why.
   */
  async acquire(waitMs: number): Promise<Acquired> {
    const { fs, path } = this.o;
    if (this.held) return { ok: false, why: "this lock is already held by this process" };
    const text = JSON.stringify({ pid: this.o.pid, started: fs.processStart(this.o.pid) ?? "", nonce: this.nonce,
      what: this.o.what, since: new Date(this.o.now()).toISOString() });
    let waited = 0;
    // Retries without waiting (the lock vanished, or a stale one was broken)
    // are bounded; waiting on a live holder is bounded by waitMs instead.
    for (let churn = 0; ;) {
      if (churn > 20) return { ok: false, why: `the mirrors lock ${path} keeps changing; nothing was done` };
      try {
        if (fs.create(path, text)) { this.held = true; return { ok: true }; }
        const raw = fs.read(path);
        if (raw === null) { churn++; continue; } // released just now: try again
        const holder = parseHolder(raw);
        const stale = this.stale(holder);
        if (stale !== null) {
          churn++;
          if (fs.breakStale(path, raw)) this.o.log(`mirrors lock ${path}: ${stale}: removed (stale)`);
          else this.o.log(`mirrors lock ${path}: it changed while breaking a stale lock; trying again`);
          continue;
        }
        if (waited >= waitMs) return { ok: false, why: `mirrors are locked by ${holder!.what} (pid ${holder!.pid}, since ${holder!.since})` };
      } catch (e) {
        return { ok: false, why: `couldn't take the mirrors lock ${path}: ${printable(String((e as Error).message ?? e), 200)}` };
      }
      const ms = Math.min(500, waitMs - waited);
      await this.o.sleep(ms);
      waited += ms;
    }
  }

  /** Remove the lock if (and only if) it is this instance's (same nonce). */
  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      const raw = this.o.fs.read(this.o.path);
      const h = parseHolder(raw);
      if (h && h.pid === this.o.pid && h.nonce === this.nonce && raw !== null && !this.o.fs.breakStale(this.o.path, raw)) {
        this.o.log(`mirrors lock ${this.o.path}: changed while releasing it; left alone`);
      }
    } catch (e) {
      this.o.log(`mirrors lock ${this.o.path}: couldn't release it: ${printable(String((e as Error).message ?? e), 200)}`);
    }
  }

  /** Run `fn` holding the lock; `refused` when it can't be taken. Always released (on a signal too, with onSignal). */
  async with<T>(waitMs: number, fn: () => Promise<T>, refused: (why: string) => T): Promise<T> {
    const a = await this.acquire(waitMs);
    if (!a.ok) return refused(a.why);
    const off = this.o.onSignal?.(() => this.release());
    try { return await fn(); } finally { off?.(); this.release(); }
  }
}
