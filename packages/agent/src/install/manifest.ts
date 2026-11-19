/**
 * The install manifest: what `sdrr enroll` changed, as the exact actions
 * that undo it (docs/INSTALL.md: "Everything is recorded, and `sdrr remove`
 * undoes all of it").
 *
 * Each install step returns its undo actions as plain data. The manifest is
 * saved (root-only, atomically) after EVERY step, so an install that fails
 * half-way is still exactly removable. Undo actions are idempotent (removing
 * something already gone is fine), so `sdrr remove` can be re-run.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type UndoAction =
  /** Remove a file or symlink. */
  | { op: "rm"; path: string }
  /** Remove a directory tree (only under a path the step created). */
  | { op: "rm-tree"; path: string }
  /** Put a file back as it was (null = it didn't exist: remove it). */
  | { op: "restore-file"; path: string; content_b64: string | null; mode: number }
  /** apt-get purge of packages THIS install added (never pre-existing ones). */
  | { op: "apt-purge"; packages: string[] }
  /** Run a command; `tolerate` = failure is fine (e.g. stopping a stopped unit). */
  | { op: "cmd"; cmd: string; args: string[]; tolerate: boolean }
  /** Remove a directory enroll created, only if it's empty (e.g. /etc/apt/keyrings). */
  | { op: "rmdir"; path: string }
  /** Put a sysctl back to its previous value. */
  | { op: "sysctl"; key: string; value: string };

/**
 * A step that failed AFTER changing the system: carries the undo actions for
 * what it did change, so applyPlan records them and `sdrr remove` still
 * undoes them. (A plain Error from a step means nothing needs undoing.)
 */
export class StepFailed extends Error {
  readonly undo: UndoAction[];
  constructor(cause: unknown, undo: UndoAction[]) {
    super(String((cause as Error)?.message ?? cause));
    this.undo = undo;
  }
}

export interface ManifestEntry { step: string; title: string; at: string; undo: UndoAction[] }
export interface Manifest { schema: 1; tool: "sdrr"; created_at: string; entries: ManifestEntry[] }

export function newManifest(now: Date): Manifest {
  return { schema: 1, tool: "sdrr", created_at: now.toISOString(), entries: [] };
}

export function loadManifest(path: string): Manifest | null {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return null; }
  const m = JSON.parse(raw) as Manifest;
  if (m?.schema !== 1 || m.tool !== "sdrr" || !Array.isArray(m.entries)) throw new Error(`${path} is not an sdrr install manifest`);
  return m;
}

/** Atomic, root-only save. */
export function saveManifest(path: string, m: Manifest): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}
