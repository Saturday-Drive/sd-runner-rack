/**
 * The runner-log spool (docs/ARCHITECTURE.md "Job lifecycle" steps 5 and 7).
 *
 * Before a job's container and scratch are deleted, its runner `_diag` logs
 * are copied to a root-only spool (GitHub: ephemeral runners' logs "must be
 * forwarded and preserved externally"). In the background, while the next
 * warm runner already waits, each spooled entry is redacted, uploaded to the
 * broker (POST /logs) and deleted. Log upload never delays the next job. If
 * the broker is unreachable, entries wait; the spool is capped at 500 MB,
 * oldest dropped first.
 *
 * Two processes (docs/ARCHITECTURE.md "Trust boundaries"): root (sdrr-agent)
 * redacts and writes each entry into the spool, a directory the net process
 * can READ but not write (root:sdrr-agent 0750, entries root:sdrr-agent
 * 0640), outside the job's paths. The net process (sdrr-agent-net) uploads
 * an entry when root hands it the file NAME over the agent socket
 * (readSpoolEntry), and root deletes it once the broker stored it.
 */

import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants as fsc, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_LOG_BYTES, SPOOL_ENTRY_RE, isRackRunnerName, type LogsRequest } from "@sdrr/shared";
import { redact } from "./redact.ts";
import { collectDiag, writeNewFile } from "./scratch.ts";
import { tarGz } from "./tar.ts";

export const SPOOL_CAP_BYTES = 500 * 1024 * 1024;
const ENTRY_RE = SPOOL_ENTRY_RE;

/**
 * Copy a finished job's _diag into the spool as one redacted .tar.gz.
 * Redaction happens here, at spool time, so nothing token-like ever rests
 * on disk longer than the job did. Returns the entry path, or null.
 */
export function spoolDiag(scratch: string, spoolDir: string, runnerName: string, now: number, log: (m: string) => void, group: number | null = null): string | null {
  if (!isRackRunnerName(runnerName)) throw new Error(`not a rack runner name: ${runnerName}`);
  // Raw cap at the upload limit: gzip only makes it smaller, so the upload always fits.
  const files = collectDiag(scratch, log, MAX_LOG_BYTES);
  if (!files.length) return null;
  const entries = files.map((f) => ({
    name: f.name,
    data: Buffer.from(redact(f.data.toString("utf8")) + (f.truncated ? "\n[sdrr: truncated]\n" : "")),
  }));
  let gz = tarGz(entries, Math.floor(now / 1000));
  // Redaction markers can make text slightly longer; never exceed the contract.
  while (gz.length > MAX_LOG_BYTES && entries.length > 1) { entries.pop(); gz = tarGz(entries, Math.floor(now / 1000)); }
  if (gz.length > MAX_LOG_BYTES) return null;
  mkdirSync(spoolDir, { recursive: true, mode: 0o750 });
  const path = join(spoolDir, `${String(now).padStart(13, "0")}-${runnerName}.tar.gz`);
  writeNewFile(path, gz, 0o600);
  // Readable (never writable) by the net process's group, which uploads it.
  if (group !== null) { chownSync(path, 0, group); chmodSync(path, 0o640); }
  enforceCap(spoolDir, SPOOL_CAP_BYTES, log);
  return path;
}

export interface SpoolEntry { path: string; name: string; runnerName: string; at: number; size: number }

/** Spool entries, oldest first (anything that doesn't look like ours is ignored). */
export function listSpool(spoolDir: string): SpoolEntry[] {
  let names: string[];
  try { names = readdirSync(spoolDir); } catch { return []; }
  const out: SpoolEntry[] = [];
  for (const n of names) {
    const m = ENTRY_RE.exec(n);
    if (!m) continue;
    try { out.push({ path: join(spoolDir, n), name: n, runnerName: m[2]!, at: Number(m[1]), size: statSync(join(spoolDir, n)).size }); } catch { /* gone */ }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Drop the oldest entries until the spool fits `cap` bytes. Returns dropped paths. */
export function enforceCap(spoolDir: string, cap: number, log: (m: string) => void): string[] {
  const entries = listSpool(spoolDir);
  let total = entries.reduce((s, e) => s + e.size, 0);
  const dropped: string[] = [];
  for (const e of entries) {
    if (total <= cap) break;
    rmSync(e.path, { force: true });
    total -= e.size;
    dropped.push(e.path);
  }
  if (dropped.length) log(`log spool over ${cap} bytes: dropped ${dropped.length} oldest entr${dropped.length === 1 ? "y" : "ies"}`);
  return dropped;
}

/** Uploads one spool entry, by file name (root: the net side over the agent socket). Resolves once the broker stored it. */
export type EntryUploader = (entryName: string) => Promise<unknown>;

/**
 * The net side: one spool entry as a /logs request. Only a plain entry name
 * (no path), opened without following a symlink, a regular file no larger
 * than the contract allows. Throws otherwise.
 */
export function readSpoolEntry(spoolDir: string, name: string): LogsRequest {
  const m = ENTRY_RE.exec(name);
  if (!m || name.includes("/")) throw new Error("not a spool entry name");
  let fd: number;
  try { fd = openSync(join(spoolDir, name), fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK); } catch (e) {
    throw new Error(`can't open spool entry ${name} (${(e as NodeJS.ErrnoException).code ?? "error"})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`spool entry ${name} isn't a regular file`);
    if (st.size > MAX_LOG_BYTES) throw new Error(`spool entry ${name} is over ${MAX_LOG_BYTES} bytes`);
    const data = readFileSync(fd);
    return { runner_name: m[2]!, content_base64: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex") };
  } finally { closeSync(fd); }
}

/**
 * Upload every spooled entry (oldest first) and delete each one the broker
 * stored. Stops at the first failure (the broker is probably down; the
 * entry stays for the next round). Returns how many were uploaded.
 */
export async function uploadSpool(spoolDir: string, upload: EntryUploader, log: (m: string) => void): Promise<number> {
  let n = 0;
  for (const e of listSpool(spoolDir)) {
    try {
      await upload(e.name);
    } catch (err) {
      log(`log upload failed, will retry: ${String((err as Error).message ?? err)}`);
      break;
    }
    rmSync(e.path, { force: true });
    n++;
  }
  return n;
}
