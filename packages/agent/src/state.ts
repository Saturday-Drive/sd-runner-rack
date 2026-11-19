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

import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_STATUS_DIR, AGENT_STATUS_FILE, PATHS, agentStatus, parseAgentStatus, type AgentStatus, type SlotState } from "@sdrr/shared";
import { ENGINE_CONFIG_FILE } from "@sdrr/isolation";
import { safeProblem } from "./redact.ts";
import { readRegularFileNoFollow } from "./safe-read.ts";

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

/** World-readable, secret-free: only status.json lives here (the path is the shared contract). */
export const STATUS_DIR = AGENT_STATUS_DIR;

export function defaultPaths(): AgentPaths {
  return {
    configDir: PATHS.configDir,
    stateDir: PATHS.stateDir,
    runDir: "/run/sdrr",
    scratchRoot: PATHS.scratchDir,
    spoolDir: PATHS.logSpoolDir,
    statusFile: AGENT_STATUS_FILE,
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

/** The status file schema lives in @sdrr/shared (agent-status.ts): the agent writes it, the CLI reads it. */
export type { SlotState };
export type Status = AgentStatus;

/**
 * Atomic write (temp + rename), world-readable: no secrets ever go in here.
 * Problems are redacted and made printable first (safeProblem); a problem
 * that STILL looks like a credential becomes "problem withheld (looked like
 * a credential)" and the file is written anyway, so it never goes stale
 * showing an old "healthy". Then the whole status is checked with the
 * shared validator; a status that still fails (a token in another field, a
 * bad field) is NOT written and the call throws (fail closed).
 */
export function writeStatus(path: string, s: Status): void {
  const v = agentStatus({ ...s, problems: s.problems.map((p) => safeProblem(p, 300)) });
  if (!v.ok) throw new Error(`refusing to write the status file: ${v.error}`);
  const safe: Status = v.value;
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755); // the umask (0077 in the unit) must not make it unreadable
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(safe, null, 2) + "\n", { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, path);
}

/**
 * The status file, validated with the shared contract; null if it is
 * missing or invalid. The net side (sdrr-agent) writes it and root's `sdrr
 * status` reads it, so it is opened with O_NOFOLLOW | O_NONBLOCK and read
 * only if fstat says regular file (safe-read.ts): a planted symlink or FIFO
 * reads as "no status", never as another file, and never hangs.
 */
export function readStatus(path: string): Status | null {
  let text: string;
  try { text = readRegularFileNoFollow(path, 1024 * 1024).data.toString("utf8"); } catch { return null; }
  const r = parseAgentStatus(text);
  return r.ok ? r.value : null;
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
