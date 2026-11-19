/**
 * The agent's side of the cache mirrors (docs/CACHING.md layer 3).
 *
 *   jobEnv       the registry overrides for every job container: a mirror
 *                that isn't up sends npm/yarn/pip straight to its public
 *                upstream (@sdrr/mirrors jobEnvOverrides), so a job never
 *                waits on a mirror that isn't there
 *   checkQuotas  the quota watchdog for mirrors whose software has no size
 *                limit (eviction "agent", e.g. Verdaccio). Docker local
 *                volumes have none either, so this is the only thing that
 *                keeps such a mirror from filling the SSD:
 *                  under quota            nothing
 *                  over quota             purge it: stop, remove container
 *                                         and volume, start fresh (the same
 *                                         plan as `sdrr cache purge`)
 *                  can't measure, or the  stop the mirror (fail closed: it
 *                  purge fails            never grows unchecked); jobs use
 *                                         the public registry meanwhile
 *                A mirror the watchdog stopped stays stopped until an
 *                operator runs `sdrr cache purge` (which restarts it empty)
 *                or the agent restarts. It is measured every round all the
 *                same, so a mirror someone started again never runs
 *                unwatched; it counts as up again only when it's running
 *                and under quota.
 *
 * Measuring: `docker volume inspect` for the volume's host path (which must
 * be exactly where the rack engine keeps it), then `du -sb -x` on that path
 * as root. Exact bytes, no human-readable sizes to parse, and both go
 * through the injected Exec, so the fake host tests every branch.
 */

import { posix } from "node:path";
import { NETWORK, PATHS } from "@sdrr/shared";
import { DOCKER_RUNTIME_NAME, printable, type RackRuntime } from "@sdrr/isolation";
import {
  AGENT_ENFORCED_QUOTAS, containerName, jobEnvOverrides, notRunnable, purgePlan, runPurge, volumeName,
  type MirrorRunOptions, type MirrorSpec,
} from "@sdrr/mirrors";
import type { Docker } from "./docker.ts";
import type { Exec } from "./sys.ts";

/** How often the quota watchdog measures (ms). */
export const QUOTA_POLL_MS = 10 * 60_000;

/**
 * The agent's quota watchdog is generic: it watches EVERY running mirror
 * with eviction "agent". The catalog may only enable such a mirror by
 * default when it's listed in AGENT_ENFORCED_QUOTAS; this re-export is what
 * the agent's tests check the watchdog against.
 */
export const ENFORCED_BY_AGENT = AGENT_ENFORCED_QUOTAS;

export type QuotaOutcome =
  | { kind: "ok"; mirror: string; used: number; quota: number }
  | { kind: "purged"; mirror: string; used: number; quota: number }
  | { kind: "stopped"; mirror: string; reason: string };

export interface MirrorDeps {
  exec: Exec;
  docker: Docker;
  log: (m: string) => void;
  /** The run options each mirror is (re)started with (runtime, config path, resolvers). */
  options: (m: MirrorSpec) => MirrorRunOptions;
  /** The rack engine's data root: volumes live under <root>/volumes/<name>/_data. */
  dockerDataDir: string;
}

const GiB = 2 ** 30;
const gib = (n: number) => `${(n / GiB).toFixed(1)} GiB`;

/** Bytes used by a mirror's data volume. Throws when it can't be measured (the caller fails closed). */
export async function measureVolume(d: MirrorDeps, m: MirrorSpec): Promise<number> {
  const vol = volumeName(m);
  const r = await d.docker.raw(["volume", "inspect", "--format", "{{.Mountpoint}}", vol], 30_000);
  if (r.code !== 0) throw new Error(`docker volume inspect ${vol} failed: ${printable(r.stderr.trim(), 200)}`);
  const path = r.stdout.trim();
  // Never `du` a path the engine hands back unless it is exactly the rack's own volume dir.
  const want = posix.join(d.dockerDataDir, "volumes", vol, "_data");
  if (path !== want) throw new Error(`volume ${vol} is at ${JSON.stringify(printable(path, 200))}, expected ${want}`);
  const du = await d.exec.run("du", ["-s", "-b", "-x", "--", path], { timeoutMs: 300_000 });
  if (du.code !== 0) throw new Error(`du ${path} failed: ${printable(du.stderr.trim(), 200)}`);
  const m2 = /^(\d+)\s/.exec(du.stdout);
  if (!m2) throw new Error(`du ${path}: unexpected output ${JSON.stringify(printable(du.stdout.trim(), 100))}`);
  const bytes = Number(m2[1]);
  if (!Number.isSafeInteger(bytes)) throw new Error(`du ${path}: unreadable size ${m2[1]}`);
  return bytes;
}

/** Stop a mirror; if `docker stop` fails, remove it. True when it's not running any more. */
export async function stopMirror(d: MirrorDeps, m: MirrorSpec): Promise<boolean> {
  const name = containerName(m);
  const stop = await d.docker.raw(["stop", "--time", "10", name], 60_000);
  if (stop.code === 0 || /no such container/i.test(stop.stderr)) return true;
  const rm = await d.docker.raw(["rm", "-f", name], 60_000);
  return rm.code === 0 || /no such container/i.test(rm.stderr);
}

