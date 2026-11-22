/**
 * Per-job scratch space (docs/SANDBOX.md "Job scratch space on the SSD, never
 * in RAM"): a fresh directory under /var/lib/sdrr/scratch/<job> for the
 * runner's _work, _diag, /tmp and _cfg (its config files from the JIT
 * config, writeRunnerConfig), deleted with the container.
 *
 * Ported from bench/lib/core.ts (makeScratch, scratchPath, readScratchJson,
 * copyJobLog, removeScratch; reviewed there). The job owns everything in its
 * scratch and the agent runs as root, so the agent NEVER follows a path the
 * job could have redirected: every component is lstat'ed, symlinks are
 * refused, files are opened O_NOFOLLOW, reads and copies are capped, and
 * copies are made as new 0600 files (a setuid bit the job set never survives).
 * Race-free in practice: these reads happen after the job's container is
 * gone, so nothing is left that could swap a path between check and use.
 * The one exception is jobStarted (#40 B1), which lists the names in a LIVE
 * container's `diag` (its own bind-mount target, which the job can't
 * replace): it opens nothing, and its answer is latched before any job code
 * runs.
 */

import { randomBytes } from "node:crypto";
import {
  chownSync, closeSync, constants as FS, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, writeSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { RUNNER_CONFIG_FILES } from "@sdrr/shared";
import { SCRATCH_MOUNTS, printable } from "@sdrr/isolation";

/**
 * Subdirectories of a job's scratch that the job writes (mounted rw). `cfg`
 * holds the runner's config files (writeRunnerConfig); the tool cache is the
 * image's read-only /opt/hostedtoolcache, never scratch (#40).
 */
export const WRITABLE = ["work", "work/_home", "diag", "tmp", "cfg"] as const;

export interface ScratchOwner { uid: number; gid: number }
export interface ScratchDeps {
  /** chown, or null when not root (local development only). */
  chown: ((path: string, uid: number, gid: number) => void) | null;
  log: (msg: string) => void;
}
export const realScratchDeps = (log: (m: string) => void): ScratchDeps => ({
  chown: process.getuid?.() === 0 ? (p, u, g) => chownSync(p, u, g) : null,
  log,
});

/** Make a fresh, empty scratch dir for one job. Refuses to reuse an existing one. */
export function makeScratch(root: string, id: string, owner: ScratchOwner, deps: ScratchDeps): string {
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(id)) throw new Error(`bad scratch id ${id}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const base = join(root, id);
  mkdirSync(base, { mode: 0o700 }); // throws EEXIST: a job never reuses another's scratch
  for (const sub of WRITABLE) mkdirSync(join(base, sub), { recursive: true, mode: 0o700 });
  // Every mount source must exist (SCRATCH_MOUNTS is the contract with the container spec).
  for (const [sub] of SCRATCH_MOUNTS) mkdirSync(join(base, sub), { recursive: true, mode: 0o700 });
  if (deps.chown) {
    deps.chown(base, owner.uid, owner.gid);
    for (const sub of WRITABLE) deps.chown(join(base, sub), owner.uid, owner.gid);
  } else {
    deps.log(`(not root) ${base} stays owned by the current user: local development only`);
  }
  return base;
}

/**
 * Where removed scratch goes before it is deleted: `<scratch root>/.trash`.
 * Same directory tree, so the same filesystem (on the SSD, never tmpfs:
 * preflight checks the scratch root) and the rename is atomic. A job id can
 * never be `.trash` (makeScratch's id must start with [a-z0-9]).
 */
export const TRASH_DIR = ".trash";

/** Deletions still running (tests await them with scratchTrashIdle). */
const deleting = new Set<Promise<void>>();

/** Resolves once every background deletion started so far has finished. */
export async function scratchTrashIdle(): Promise<void> {
  while (deleting.size) await Promise.all([...deleting]);
}

/** Delete a path in the background (fs/promises: off the event loop's thread). Logged on failure, never throws. */
function deleteInBackground(path: string, log: (m: string) => void): void {
  const p: Promise<void> = rm(path, { recursive: true, force: true })
    .catch((e: NodeJS.ErrnoException) => log(`WARNING: couldn't delete ${path} (${e.code ?? e}); the next start-up sweep retries`))
    .finally(() => { deleting.delete(p); });
  deleting.add(p);
}

/**
 * Remove a scratch dir without blocking the root event loop (#40 B5): one
 * rename into `<root>/.trash/` (instant, the job's tree leaves its place at
 * once), then a background delete. A synchronous rmSync of a big _work tree
 * would stall every slot, the heartbeat and the rules re-check for as long
 * as it took. Never throws (it runs in finally blocks); returns whether the
 * dir is gone from its place. Like before, it never follows a link: rename
 * moves the entry itself, and rm removes links, never their targets.
 */
export function removeScratch(path: string, log: (m: string) => void): boolean {
  const trash = join(dirname(path), TRASH_DIR);
  try {
    mkdirSync(trash, { recursive: true, mode: 0o700 });
    const dest = join(trash, `${basename(path)}-${randomBytes(4).toString("hex")}`);
    renameSync(path, dest);
    deleteInBackground(dest, log);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(path)) return true; // already gone
    log(`WARNING: couldn't remove ${path} (${(e as NodeJS.ErrnoException).code ?? e})`);
    return false;
  }
}

