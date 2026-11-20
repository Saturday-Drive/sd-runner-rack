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
 *                  over quota (bytes OR   purge it: stop, remove container
 *                  inodes)
 *                                         and volume, start fresh (the same
 *                                         plan as `sdrr cache purge`)
 *                  can't measure, or the  stop the mirror (fail closed: it
 *                  purge fails            never grows unchecked); jobs use
 *                                         the public registry meanwhile
 *                  over quota, but the    stop it, never purge-and-restart:
 *                  isolation rules aren't a mirror only (re)starts with the
 *                  loaded as generated    rules in place (C4, C6), like
 *                                         `sdrr cache purge`
 *                A mirror the watchdog stopped stays stopped until an
 *                operator runs `sdrr cache purge` (which restarts it empty)
 *                or the agent restarts. It is measured every round all the
 *                same, so a mirror someone started again never runs
 *                unwatched; it counts as up again only when it's running
 *                and under quota.
 *
 * Measuring: `docker volume inspect` for the volume's host path (which must
 * be exactly where the rack engine keeps it), then two `du` runs on that
 * path as root, both through the injected Exec (the fake host tests every
 * branch):
 *   `du -s -B1 -x`        ALLOCATED bytes (blocks in use, in bytes). Not
 *                         `-b`: that is the apparent size, and a million
 *                         empty or tiny files would read as almost nothing
 *                         while filling the disk.
 *   `du -s --inodes -x`   files + directories, against quotaInodes: tiny
 *                         files can run the filesystem out of inodes too.
 * Each must print exactly one "<number>TAB<the path>" line; anything else
 * is a failed measurement, and the mirror is stopped. A hard filesystem
 * quota (XFS project quota, or a loop-mounted filesystem per volume) would
 * be the stronger layer: CACHING.md lists it as a follow-up.
 */

import { posix } from "node:path";
import { NETWORK, PATHS, memoryTier } from "@sdrr/shared";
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
  | { kind: "ok"; mirror: string; used: number; quota: number; inodes: number; quotaInodes: number }
  | { kind: "purged"; mirror: string; used: number; quota: number; inodes: number; quotaInodes: number }
  | { kind: "stopped"; mirror: string; reason: string };

export interface MirrorDeps {
  exec: Exec;
  docker: Docker;
  log: (m: string) => void;
  /** The run options each mirror is (re)started with (runtime, config path, resolvers). */
  options: (m: MirrorSpec) => MirrorRunOptions;
  /** The rack engine's data root: volumes live under <root>/volumes/<name>/_data. */
  dockerDataDir: string;
  /**
   * Are the isolation rules loaded exactly as generated (checks.ts
   * checkRules with the spec the last preflight applied)? Asked before a
   * purge, which STARTS the mirror again. Required: no default, so a
   * caller can't forget it (fail closed). A throw counts as "no".
   */
  rulesOk: () => Promise<{ ok: boolean; problems: string[] }>;
}

const GiB = 2 ** 30;
const gib = (n: number) => `${(n / GiB).toFixed(1)} GiB`;

/** `du -s`'s one line for `path` ("<n>TAB<path>"), as a safe integer; throws on anything else. */
export function parseDu(stdout: string, path: string, what: string): number {
  const m = /^(\d+)\t([^\n]*)\n?$/.exec(stdout);
  if (!m || m[2] !== path) throw new Error(`du ${what} ${path}: unexpected output ${JSON.stringify(printable(stdout.trim(), 100))}`);
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n)) throw new Error(`du ${what} ${path}: unreadable number ${printable(m[1]!, 30)}`);
  return n;
}

