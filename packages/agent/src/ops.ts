/**
 * The machine-side operations behind the CLI (wired in a later phase):
 * status, pause, resume, isolate --test, cache purge, remove. Enrollment is
 * in enroll.ts. Each takes its dependencies explicitly.
 */

import { printable } from "@sdrr/isolation";
import { containerName, purgePlan, runPurge, volumeName, type MirrorRunOptions, type MirrorSpec, type PurgeStep } from "@sdrr/mirrors";
import type { BrokerClient } from "./broker.ts";
import type { CheckResult } from "./checks.ts";
import type { Docker } from "./docker.ts";
import type { InstallCtx } from "./install/ctx.ts";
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

/**
 * `sudo sdrr cache purge` (CACHING C9): one source of truth with the
 * mirrors package (purgePlan): stop every mirror, remove its container and
 * its Docker volume (`sdrr-mirror-<name>-data`, where M5 mirrors keep their
 * data), then start each one that may run again, fresh and empty. The DNS
 * cache is one of them (its data is in memory, so a restart flushes it).
 * The agent's quota watchdog uses the same plan.
 *
 * Returns one "<mirror>: <step> failed: <why>" per failure ([] = all done).
 * Missing containers and volumes are fine (a mirror never started).
 */
export async function cachePurge(docker: Docker, mirrors: readonly MirrorSpec[], options: (m: MirrorSpec) => MirrorRunOptions): Promise<string[]> {
  let plan: PurgeStep[];
  try { plan = purgePlan([...mirrors], options); } catch (e) { return [`purge plan: ${printable(String((e as Error).message ?? e), 300)}`]; }
  const r = await runPurge(plan, (args) => docker.raw(args, 300_000));
  const mirrorOf = (s: PurgeStep) => s.kind === "start" ? s.mirror
    : (mirrors.find((m) => (s.kind === "rm-volume" ? volumeName(m) === s.volume : containerName(m) === s.container))?.name ?? "?");
  return r.failed.map((f) => `${mirrorOf(f.step)}: ${f.step.kind} failed: ${printable(f.error, 300)}`);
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