/** True only when the engine says the mirror's container is running (anything else, an error included, is false). */
export async function containerRunning(d: MirrorDeps, m: MirrorSpec): Promise<boolean> {
  try {
    const r = await d.docker.raw(["container", "inspect", "--format", "{{.State.Running}}", containerName(m)], 30_000);
    return r.code === 0 && r.stdout.trim() === "true";
  } catch {
    return false;
  }
}

/** One quota check for one mirror (see the file comment). Never throws. */
export async function checkQuota(d: MirrorDeps, m: MirrorSpec): Promise<QuotaOutcome> {
  const stopped = async (why: string): Promise<QuotaOutcome> => {
    const ok = await stopMirror(d, m).catch(() => false);
    const reason = ok ? why : `${why}; stopping it failed too`;
    d.log(`mirror ${m.name}: ${reason}: stopped (jobs use the public registry)`);
    return { kind: "stopped", mirror: m.name, reason };
  };
  let used: number;
  try { used = await measureVolume(d, m); } catch (e) {
    return stopped(`can't measure its volume (${printable(String((e as Error).message ?? e), 300)})`);
  }
  if (used <= m.quotaBytes) return { kind: "ok", mirror: m.name, used, quota: m.quotaBytes };
  d.log(`mirror ${m.name}: ${gib(used)} is over its ${gib(m.quotaBytes)} quota: purging it`);
  let failed: string;
  try {
    const r = await runPurge(purgePlan([m], d.options), (args) => d.docker.raw(args, 300_000));
    if (r.ok) return { kind: "purged", mirror: m.name, used, quota: m.quotaBytes };
    failed = r.failed.map((f) => `${f.step.kind}: ${printable(f.error, 200)}`).join("; ");
  } catch (e) {
    failed = printable(String((e as Error).message ?? e), 300);
  }
  return stopped(`over its quota (${gib(used)} of ${gib(m.quotaBytes)}) and the purge failed (${failed})`);
}

/**
 * The mirrors as this agent sees them: which are up (for the jobs' registry
 * overrides) and which the quota watchdog watches and has stopped.
 */
export class MirrorManager {
  readonly d: MirrorDeps;
  readonly catalog: readonly MirrorSpec[];
  /** Mirrors the watchdog stopped: name -> why. */
  readonly stopped = new Map<string, string>();

  constructor(d: MirrorDeps, catalog: readonly MirrorSpec[]) {
    this.d = d;
    this.catalog = catalog;
  }

  private enabled(m: MirrorSpec): boolean {
    return this.d.options(m).enabled ?? m.enabledByDefault;
  }

  /** Runnable per the catalog (pinned, enabled, quota enforced) and not stopped by the watchdog. */
  isUp(m: MirrorSpec): boolean {
    return notRunnable(m, this.enabled(m)) === null && !this.stopped.has(m.name);
  }

  /** The `-e KEY=value` registry overrides for a job container started now. */
  jobEnv(): Record<string, string> {
    return jobEnvOverrides([...this.catalog], (m) => this.isUp(m));
  }

  /**
   * The mirrors the quota watchdog measures: every runnable one with eviction
   * "agent", INCLUDING those it stopped. Someone may start a stopped mirror
   * again (`sdrr cache purge` restarts it): it must never run unwatched.
   */
  watched(): MirrorSpec[] {
    return this.catalog.filter((m) => m.eviction === "agent" && notRunnable(m, this.enabled(m)) === null);
  }

  /**
   * One round of the quota watchdog. A stop is remembered: the job env then
   * points upstream. A stopped mirror counts as up again only once a round
   * finds it under quota AND its container running (restarted by a purge).
   */
  async checkQuotas(): Promise<QuotaOutcome[]> {
    const out: QuotaOutcome[] = [];
    for (const m of this.watched()) {
      const o = await checkQuota(this.d, m);
      if (o.kind === "stopped") this.stopped.set(m.name, o.reason);
      else if (this.stopped.has(m.name)) {
        if (!(await containerRunning(this.d, m))) { out.push({ kind: "stopped", mirror: m.name, reason: this.stopped.get(m.name)! }); continue; }
        this.stopped.delete(m.name);
        this.d.log(`mirror ${m.name}: running again and under its quota`);
      }
      out.push(o);
    }
    return out;
  }
}

/** The run options the agent (re)starts a mirror with: the rack runtime, its config under /var/lib/sdrr/mirrors, the pinned resolvers. */
export function mirrorOptions(runtime: RackRuntime): (m: MirrorSpec) => MirrorRunOptions {
  return (m) => ({
    runtime: DOCKER_RUNTIME_NAME[runtime],
    configHostPath: `${PATHS.stateDir}/mirrors/${m.name}/${posix.basename(m.configPath)}`,
    resolvers: [...NETWORK.upstreamResolvers],
  });
}
