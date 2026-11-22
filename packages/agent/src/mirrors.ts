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

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { NETWORK, PATHS, memoryTier } from "@sdrr/shared";
import { DOCKER_RUNTIME_NAME, printable, type RackRuntime } from "@sdrr/isolation";
import {
  AGENT_ENFORCED_QUOTAS, containerName, jobEnvOverrides, mirrorArgsProblems, mirrorRunArgs, notRunnable, purgePlan, renderConfig, runPurge, volumeName,
  type MirrorRunOptions, type MirrorSpec, type NetworkPlan, type PurgeStep,
} from "@sdrr/mirrors";
import type { Docker } from "./docker.ts";
import type { MirrorLock } from "./mirror-lock.ts";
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
  /** The mirror args checker run on the final `docker run` list (default mirrorArgsProblems; tests replace it to make it refuse). */
  argsProblems?: typeof mirrorArgsProblems;
  /** The sdrr-svc plan the configs are rendered for (the published rack's network: config/publish-rack.ts). */
  net: NetworkPlan;
  /** Where ensure() reads and writes each mirror's generated config. */
  files: MirrorFiles;
  /**
   * The cross-process mirrors lock (mirror-lock.ts, #27): ensure(), every
   * quota round and purgeAll() hold it while they touch mirror containers.
   */
  lock: MirrorLock;
  /**
   * How long to wait for another holder (the agent: briefly; the CLI:
   * minutes, a person is waiting). ensure() waits at most this long for the
   * in-process chain too (a quota round in progress, #40 B4).
   */
  lockWaitMs: number;
  /** Both `du` runs of one measurement together get at most this long (default DU_BUDGET_MS). */
  duBudgetMs?: number;
  /** Clock for the du budget (default Date.now). */
  now?: () => number;
}

/**
 * The time ONE measurement (both `du` runs) may take: past it the volume
 * counts as unmeasurable and the mirror is stopped (fail closed). Before
 * #40 B4 each run had 300 s of its own.
 */
export const DU_BUDGET_MS = 300_000;

/**
 * ensure() waited lockWaitMs for a quota round (or a purge) still running
 * in this process and gave up: preflight takes no job (the DNS cache wasn't
 * checked) and tries again soon (job.ts maps it to a "waiting" outcome).
 */
export class MirrorsBusy extends Error {}

/** The mirror config files, under /var/lib/sdrr/mirrors (removed with /var/lib/sdrr by `sdrr remove`). */
export interface MirrorFiles {
  /** The file's content, or null when it's missing. */
  read(path: string): string | null;
  /**
   * Write it atomically (temp file + rename), root-owned and mode 0644 (the
   * mirror runs as a non-root uid and only reads it), parents 0755.
   */
  write(path: string, content: string): void;
}

