/**
 * `sdrr cache purge` (rule C9's escape hatch): wipe every mirror and cached
 * answer, so a suspected poisoned mirror can be reset. The plan is pure data;
 * the agent (M4) executes it against the rack's Docker Engine with a runner
 * it injects, which keeps this testable without Docker.
 *
 * Order matters: stop the container first (nothing writes during the wipe),
 * then remove the container and its data volume, then start it fresh from its
 * pinned image with a new, empty volume. A mirror that isn't running (disabled
 * or not yet published) still has any leftover volume removed.
 */

import { notRunnable, type MirrorSpec } from "./catalog.ts";
import { containerName, mirrorRunArgs, volumeName, type MirrorRunOptions } from "./container.ts";

export type PurgeStep =
  | { kind: "stop"; container: string }
  | { kind: "rm"; container: string }
  | { kind: "rm-volume"; volume: string }
  | { kind: "start"; mirror: string; args: string[] };

export function purgePlan(mirrors: MirrorSpec[], options: (m: MirrorSpec) => MirrorRunOptions): PurgeStep[] {
  const steps: PurgeStep[] = [];
  for (const m of mirrors) {
    steps.push({ kind: "stop", container: containerName(m) });
    steps.push({ kind: "rm", container: containerName(m) });
    steps.push({ kind: "rm-volume", volume: volumeName(m) });
  }
  // Start only what may run; a fresh volume is created by `docker run`.
  for (const m of mirrors) {
    const o = options(m);
    if (notRunnable(m, o.enabled ?? m.enabledByDefault) === null) {
      steps.push({ kind: "start", mirror: m.name, args: mirrorRunArgs(m, o) });
    }
  }
  return steps;
}

/** The docker CLI arguments for one step (stop/rm tolerate "not found"; the executor decides). */
export function dockerArgs(step: PurgeStep): string[] {
  switch (step.kind) {
    case "stop": return ["stop", "--time", "10", step.container];
    case "rm": return ["rm", "-f", step.container];
    case "rm-volume": return ["volume", "rm", "-f", step.volume];
    case "start": return step.args;
  }
}

export interface PurgeResult { ok: boolean; failed: Array<{ step: PurgeStep; error: string }> }

/**
 * Run a plan with an injected docker runner (returns exit code + stderr).
 * Missing containers/volumes on stop/rm are fine; a failed volume removal or
 * start is not, and is reported (the agent marks the machine unhealthy).
 */
export async function runPurge(steps: PurgeStep[], docker: (args: string[]) => Promise<{ code: number; stderr: string }>): Promise<PurgeResult> {
  const failed: PurgeResult["failed"] = [];
  for (const step of steps) {
    const r = await docker(dockerArgs(step));
    const notFound = /no such (container|volume)/i.test(r.stderr);
    if (r.code !== 0 && !(notFound && step.kind !== "start")) failed.push({ step, error: r.stderr.trim() });
  }
  return { ok: failed.length === 0, failed };
}