/** Allocated bytes and inodes of a mirror's data volume. Throws when it can't be measured (the caller fails closed). */
export async function measureVolume(d: MirrorDeps, m: MirrorSpec): Promise<{ bytes: number; inodes: number }> {
  const vol = volumeName(m);
  const r = await d.docker.raw(["volume", "inspect", "--format", "{{.Mountpoint}}", vol], 30_000);
  if (r.code !== 0) throw new Error(`docker volume inspect ${vol} failed: ${printable(r.stderr.trim(), 200)}`);
  const path = r.stdout.trim();
  // Never `du` a path the engine hands back unless it is exactly the rack's own volume dir.
  const want = posix.join(d.dockerDataDir, "volumes", vol, "_data");
  if (path !== want) throw new Error(`volume ${vol} is at ${JSON.stringify(printable(path, 200))}, expected ${want}`);
  const run = async (args: string[], what: string) => {
    const r = await d.exec.run("du", [...args, "--", path], { timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`du ${what} ${path} failed: ${printable(r.stderr.trim(), 200)}`);
    return parseDu(r.stdout, path, what);
  };
  // -B1: allocated blocks, in bytes (never -b, the apparent size). -x: one filesystem.
  const bytes = await run(["-s", "-B1", "-x"], "bytes");
  const inodes = await run(["-s", "--inodes", "-x"], "inodes");
  return { bytes, inodes };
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
  let used: number, inodes: number;
  try { ({ bytes: used, inodes } = await measureVolume(d, m)); } catch (e) {
    return stopped(`can't measure its volume (${printable(String((e as Error).message ?? e), 300)})`);
  }
  const sizes = { used, quota: m.quotaBytes, inodes, quotaInodes: m.quotaInodes };
  // Over EITHER limit means purge.
  if (used <= m.quotaBytes && inodes <= m.quotaInodes) return { kind: "ok", mirror: m.name, ...sizes };
  const over = `${gib(used)} of ${gib(m.quotaBytes)}, ${inodes} of ${m.quotaInodes} files`;
  // A purge starts the mirror again: only with the isolation rules loaded as
  // generated (C4, C6), the same guard as `sdrr cache purge`. Otherwise stop
  // it and leave it stopped (fail closed); the agent's next preflight
  // re-applies the rules, and the next round or `sdrr cache purge` brings it back.
  let rules: { ok: boolean; problems: string[] };
  try { rules = await d.rulesOk(); } catch (e) { rules = { ok: false, problems: [`couldn't check them: ${printable(String((e as Error).message ?? e), 200)}`] }; }
  if (!rules.ok) {
    return stopped(`over its quota (${over}), but the isolation rules aren't loaded as generated (${printable(rules.problems.join("; "), 300)}): not restarting it`);
  }
  d.log(`mirror ${m.name}: over its quota (${over}): purging it`);
  let failed: string;
  try {
    const r = await runPurge(purgePlan([m], d.options), (args) => d.docker.raw(args, 300_000));
    if (r.ok) return { kind: "purged", mirror: m.name, ...sizes };
    failed = r.failed.map((f) => `${f.step.kind}: ${printable(f.error, 200)}`).join("; ");
  } catch (e) {
    failed = printable(String((e as Error).message ?? e), 300);
  }
  return stopped(`over its quota (${over}) and the purge failed (${failed})`);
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
    // A mirror the options turn OFF (a low-memory machine) must not keep
    // running unwatched from before (containers restart unless-stopped):
    // stop it. Checked every round, so the first round after start-up too.
    for (const m of this.catalog) {
      if (this.d.options(m).enabled !== false || !(await containerRunning(this.d, m))) continue;
      const ok = await stopMirror(this.d, m);
      this.d.log(`mirror ${m.name}: turned off on this machine${ok ? ": stopped" : ", but it couldn't be stopped"}`);
      if (!ok) out.push({ kind: "stopped", mirror: m.name, reason: "turned off on this machine, but still running (docker stop and rm failed)" });
    }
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

/**
 * The one mirror a low-memory machine still runs: the DNS cache is the only
 * resolver jobs may reach (THREAT-MODEL rule 4), so it is never switched off.
 */
export const SMALL_TIER_MIRRORS: ReadonlySet<string> = new Set(["dns"]);

/**
 * The run options the agent (re)starts a mirror with: the rack runtime, its
 * config under /var/lib/sdrr/mirrors, the pinned resolvers. On a small
 * machine (shared memoryTier, RAM measured like slotCount: MemTotal GiB to
 * one decimal) every package mirror is off: purge never starts it, the
 * watchdog doesn't watch it, and jobs get the public registries instead
 * (jobEnvOverrides; lockfile integrity still checked, CACHING C9).
 */
export function mirrorOptions(runtime: RackRuntime, memTotalGib: number): (m: MirrorSpec) => MirrorRunOptions {
  const small = memoryTier(Math.round(memTotalGib * 10) / 10) !== "standard";
  return (m) => ({
    runtime: DOCKER_RUNTIME_NAME[runtime],
    configHostPath: `${PATHS.stateDir}/mirrors/${m.name}/${posix.basename(m.configPath)}`,
    resolvers: [...NETWORK.upstreamResolvers],
    ...(small && !SMALL_TIER_MIRRORS.has(m.name) ? { enabled: false } : {}),
  });
}
