/**
 * The machine-side operations behind the CLI (wired in a later phase):
 * status, pause, resume, isolate --test, cache purge, remove. Enrollment is
 * in enroll.ts. Each takes its dependencies explicitly.
 */

import { printable } from "@sdrr/isolation";
import type { BrokerClient } from "./broker.ts";
import type { CheckResult } from "./checks.ts";
import type { Docker } from "./docker.ts";
import { fsx, type InstallCtx } from "./install/ctx.ts";
import { loadManifest } from "./install/manifest.ts";
import { removeAll } from "./install/run.ts";
import { AGENT_UNIT } from "./install/steps.ts";
import { isPaused, pause, readStatus, resume, type AgentPaths, type Status } from "./state.ts";

export interface StatusReport {
  enrolled: boolean;
  paused: boolean;
  agent: Status | null;
  /** One line per problem, safe to print. */
  problems: string[];
}

/** `sdrr status` (no root needed: reads the world-readable status file). */
export function status(paths: AgentPaths, readable: (p: string) => boolean = () => true): StatusReport {
  const agent = readStatus(paths.statusFile);
  let enrolled = false;
  try { enrolled = readable(paths.manifestFile) ? loadManifest(paths.manifestFile) !== null : true; } catch { enrolled = true; }
  return {
    enrolled: enrolled || agent !== null,
    paused: isPaused(paths) || (agent?.paused ?? false),
    agent,
    problems: (agent?.problems ?? []).map((p) => printable(p, 300)),
  };
}

/** `sudo sdrr pause`: finish the current job, then take no more. */
export function pauseMachine(paths: AgentPaths): void { pause(paths); }
/** `sudo sdrr resume`. */
export function resumeMachine(paths: AgentPaths): void { resume(paths); }

/** `sdrr isolate --test`: the full discovery self-test, plus the rules check. */
export async function isolateTest(rules: () => Promise<CheckResult>, selftest: () => Promise<CheckResult>): Promise<CheckResult> {
  const r = await rules();
  if (!r.ok) return { ok: false, problems: r.problems.map((p) => `rules: ${p}`) };
  const s = await selftest();
  return { ok: s.ok, problems: s.problems.map((p) => `self-test: ${p}`) };
}

export interface MirrorUnit { name: string; container: string; dataDir: string }

/**
 * `sudo sdrr cache purge` (CACHING C9): stop every mirror, wipe its data,
 * start it again empty; the DNS cache is one of them (its data is in memory,
 * so a restart flushes it). Mirrors themselves come from M5.
 */
export async function cachePurge(docker: Docker, ctx: InstallCtx, mirrors: MirrorUnit[]): Promise<string[]> {
  const errors: string[] = [];
  for (const m of mirrors) {
    if (!/^\/var\/lib\/sdrr\/mirrors\/[a-z][a-z0-9-]*$/.test(m.dataDir)) { errors.push(`${m.name}: refusing to wipe ${m.dataDir}`); continue; }
    const stop = await docker.raw(["stop", m.container]);
    if (stop.code !== 0) errors.push(`${m.name}: stop failed: ${stop.stderr.trim()}`);
    fsx.rmTree(ctx, m.dataDir);
    fsx.mkdir(ctx, m.dataDir, 0o700);
    const start = await docker.raw(["start", m.container]);
    if (start.code !== 0) errors.push(`${m.name}: start failed: ${start.stderr.trim()}`);
  }
  return errors;
}

export interface RemoveResult { revoked: boolean; brokerError: string | null; undone: number; errors: string[] }

/**
 * `sudo sdrr remove` (docs/INSTALL.md "Removing a machine"): revoke the
 * machine with the broker (which deletes its runners), stop the agent, then
 * undo everything the manifest records. A broker that can't be reached
 * doesn't stop the local cleanup; the result says so, so the owner can ask a
 * rack admin to revoke the machine by hand.
 */
export async function removeMachine(ctx: InstallCtx, manifestPath: string, broker: BrokerClient | null): Promise<RemoveResult> {
  let revoked = false, brokerError: string | null = null;
  if (broker) {
    try { await broker.revokeSelf("sdrr remove on the machine"); revoked = true; } catch (e) { brokerError = printable(String((e as Error).message ?? e), 300); }
  } else {
    brokerError = "no machine key: not registered with the broker, or the key is already gone";
  }
  await ctx.exec.run("systemctl", ["stop", AGENT_UNIT], { timeoutMs: 120_000 });
  const r = await removeAll(ctx, manifestPath);
  return { revoked, brokerError, ...r };
}
