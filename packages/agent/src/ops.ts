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
import { ENGINE_UNIT } from "@sdrr/isolation";
import { isRulesStep, removeAll } from "./install/run.ts";
import { AGENT_UNIT, NET_UNIT } from "./install/steps.ts";
import type { Exec } from "./sys.ts";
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

export interface RemoveResult {
  revoked: boolean; brokerError: string | null; undone: number; errors: string[];
  /** Set when the isolation rules were KEPT (and everything installed before them): why. */
  rulesKept: string[] | null;
}

/** `systemctl is-active` answers that mean "not running". Anything else (active, activating, deactivating, reloading, no answer) is running. */
const STOPPED_STATES = new Set(["inactive", "failed", "unknown"]);

/**
 * Why the isolation rules (inet sdrr, bridge sdrr) can't be removed yet
 * ([] = they can). Fail closed: while the agent or the rack engine may still
 * be running, or any container still exists in the rack's containerd
 * namespace (`sdrr`, engine.ts), a job could still be alive and would get
 * the LAN the moment the rules go. Containers are listed through containerd
 * (`ctr`), not the engine: the engine is already stopped at this point,
 * and a container whose shim outlived it must still count. A command that
 * can't answer counts as a problem too.
 */
export async function rulesRemovalProblems(exec: Exec): Promise<string[]> {
  const p: string[] = [];
  for (const unit of [AGENT_UNIT, NET_UNIT, ENGINE_UNIT]) {
    const r = await exec.run("systemctl", ["is-active", unit], { timeoutMs: 30_000 });
    const state = r.stdout.trim();
    if (!STOPPED_STATES.has(state)) p.push(`${unit} is ${state ? printable(state, 40) : `in an unknown state (systemctl is-active exit ${r.code})`}: stop it (sudo systemctl stop ${unit})`);
  }
  const c = await exec.run("ctr", ["--namespace", "sdrr", "containers", "list", "--quiet"], { timeoutMs: 30_000 });
  if (c.code !== 0) {
    p.push(`can't list the rack's containers (ctr --namespace sdrr containers list failed, exit ${c.code}: ${printable((c.stderr || c.stdout).trim().split("\n")[0] ?? "", 200)})`);
  } else {
    const ids = c.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (ids.length) p.push(`${ids.length} container(s) still exist in the rack's containerd namespace sdrr (${ids.slice(0, 3).map((i) => printable(i, 20)).join(", ")}${ids.length > 3 ? ", ..." : ""}): see sudo ctr --namespace sdrr tasks list`);
  }
  return p;
}

/**
 * `sudo sdrr remove` (docs/INSTALL.md "Removing a machine"): revoke the
 * machine with the broker (which deletes its runners), stop the agent, then
 * undo everything the manifest records. A broker that can't be reached
 * doesn't stop the local cleanup; the result says so, so the owner can ask a
 * rack admin to revoke the machine by hand.
 *
 * The isolation rules go only once nothing can still run a job
 * (rulesRemovalProblems). Otherwise they stay, with everything installed
 * before them (sysctl, runtime, packages, dirs, the manifest), the result
 * says why (rulesKept), and the CLI exits non-zero.
 */
export async function removeMachine(ctx: InstallCtx, manifestPath: string, broker: BrokerClient | null): Promise<RemoveResult> {
  let revoked = false, brokerError: string | null = null;
  if (broker) {
    try { await broker.revokeSelf("sdrr remove on the machine"); revoked = true; } catch (e) { brokerError = printable(String((e as Error).message ?? e), 300); }
  } else {
    brokerError = "no machine key: not registered with the broker, or the key is already gone";
  }
  // Both processes: the net side first (it holds the key and talks to the broker), then root.
  const stopError: string[] = [];
  for (const unit of [NET_UNIT, AGENT_UNIT]) {
    const stop = await ctx.exec.run("systemctl", ["stop", unit], { timeoutMs: 120_000 });
    // Reported, not fatal here: the guard below re-checks before the rules go (and userdel refuses while sdrr-agent runs).
    if (stop.code !== 0) stopError.push(`systemctl stop ${unit} failed (exit ${stop.code}): ${printable((stop.stderr || stop.stdout).trim().split("\n")[0] ?? "", 200)}`);
  }
  const r = await removeAll(ctx, manifestPath, async (step) => (isRulesStep(step) ? rulesRemovalProblems(ctx.exec) : []));
  const rulesKept = r.stoppedAt ? r.errors.filter((e) => e.startsWith(`${r.stoppedAt}: `)).map((e) => e.slice(r.stoppedAt!.length + 2)) : null;
  return { revoked, brokerError, undone: r.undone, errors: [...stopError, ...r.errors], rulesKept };
}