/** Start-up: delete whatever an earlier run left in `<root>/.trash` (in the background). */
export function sweepTrash(root: string, log: (m: string) => void): void {
  const trash = join(root, TRASH_DIR);
  let st;
  try { st = lstatSync(trash); } catch { return; }
  if (!st.isDirectory()) { deleteInBackground(trash, log); return; } // not ours as made: remove the entry itself
  let names: string[] = [];
  try { names = readdirSync(trash); } catch { return; }
  for (const n of names) deleteInBackground(join(trash, n), log);
}

/**
 * Has the runner in this (live) scratch started a job? (#40 B1) The runner
 * starts Runner.Worker only when GitHub assigns it a job, and the worker
 * opens its own `_diag/Worker_<date>-<time>-utc.log` (🔶 the runner's
 * layout, checked on s5). Only names are read: `diag` is lstat'ed (a
 * symlink is refused, as everywhere in scratch) and listed, nothing is
 * opened. Before a job starts no job code runs in the sandbox, so nothing
 * but the runner can have written there; afterwards the answer no longer
 * matters (the agent latches the first "yes"). Any doubt is false: the
 * runner then counts as idle and is recycled at the idle cap (fail safe).
 */
export function jobStarted(scratch: string, log: (m: string) => void): boolean {
  const dir = scratchPath(scratch, "diag", "dir", log);
  if (!dir) return false;
  try { return readdirSync(dir).some((n) => n.startsWith("Worker_") && DIAG_NAME_RE.test(n)); } catch { return false; }
}

/**
 * The host path of `rel` inside a job's scratch, or null if it's missing, of
 * the wrong kind, or reached through a symlink (logged: suspicious).
 */
export function scratchPath(scratch: string, rel: string, kind: "file" | "dir" | "any", log: (m: string) => void): string | null {
  const parts = rel.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) return null;
  let cur = scratch;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try { st = lstatSync(cur); } catch { return null; }
    if (st.isSymbolicLink()) {
      log(`WARNING: ${printable(rel, 200)} goes through a symlink the job created; ignored (suspicious)`);
      return null;
    }
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) return null;
    if (last && !((kind !== "dir" && st.isFile()) || (kind !== "file" && st.isDirectory()))) return null;
  }
  return cur;
}

