/**
 * Paths, the status file and the pause flag.
 *
 * `sdrr status` runs without sudo (docs/INSTALL.md), so the agent writes a
 * small status file readable by everyone, with no secrets in it: health,
 * isolation result, per-slot state, the runner names of current jobs. It
 * lives in its OWN directory, /run/sdrr-status (0755, file 0644): /run/sdrr
 * holds the rack engine's socket and stays root-only (0700). The modes are
 * set explicitly, because the agent's unit runs with UMask=0077. Every
 * problem string is redacted before it's written (token-like text never
 * reaches a world-readable file).
 * Pausing is a root-owned flag file in the config dir, so it survives
 * reboots; `sdrr pause` (sudo) creates it, `sdrr resume` removes it. The
 * agent finishes the current job and then asks for no more while it exists.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PATHS } from "@sdrr/shared";
import { ENGINE_CONFIG_FILE } from "@sdrr/isolation";
import { redact } from "./redact.ts";

export interface AgentPaths {
  configDir: string;
  stateDir: string;
  runDir: string;
  scratchRoot: string;
  spoolDir: string;
  statusFile: string;
  pauseFile: string;
  rulesFile: string;
  manifestFile: string;
  probeDir: string;
  /** The rack engine's daemon.json (checked before every job). */
  engineConfig: string;
}

/** World-readable, secret-free: only status.json lives here. */
export const STATUS_DIR = "/run/sdrr-status";

export function defaultPaths(): AgentPaths {
  return {
    configDir: PATHS.configDir,
    stateDir: PATHS.stateDir,
    runDir: "/run/sdrr",
    scratchRoot: PATHS.scratchDir,
    spoolDir: PATHS.logSpoolDir,
    statusFile: `${STATUS_DIR}/status.json`,
    pauseFile: `${PATHS.configDir}/paused`,
    rulesFile: `${PATHS.configDir}/sdrr.nft`,
    manifestFile: `${PATHS.configDir}/install-manifest.json`,
    probeDir: "/opt/sdrr/probe",
    engineConfig: ENGINE_CONFIG_FILE,
  };
}

/** Every path under one root (tests, or a chroot-style dry run). */
export function pathsUnder(root: string): AgentPaths {
  const d = defaultPaths();
  return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, join(root, v)])) as unknown as AgentPaths;
}

export type SlotState = "starting" | "checking" | "warm" | "running" | "cleaning" | "paused" | "unhealthy" | "backoff";

export interface Status {
  schema: 1;
  updated_at: string;
  machine_id: string;
  health: "healthy" | "unhealthy" | "starting";
  isolation: "ok" | "failed" | "unknown";
  problems: string[];
  paused: boolean;
  broker_status: string | null;
  runtime: string;
  flavors: string[];
  slots: Array<{ slot: number; state: SlotState; runner_name: string | null; since: string }>;
}

/** Atomic write (temp + rename), world-readable: no secrets ever go in here. */
export function writeStatus(path: string, s: Status): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755); // the umask (0077 in the unit) must not make it unreadable
  const safe: Status = { ...s, problems: s.problems.map((p) => redact(p)) };
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(safe, null, 2) + "\n", { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, path);
}

export function readStatus(path: string): Status | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as Status; } catch { return null; }
}

export const isPaused = (p: AgentPaths) => existsSync(p.pauseFile);
export function pause(p: AgentPaths, reason = "paused by sdrr pause"): void {
  mkdirSync(dirname(p.pauseFile), { recursive: true });
  writeFileSync(p.pauseFile, `${new Date().toISOString()} ${reason}\n`, { mode: 0o600 });
}
export function resume(p: AgentPaths): void { rmSync(p.pauseFile, { force: true }); }

/** Free bytes on the filesystem holding `path` (the scratch SSD). */
export function freeBytes(path: string): number {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}
