/**
 * Per-job scratch space (docs/SANDBOX.md "Job scratch space on the SSD, never
 * in RAM"): a fresh directory under /var/lib/sdrr/scratch/<job> for the
 * runner's _work, _diag and /tmp, deleted with the container.
 *
 * Ported from bench/lib/core.ts (makeScratch, scratchPath, readScratchJson,
 * copyJobLog, removeScratch; reviewed there). The job owns everything in its
 * scratch and the agent runs as root, so the agent NEVER follows a path the
 * job could have redirected: every component is lstat'ed, symlinks are
 * refused, files are opened O_NOFOLLOW, reads and copies are capped, and
 * copies are made as new 0600 files (a setuid bit the job set never survives).
 * Race-free in practice: these reads happen after the job's container is
 * gone, so nothing is left that could swap a path between check and use.
 */

import {
  chownSync, closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { SCRATCH_MOUNTS, printable } from "@sdrr/isolation";

/** Subdirectories of a job's scratch that the job writes (mounted rw). */
export const WRITABLE = ["work", "work/_home", "work/_tool", "diag", "tmp"] as const;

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

/** Remove a scratch dir. Never throws (it runs in finally blocks); returns whether it's gone. */
export function removeScratch(path: string, log: (m: string) => void): boolean {
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch (e) {
    log(`WARNING: couldn't remove ${path} (${(e as NodeJS.ErrnoException).code ?? e})`);
    return false;
  }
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