/** JSON from a file in scratch, read safely and capped (null if absent/unsafe/invalid). */
export function readScratchJson(scratch: string, rel: string, log: (m: string) => void, maxBytes = 4 * 1024 * 1024): unknown {
  const path = scratchPath(scratch, rel, "file", log);
  if (!path) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = Buffer.alloc(st.size + 1);
    let got = 0, n = 0;
    while (got < buf.length && (n = readSync(fd, buf, got, buf.length - got, null)) > 0) got += n;
    if (got > st.size) return null; // grew while reading
    return JSON.parse(buf.subarray(0, got).toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Read a scratch file (regular, no symlinks) as at most `maxBytes` bytes; null if unsafe. */
export function readScratchBytes(scratch: string, rel: string, log: (m: string) => void, maxBytes: number): { data: Buffer; truncated: boolean } | null {
  const path = scratchPath(scratch, rel, "file", log);
  if (!path) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const want = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(want);
    let got = 0, n = 0;
    while (got < want && (n = readSync(fd, buf, got, want - got, null)) > 0) got += n;
    return { data: buf.subarray(0, got), truncated: st.size > got };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export interface DiagFile { name: string; data: Buffer; truncated: boolean }

/** Runner diag files are flat: Runner_*.log, Worker_*.log. Anything else is ignored. */
export const DIAG_NAME_RE = /^(?:Runner|Worker)_[A-Za-z0-9._-]{1,120}\.log$/;
export const DIAG_MAX_FILES = 64;

/**
 * The runner's _diag logs from a finished job's scratch: only regular files
 * with runner-style names, at most DIAG_MAX_FILES, the total capped at
 * `maxTotal` bytes (each file keeps its start; truncation is flagged).
 */
export function collectDiag(scratch: string, log: (m: string) => void, maxTotal: number): DiagFile[] {
  const dir = scratchPath(scratch, "diag", "dir", log);
  if (!dir) return [];
  let names: string[];
  try { names = readdirSync(dir).filter((n) => DIAG_NAME_RE.test(n)).sort().slice(0, DIAG_MAX_FILES); } catch { return []; }
  const out: DiagFile[] = [];
  let left = maxTotal;
  for (const name of names) {
    if (left <= 0) break;
    const r = readScratchBytes(scratch, `diag/${name}`, log, left);
    if (!r) continue;
    out.push({ name, data: r.data, truncated: r.truncated });
    left -= r.data.length;
  }
  return out;
}

/**
 * Write the runner's config files (blobs the net side decoded with
 * decodeJitConfig; root checked only their shape, runnerConfigBytes) into a FRESH
 * job scratch's `cfg`, mounted at /home/runner/_cfg, where the image's
 * links point (#40). Called after makeScratch and before `docker run`, so
 * no job code has run yet and nothing can have swapped a path; still
 * `cfg` must be a plain directory (no symlink) and each file is created new
 * (O_EXCL | O_NOFOLLOW), 0600, then handed to the runner's uid: the runner
 * reads them, and rewrites .runner when GitHub renames the runner
 * (actions/runner v2.338.2 src/Runner.Listener/JobDispatcher.cs 975-993).
 * On the SSD with the rest of the scratch (never tmpfs), deleted with it.
 * The names must be exactly RUNNER_CONFIG_FILES, each once (checked here
 * too, before anything is written, so the writer stands on its own and
 * doesn't rely on its callers' decodeJitConfig/runnerConfigBytes checks).
 * Throws on any problem; the caller then starts no runner.
 */
export function writeRunnerConfig(scratch: string, files: ReadonlyArray<{ name: string; bytes: Uint8Array }>, owner: ScratchOwner, deps: ScratchDeps): void {
  const want: readonly string[] = RUNNER_CONFIG_FILES;
  const names = files.map((f) => f.name);
  // Exactly the three names, each once: same count, no duplicate, nothing else.
  // The error names no file content, only that the set is wrong.
  if (names.length !== want.length || new Set(names).size !== names.length || !names.every((n) => want.includes(n))) {
    throw new Error(`bad runner config file names: want exactly ${want.join(", ")}, each once`);
  }
  const dir = scratchPath(scratch, "cfg", "dir", deps.log);
  if (!dir) throw new Error(`${scratch}/cfg is missing or not a plain directory`);
  if (readdirSync(dir).length) throw new Error(`${dir} is not empty: a runner config is written only into a fresh scratch`);
  for (const f of files) {
    // Belt and braces: the set check above already allows only the three dot-file names.
    if (!/^\.[a-z_]{1,40}$/.test(f.name)) throw new Error("bad runner config file name");
    const path = join(dir, f.name);
    writeNewFile(path, Buffer.from(f.bytes), 0o600);
    if (deps.chown) deps.chown(path, owner.uid, owner.gid);
  }
}

/** Write a new root-only file, never through a symlink, never over an existing file. */
export function writeNewFile(path: string, data: Buffer | string, mode = 0o600): void {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, mode);
  try {
    const b = typeof data === "string" ? Buffer.from(data) : data;
    let off = 0;
    while (off < b.length) off += writeSync(fd, b, off, b.length - off);
  } finally {
    closeSync(fd);
  }
}