export const realMirrorFiles: MirrorFiles = {
  read(path) {
    try { return readFileSync(path, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  },
  write(path, content) {
    const dir = posix.dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    // mkdir's mode is masked by the agent's UMask=0077: set it (the mirror's own dir and mirrors/).
    chmodSync(dir, 0o755);
    chmodSync(posix.dirname(dir), 0o755);
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, content, { mode: 0o644 });
    chmodSync(tmp, 0o644); // the agent's UMask=0077 would otherwise make it unreadable to the mirror
    try { renameSync(tmp, path); } catch (e) { rmSync(tmp, { force: true }); throw e; } // never leave the temp file behind
  },
};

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
  // One budget for both runs (B4): a slow disk can't hold the mirrors chain for twice the limit.
  const now = d.now ?? Date.now;
  const deadline = now() + (d.duBudgetMs ?? DU_BUDGET_MS);
  const run = async (args: string[], what: string) => {
    const left = deadline - now();
    if (left <= 0) throw new Error(`du ${what} ${path}: no time left of the ${Math.round((d.duBudgetMs ?? DU_BUDGET_MS) / 1000)} s measurement budget`);
    const r = await d.exec.run("du", [...args, "--", path], { timeoutMs: left });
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

/** What `sdrr cache purge` did: nothing at all (and why), or a purge with these per-mirror failures. */
export type PurgeResult = { purged: false; why: string } | { purged: true; failed: string[] };

/** The container label that records which spec a mirror was started from. */
export const SPEC_LABEL = "sdrr.spec";

/** sha256 of a mirror's exact docker args (image digest and hardening included) and its config. */
export function mirrorSpecHash(args: readonly string[], config: string): string {
  return createHash("sha256").update(JSON.stringify([args, config])).digest("hex");
}

/** The spec label of the mirror's container if it is RUNNING, else null (an error counts as not running). */
export async function runningSpec(d: MirrorDeps, m: MirrorSpec): Promise<string | null> {
  try {
    const r = await d.docker.raw(["container", "inspect", "--format", `{{.State.Running}} {{index .Config.Labels "${SPEC_LABEL}"}}`, containerName(m)], 30_000);
    const x = /^true ([0-9a-f]{64})$/.exec(r.stdout.trim());
    return r.code === 0 && x ? x[1]! : null;
  } catch { return null; }
}

/** The pinned image is present locally under exactly that digest. */
async function imagePresent(d: MirrorDeps, image: string): Promise<boolean> {
  const digests = await d.docker.repoDigests(image);
  return digests.includes(image);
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

/**
 * One quota check of one mirror (see the file comment; never throws). Over quota means a purge, then a start
 * through `restart`: the manager passes its own startMirror (config, spec label).
 */
export async function checkQuota(d: MirrorDeps, m: MirrorSpec, restart: (m: MirrorSpec) => Promise<string | null>): Promise<QuotaOutcome> {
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
    // Wipe, then start it the one way (config + spec label, #27): no
    // label-less container for the next ensure() to replace.
    const r = await runPurge(purgePlan([m], d.options, { start: false }), (args) => d.docker.raw(args, 300_000));
    if (r.ok) {
      const why = await restart(m);
      if (why === null) return { kind: "purged", mirror: m.name, ...sizes };
      failed = `start: ${why}`;
    } else failed = r.failed.map((f) => `${f.step.kind}: ${printable(f.error, 200)}`).join("; ");
  } catch (e) {
    failed = printable(String((e as Error).message ?? e), 300);
  }
  return stopped(`over its quota (${over}) and the purge failed (${failed})`);
}

/**
 * THE way a mirror is started (#25, #27): ensure(), the quota watchdog's
 * purge and `sdrr cache purge` all come here, so every container gets its
 * generated config and its `sdrr.spec` label. null when it runs on its
 * current spec, else why not. A missing image is pulled now (`pull:
 * "now"`) or handed to `pull` to fetch in the background.
 */
export async function startMirror(d: MirrorDeps, m: MirrorSpec, o: MirrorRunOptions, catalog: readonly MirrorSpec[],
  pull: "now" | ((image: string) => void)): Promise<string | null> {
  let config: string;
  try {
    config = renderConfig(m, d.net, [...catalog]);
    if (d.files.read(o.configHostPath) !== config) d.files.write(o.configHostPath, config);
  } catch (e) {
    return `couldn't write its config ${o.configHostPath}: ${printable(String((e as Error).message ?? e), 200)}`;
  }
  let args: string[];
  try { args = mirrorRunArgs(m, o); } catch (e) { return `refused to start it: ${printable(String((e as Error).message ?? e), 200)}`; }
  const spec = mirrorSpecHash(args, config);
  if ((await runningSpec(d, m)) === spec) return null;
  const image = args.find((a) => /@sha256:[0-9a-f]{64}$/.test(a));
  if (!image) return "refused to start it: no image pinned by digest in its arguments";
  if (!(await imagePresent(d, image))) {
    if (pull !== "now") {
      pull(image);
      return `its image is being pulled in the background (${image})`;
    }
    try { await d.docker.pull(image); } catch (e) { return `couldn't pull its image ${image}: ${printable(String((e as Error).message ?? e), 200)}`; }
  }
  // Any old container (exited, or on an older spec) goes; its volume stays.
  // The list that really runs (with the spec label) is checked again (#45
  // follow-up): mirrorRunArgs checked its own output, not this one.
  const final = ["run", "-d", "--label", `${SPEC_LABEL}=${spec}`, ...args.slice(2)];
  const problems = (d.argsProblems ?? mirrorArgsProblems)(final, m, o);
  if (final.filter((a) => a === "--label").length !== 1) problems.push("--label: exactly one, the agent's spec label");
  if (problems.length) return `refused to start it: weaker container args: ${printable(problems.join("; "), 300)}`;
  await d.docker.raw(["rm", "-f", containerName(m)], 60_000);
  const r = await d.docker.raw(final, 300_000);
  if (r.code !== 0) return `couldn't start it: ${printable(r.stderr.trim(), 300)}`;
  d.log(`mirror ${m.name}: started (spec ${spec.slice(0, 12)})`);
  return null;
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
  /** Mirrors ensure() couldn't start: name -> why. Retried by every ensure(); jobs go upstream meanwhile. */
  readonly startFailed = new Map<string, string>();

  constructor(d: MirrorDeps, catalog: readonly MirrorSpec[]) {
    this.d = d;
    this.catalog = catalog;
  }

  private enabled(m: MirrorSpec): boolean {
    return this.d.options(m).enabled ?? m.enabledByDefault;
  }

  /** Runnable per the catalog (pinned, enabled, quota enforced), not stopped by the watchdog, and started. */
  isUp(m: MirrorSpec): boolean {
    return notRunnable(m, this.enabled(m)) === null && !this.stopped.has(m.name) && !this.startFailed.has(m.name);
  }

  /** ensure() and the quota watchdog never act on a mirror at the same time (one chain). */
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
  /**
   * serial(), but wait at most `waitMs` for what is ahead in the chain
   * (#40 B4: preflight calls ensure() while it holds preflightLock, and a
   * quota round's two `du` runs can take minutes). On timeout `fn` never
   * runs, now or later, and the promise rejects with MirrorsBusy. The chain
   * stays in order: whoever comes next still waits for what was ahead.
   */
  private serialWithin<T>(waitMs: number, fn: () => Promise<T>): Promise<T> {
    const ahead = this.chain;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = ahead.then(() => {
      clearTimeout(timer);
      if (timedOut) return undefined as T; // gave up already: never act late
      return fn();
    });
    this.chain = run.catch(() => undefined);
    const busy = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new MirrorsBusy(`another mirror task (a quota round or a purge) is still running after ${Math.round(waitMs / 1000)} s: retrying soon`));
      }, waitMs);
    });
    return Promise.race([run, busy]);
  }
  /**
   * Whether a quota round has measured the "agent"-evicted mirrors since
   * start-up. Its stops live in memory only, so until then ensure() starts
   * none of them: a mirror the watchdog stopped before a restart must not
   * come back on its over-quota volume.
   */
  private quotaRoundDone = false;
  /** Mirror images being pulled in the background (the ref). */
  readonly pulling = new Set<string>();

  /**
   * Make every mirror that may run exist and run on its current spec
   * (issue #25: nothing else creates them after enroll, and `docker run`
   * refuses a missing bind-mounted config). Called by every preflight, and
   * by enroll / `isolate --test` for the DNS cache, always AFTER the
   * isolation rules (and, in preflight, the engine) are verified.
   *
   * - The config file is (re)written when missing or different.
   * - A running container is kept only if it was started from exactly this
   *   spec (`sdrr.spec`: a hash of its docker args, image digest included,
   *   and its config). Anything else (a pin bump, a hardening change, a new
   *   config, an exited container) gets a fresh container; the data volume,
   *   the cache, is kept.
   * - Mirrors the quota watchdog stopped stay stopped (until a purge).
   * - A missing image is pulled in the background (never inside preflight);
   *   with `pullNow` (enroll, isolate --test: a person is waiting anyway) it
   *   is pulled first.
   *
   * Returns the problems that must stop jobs: only the DNS cache's. It is
   * the only resolver a job may use (THREAT-MODEL rule 4), so without it no
   * job may start. A package mirror that isn't running is only noted
   * (startFailed, so isUp is false): jobs then use the public registry
   * (C9 still checked), and the next ensure() tries again.
   */
  ensure(o: { pullNow?: boolean; only?: ReadonlySet<string> } = {}): Promise<string[]> {
    // Bounded (B4): rejects with MirrorsBusy when a quota round holds the chain longer than lockWaitMs.
    return this.serialWithin(this.d.lockWaitMs, () => this.d.lock.with(this.d.lockWaitMs, () => this.ensureNow(o), (why) => {
      // Someone else is changing the mirrors (a purge): none counts as up,
      // and without a verified DNS cache no job starts (fail closed).
      for (const m of this.catalog) if (!o.only || o.only.has(m.name)) this.startFailed.set(m.name, why);
      return [`the rack DNS cache can't be checked: ${why}`];
    }));
  }

  /**
   * `sdrr cache purge` (C9, #27): under the mirrors lock, so no agent
   * preflight can start a mirror on its old volume halfway through. Stops
   * every mirror, removes its container and its data volume, then starts
   * each one that may run the one way (startMirror: config, spec label,
   * its image pulled now). The volumes are new, so a quota-evicted mirror
   * doesn't wait for a quota round.
   *
   * `purged: false` = nothing at all was removed (the lock is held, the rules
   * aren't loaded as generated, or the plan can't be built, e.g. plain runc).
   * Otherwise `failed` has one "<mirror>: <step> failed: <why>" per failure
   * ([] = all done). A mirror whose wipe failed is NOT started again: it
   * could come back on its old volume (C9). It is stopped and stays down
   * (jobs use the public registry) until a purge succeeds.
   */
  purgeAll(): Promise<PurgeResult> {
    return this.serial(() => this.d.lock.with<PurgeResult>(this.d.lockWaitMs, async () => {
      let rules: { ok: boolean; problems: string[] };
      try { rules = await this.d.rulesOk(); } catch (e) { rules = { ok: false, problems: [`couldn't check them: ${printable(String((e as Error).message ?? e), 200)}`] }; }
      if (!rules.ok) return { purged: false, why: `the isolation rules aren't loaded as generated: ${printable(rules.problems.join("; "), 300)}` };
      let plan: PurgeStep[];
      try { plan = purgePlan([...this.catalog], this.d.options, { start: false }); } catch (e) { return { purged: false, why: `its plan can't be built: ${printable(String((e as Error).message ?? e), 300)}` }; }
      const r = await runPurge(plan, (args) => this.d.docker.raw(args, 300_000));
      const nameOf = (s: PurgeStep) => this.catalog.find((m) => (s.kind === "rm-volume" ? volumeName(m) === s.volume : s.kind !== "start" && containerName(m) === s.container))?.name ?? "?";
      const failed = r.failed.map((f) => `${nameOf(f.step)}: ${f.step.kind} failed: ${printable(f.error, 300)}`);
      const notWiped = new Set(r.failed.map((f) => nameOf(f.step)));
      for (const m of this.catalog) { this.stopped.delete(m.name); this.startFailed.delete(m.name); }
      for (const m of this.catalog) {
        if (notWiped.has(m.name)) {
          await stopMirror(this.d, m).catch(() => false);
          this.startFailed.set(m.name, "its purge failed: not started again on its old volume");
          continue;
        }
        const o = this.d.options(m);
        if (notRunnable(m, o.enabled ?? m.enabledByDefault) !== null) continue;
        const why = await this.ensureOne(m, o, true);
        if (why !== null) { this.startFailed.set(m.name, why); failed.push(`${m.name}: start failed: ${why}`); }
      }
      return { purged: true, failed };
    }, (why) => ({ purged: false, why })));
  }

  private async ensureNow(opt: { pullNow?: boolean; only?: ReadonlySet<string> }): Promise<string[]> {
    const problems: string[] = [];
    for (const m of this.catalog) {
      if (opt.only && !opt.only.has(m.name)) continue;
      const o = this.d.options(m);
      const notOk = notRunnable(m, o.enabled ?? m.enabledByDefault);
      if (notOk !== null) {
        if (m.name === "dns") problems.push(`the rack DNS cache may not run here: ${notOk}`);
        continue;
      }
      if (this.stopped.has(m.name)) continue;
      if (m.eviction === "agent" && !this.quotaRoundDone) {
        this.startFailed.set(m.name, "waiting for the first quota round"); // not up yet: jobs go upstream
        continue;
      }
      const why = await this.ensureOne(m, o, opt.pullNow === true);
      if (why === null) {
        if (this.startFailed.delete(m.name)) this.d.log(`mirror ${m.name}: running`);
        continue;
      }
      if (this.startFailed.get(m.name) !== why) this.d.log(`mirror ${m.name}: ${why}`);
      this.startFailed.set(m.name, why);
      if (m.name === "dns") problems.push(`the rack DNS cache isn't running: ${why}`);
    }
    return problems;
  }

  /** null when the mirror runs on its current spec, else why not. */
  private ensureOne(m: MirrorSpec, o: MirrorRunOptions, pullNow: boolean): Promise<string | null> {
    return startMirror(this.d, m, o, this.catalog, pullNow ? "now" : (image) => this.pullInBackground(image));
  }

  private pullInBackground(image: string): void {
    if (this.pulling.has(image)) return;
    this.pulling.add(image);
    this.d.log(`mirror image ${image}: pulling in the background`);
    void this.d.docker.pull(image)
      .then(() => this.d.log(`mirror image ${image}: pulled`))
      .catch((e) => this.d.log(`mirror image ${image}: pull failed: ${printable(String((e as Error).message ?? e), 200)}`))
      .finally(() => this.pulling.delete(image));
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
  checkQuotas(): Promise<QuotaOutcome[]> {
    return this.serial(() => this.d.lock.with(this.d.lockWaitMs, async () => {
      const out = await this.checkQuotasNow();
      this.quotaRoundDone = true;
      return out;
    }, (why) => {
      // A purge is wiping the volumes anyway; measure again next round.
      this.d.log(`quota round skipped: ${why}`);
      return [];
    }));
  }

  private async checkQuotasNow(): Promise<QuotaOutcome[]> {
    const out: QuotaOutcome[] = [];
    // A mirror the options turn OFF (a low-memory machine) must not keep
    // running unwatched from before (one started before the options changed;
    // mirrors never restart by themselves, --restart no): stop it. Checked every round, so the first round after start-up too.
    for (const m of this.catalog) {
      if (this.d.options(m).enabled !== false || !(await containerRunning(this.d, m))) continue;
      const ok = await stopMirror(this.d, m);
      this.d.log(`mirror ${m.name}: turned off on this machine${ok ? ": stopped" : ", but it couldn't be stopped"}`);
      if (!ok) out.push({ kind: "stopped", mirror: m.name, reason: "turned off on this machine, but still running (docker stop and rm failed)" });
    }
    for (const m of this.watched()) {
      const o = await checkQuota(this.d, m, (x) => this.ensureOne(x, this.d.options(x), true));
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
export function mirrorOptions(runtime: RackRuntime, memTotalGib: number, stateDir: string = PATHS.stateDir): (m: MirrorSpec) => MirrorRunOptions {
  const small = memoryTier(Math.round(memTotalGib * 10) / 10) !== "standard";
  return (m) => ({
    runtime: DOCKER_RUNTIME_NAME[runtime],
    configHostPath: `${stateDir}/mirrors/${m.name}/${posix.basename(m.configPath)}`,
    resolvers: [...NETWORK.upstreamResolvers],
    ...(small && !SMALL_TIER_MIRRORS.has(m.name) ? { enabled: false } : {}),
  });
}
