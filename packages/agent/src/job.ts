/**
 * One job on one slot (docs/ARCHITECTURE.md "Job lifecycle (per runner slot)").
 *
 *   1. paused (flag file, or the broker says not approved / watchdog hold)?
 *      Then don't ask for a job.
 *   2. Preflight, fail closed (NETWORK-ISOLATION "Fail closed"): re-apply and
 *      verify the nft rules, check the runner version deadline, the image,
 *      free disk, and run the QUICK discovery self-test in a real job
 *      container. Any failure: unhealthy, and /jit is never called.
 *   3. POST /jit (signed). The broker decides group, name and labels.
 *   4. The net side decoded and checked the JIT config (decodeJitConfig) and
 *      sends only the runner's three files as blobs; root checks their shape
 *      (runnerConfigBytes; anything else: unhealthy, no runner). A
 *      fresh scratch dir, the three files written into its `cfg` (0600, the
 *      runner's uid; mounted at /home/runner/_cfg, where the image links
 *      them), and a fresh hardened container (checked flag by flag before it
 *      starts) running `bin/Runner.Listener run` (RUNNER_CMD): no
 *      --jitconfig, no secret in any argv or environment. A mirror that
 *      isn't up gets its registry override (`-e NPM_CONFIG_REGISTRY=https://...`),
 *      so the job goes to the public registry instead.
 *      The runner connects and waits idle: the warm runner.
 *   5. Wait for it to exit (one job), in two phases (#40 B1):
 *        idle  until the runner starts a job (its _diag Worker_*.log
 *              appears, jobStarted in scratch.ts), at most idleMaxMs
 *              (RUNNER_IDLE_MAX_MS). Past that the idle runner is stopped
 *              and the slot starts over with a fresh preflight and
 *              self-test, so the checks a job runs behind are never older
 *              than the idle cap.
 *        job   from the moment the job started: jobMaxMs (job_max_hours).
 *              The idle time before it never counts against the job.
 *      Alongside: the disk watchdog (below the floor: stop the job, report
 *      "disk") and the rules re-check (S4).
 *   6. Copy _diag to the root-only spool (redacted), then delete the
 *      container and the scratch, whatever happened. Rule 1.
 * Log upload happens elsewhere, in the background (spool.ts).
 */

import type { Flavor, RunnerJit } from "@sdrr/shared";
import {
  containerArgsProblems, jobContainerArgs, printable, type HostFacts, type Mirror, type RackRuntime, type RulesetSpec,
} from "@sdrr/isolation";
import { BAD_JIT_CONFIG, JitConfigError, RUNNER_USER, labelFlavor, labelRamProblems, richestFlavor, runnerConfigBytes } from "@sdrr/shared";
import { checkEngine, checkRules, ensureRules, runSelftest, type CheckResult, type SelftestDeps } from "./checks.ts";
import type { ForwardDecision } from "./forward.ts";
import { BrokerError } from "./broker.ts";
import type { Docker } from "./docker.ts";
import { runnerExpired, type ImageManager } from "./images.ts";
import { removeJob, retryStuck, type Registry } from "./registry.ts";
import { jobStarted, makeScratch, writeRunnerConfig, type ScratchDeps } from "./scratch.ts";
import { MirrorsBusy } from "./mirrors.ts";
import { spoolDiag } from "./spool.ts";
import type { Exec } from "./sys.ts";

export interface JobConfig {
  runtime: RackRuntime;
  runnerDeadline: string | null;
  probeNode: string;
  dnsIp: string;
  mirrors: Mirror[];
  resolvers: string[];
  limits: { memory: string; cpus: string; pids: number };
  diskFloorBytes: number;
  jobMaxMs: number;
  /**
   * How long a warm runner may wait for a job before it is recycled (B1).
   * Unset: RUNNER_IDLE_MAX_MS. Not a rack setting (config/rack.json has no
   * field for it); tests set it to drive the fake clock.
   */
  idleMaxMs?: number;
  /**
   * The rack label this machine's LIVE RAM gives it (shared memoryTier:
   * sd-rack or sd-rack-small). The broker labels runners from the RAM
   * recorded at enrollment; if the two ever disagree (a MemTotal shift, a
   * wrong report), a runner is never started: normal jobs must not land on
   * a machine running the small tier, nor small-tier settings serve them.
   */
  rackLabel: string;
  /**
   * This machine's LIVE RAM (MemTotal GiB, one decimal, as rackLabel; read
   * when the agent starts, like rackLabel, not per job). A JIT
   * whose labels ask for a flavor below its RAM floor (img-wp-e2e: the 8 GB
   * class, shared labels.ts FLAVOR_MIN_RAM_CLASS_GB) is refused and no runner
   * is started, whatever the broker labelled it.
   */
  ramGib: number;
  /**
   * The spec the rules were last applied with. Its dropForeignForward is
   * re-decided at EVERY preflight (forward.ts) and written back here, under
   * the preflight lock, so the mid-job rules check (S4) verifies exactly
   * what the last preflight loaded. Until the first preflight it is true.
   */
  spec: RulesetSpec;
}

export interface JobDeps {
  exec: Exec;
  docker: Docker;
  broker: { jit(slot: number): Promise<RunnerJit> };
  registry: Registry;
  images: ImageManager;
  scratch: ScratchDeps & { root: string };
  paths: { rulesFile: string; spoolDir: string; probeDir: string; engineConfig: string };
  host: () => Promise<HostFacts>;
  controls: SelftestDeps["controls"];
  freeBytes: (path: string) => number;
  isPaused: () => boolean;
  now: () => number;
  newId: () => string;
  log: (m: string) => void;
  /** Serializes preflight across slots (one nft load / self-test at a time). */
  preflightLock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Disk watchdog poll interval (ms). */
  diskPollMs?: number;
  /** Rules re-check interval while a job runs (ms, S4). */
  rulesPollMs?: number;
  /** How often the idle/job phase watchdog looks at the runner and the clock (ms, B1). */
  phasePollMs?: number;
  /** The statfs magic of the filesystem holding a path (scratch must not be RAM-backed). */
  fsType: (path: string) => number;
  /** The job container args checker (default containerArgsProblems; tests replace it to make it refuse). */
  argsProblems?: typeof containerArgsProblems;
  /**
   * Registry overrides for mirrors that aren't up right now (mirrors.ts
   * MirrorManager.jobEnv): the job goes to the public registries instead.
   * Checked key by key by the container builder and checker.
   */
  jobEnv: () => Record<string, string>;
  /**
   * Make the mirrors that may run exist and run (MirrorManager.ensure).
   * Runs in every preflight once the rules and the engine are verified;
   * returns the problems that stop jobs (the DNS cache not running).
   */
  ensureMirrors: () => Promise<string[]>;
  /**
   * Whether the rules carry the foreign-forward drop right now
   * (forward.ts decideForwardDrop: the install manifest AND the host's
   * firewall). Unset means drop (fail closed). Must not throw; if it does,
   * the drop is kept.
   */
  forwardDrop?: () => Promise<ForwardDecision>;
  /** The sdrr-agent group: spooled logs become root:<group> 0640 so the net process can read (never write) them. Unset/null: root-only (tests). */
  spoolGroup?: number | null;
}

export type JobOutcome =
  | { kind: "paused" }
  /**
   * Not unhealthy, not a job: preflight is waiting for something on its way
   * (the base image still being pulled, a mirror quota round in progress).
   * No /jit was made; the slot polls again soon (agent.ts WAITING_POLL_MS).
   * Never reported as an isolation failure (#40 B3).
   */
  | { kind: "waiting"; reason: string }
  | { kind: "unhealthy"; problems: string[] }
  /**
   * /jit failed. `code` is the broker's error code (shared contract) or a
   * client-side one (bad_json, http_error, ...); null when there was no HTTP
   * answer at all (network down, timeout). `status` is the HTTP status, if any.
   * The agent decides retry vs stop from these (agent.ts brokerErrorAction).
   */
  | { kind: "broker_error"; error: string; code: string | null; status: number | null }
  | { kind: "refused"; problems: string[] }
  /**
   * exit: the runner's exit code; "timeout" = the job hit jobMaxMs (counted
   * from the job's start); "idle" = no job came within the idle cap and the
   * warm runner was recycled (none had started).
   */
  | { kind: "done"; runner: string; exit: number | "timeout" | "idle"; disk: boolean; spooled: boolean };

/**
 * The idle cap of a warm runner (B1): 45 minutes. A runner that got no job
 * by then is stopped and replaced, which re-runs the whole preflight (rules,
 * engine, mirrors, the quick self-test). Long enough that a busy rack rarely
 * recycles, short enough that a job never runs behind checks hours old.
 * The cost: a job GitHub assigns within one poll interval before the cap
 * can be stopped before the agent sees it start; GitHub then fails that job
 * (its runner went away) and it has to be re-run. 🔶 rare; checked on s5.
 */
export const RUNNER_IDLE_MAX_MS = 45 * 60_000;
/** How often the phase watchdog looks (default for JobDeps.phasePollMs). */
export const PHASE_POLL_MS = 5_000;
/** After a stop, the kill is repeated this often until the container exits. */
export const KILL_RETRY_MS = 30_000;
/** After a stop that hasn't taken this long, the container is force-removed (rm -f). */
export const KILL_ESCALATE_MS = 120_000;
/** `docker wait`'s own timeout on top of idle + job: a backstop only; the phase watchdog stops the runner first. */
export const WAIT_BACKSTOP_MS = 10 * 60_000;

/** What preflight found: ok, problems (unhealthy), or nothing wrong but something still on its way (waiting). */
export interface PreflightResult extends CheckResult { waiting?: string }

/** statfs f_type magics of RAM-backed filesystems (linux/magic.h): TMPFS_MAGIC, RAMFS_MAGIC. */
export const RAM_FS: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

const RUNNER = (() => { const [u, g] = RUNNER_USER.split(":").map(Number); return { uid: u!, gid: g! }; })();

/**
 * The command the runner container runs (images/flavors.json `runnerCommand`).
 *
 * Why not `run.sh --jitconfig "$jit"` (what this was until #40; reproduced
 * in the built base image under the job's args, images/test-flavors-runtime.sh):
 *   - run.sh first copies run-helper.sh.template to run-helper.sh in the
 *     runner's root directory (actions/runner v2.338.2
 *     src/Misc/layoutroot/run.sh 41, in runWithManualTrap: the image sets
 *     RUNNER_MANUALLY_TRAP_SIG=1; line 17 without it). That directory is
 *     root-owned and the root fs read-only, so the copy fails, run.sh can't find
 *     run-helper.sh, prints "Exiting runner..." and exits 127: no runner
 *     ever started.
 *   - Runner.Listener with --jitconfig doesn't get to it either: the image
 *     links .runner, .credentials and .credentials_rsaparams into _cfg, and
 *     HostContext's constructor already reads .credentials
 *     (src/Runner.Common/HostContext.cs 222 -> 302-304), because .NET's
 *     File.Exists is true for a link whose target is missing; it aborts
 *     with an unhandled FileNotFoundException before --jitconfig would be
 *     written out (src/Runner.Listener/Runner.cs 234-262).
 * So the agent writes the decoded files into _cfg (writeRunnerConfig) and
 * starts the listener directly, as run-helper.sh would
 * (`bin/Runner.Listener run`, run-helper.sh.template 36). No secret is on
 * any command line or in any environment, inside or outside the sandbox;
 * the job can read the runner's files in _cfg (same uid), which is the
 * runner's own design: a JIT config is single-use and bound to this one
 * ephemeral runner, which the job already controls.
 *
 * Without run.sh / run-helper.sh there is no restart loop: whatever the
 * listener exits with ends the container, and the slot starts over with a
 * fresh preflight and a new JIT config (an ephemeral runner exits after its
 * one job anyway; a self-update can't install, the image blocks it).
 */
export const RUNNER_CMD: readonly string[] = ["/home/runner/bin/Runner.Listener", "run"];

/** The flavors a runner's img-* labels name (order kept, duplicates dropped). */
export function labelledFlavors(labels: readonly string[]): string[] {
  return [...new Set(labels.map(labelFlavor).filter((f): f is string => f !== null))];
}

/**
 * The image flavor for a JIT runner. The broker labels a runner with one
 * img-<flavor> per flavor the machine has ready (shared deriveLabels), and
 * GitHub gives the runner any job whose runs-on labels it ALL carries, so the
 * job may have asked for any of them (or for none: base). The flavors are one
 * chain (shared FLAVOR_PARENT, from images/flavors.Dockerfile: each is built
 * FROM the one below), so the richest labelled flavor contains every other
 * one and serves them all. Labels off one chain path, or an unknown flavor:
 * refused (fail closed, richestFlavor), never a guess.
 */
export function flavorFor(labels: readonly string[]): Flavor | { error: string } {
  const r = richestFlavor(labelledFlavors(labels));
  return "error" in r ? { error: r.error } : r.flavor;
}

/** Everything that must hold before asking for a job. Fail closed on any problem. */
export async function preflight(d: JobDeps, c: JobConfig): Promise<PreflightResult> {
  const problems: string[] = [];
  if (runnerExpired(c.runnerDeadline, new Date(d.now()))) problems.push(`runner version is past GitHub's deadline (${c.runnerDeadline}): update the image`);
  const base = d.images.ready("base");
  // S2: a container we couldn't remove blocks everything until it's gone.
  if (d.registry.stuck.size) {
    const left = await retryStuck(d.registry, d.docker, d.log);
    if (left.length) return { ok: false, problems: left };
  }
  let free: number | null = null;
  try { free = d.freeBytes(d.scratch.root); } catch (e) { problems.push(`can't read free disk space: ${String((e as Error).message)}`); }
  // null = unreadable (reported above); 0 free is simply below the floor.
  if (free !== null && free < c.diskFloorBytes * 2) problems.push(`free disk ${Math.floor(free / 2 ** 30)} GiB is below twice the ${Math.floor(c.diskFloorBytes / 2 ** 30)} GiB floor`);
  // Scratch must be on the SSD, never RAM (SANDBOX: "never tmpfs").
  try {
    const t = d.fsType(d.scratch.root);
    if (RAM_FS.has(t)) problems.push(`scratch ${d.scratch.root} is on a RAM filesystem (tmpfs/ramfs): job scratch must be on the SSD`);
  } catch (e) { problems.push(`can't read the scratch filesystem type: ${String((e as Error).message)}`); }
  // B3: the base image still on its way is neither a fault nor an isolation
  // result: wait (no rules load, no self-test, no /jit) and look again soon.
  // Next to a real problem it is listed with it (unhealthy).
  // A pull that FAILED ITS CHECK (digest mismatch, signature) is a real
  // problem, never "waiting" (#40 review): a supply-chain signal is raised.
  if (!base) {
    const f = d.images.failure("base");
    if (f?.check) problems.push(`the base image failed its check: ${printable(f.error, 200)}`);
    else {
      const why = `the base image isn't pulled and verified yet${f ? ` (last pull failed: ${printable(f.error, 200)}; retried)` : ""}`;
      if (!problems.length) return { ok: false, problems: [], waiting: why };
      problems.push(why);
    }
  }
  // Re-decide the foreign-forward drop every time (fail closed): forwarding
  // that was the owner's at enroll may since have lost the firewall that
  // made it safe (system Docker uninstalled) while 90-sdrr.conf still turns
  // forwarding on at every boot.
  let forward: ForwardDecision;
  try { forward = d.forwardDrop ? await d.forwardDrop() : { drop: true, reason: "no forwarding decision wired: the host forwards only rack traffic" }; } catch (e) {
    forward = { drop: true, reason: `couldn't decide (${printable(String((e as Error).message ?? e), 200)}): the host forwards only rack traffic` };
  }
  if (forward.drop !== c.spec.dropForeignForward) d.log(`foreign forwarding: now ${forward.drop ? "dropped" : "left alone"} (${forward.reason})`);
  c.spec = { ...c.spec, dropForeignForward: forward.drop };
  const rules = await ensureRules(d.exec, c.spec, d.paths.rulesFile);
  if (!rules.ok) problems.push(...rules.problems.map((p) => `rules: ${p}`));
  else d.registry.halt = null; // re-applied and verified: jobs may run again
  // The engine as configured and as running (S6): a default of runc, a lost
  // runtime or a changed network would weaken every job started next.
  const engine = await checkEngine(d.docker, d.paths.engineConfig, c.runtime, c.spec);
  if (!engine.ok) problems.push(...engine.problems.map((p) => `engine: ${p}`));
  if (problems.length || !base) return { ok: false, problems };
  // Only now (rules and engine verified) may a mirror be (re)started (#25).
  let mirrorProblems: string[];
  try { mirrorProblems = await d.ensureMirrors(); } catch (e) {
    // B4: a quota round held the mirrors past the wait bound. No job (fail
    // closed: the DNS cache wasn't checked), but not a fault: retry soon.
    if (e instanceof MirrorsBusy) return { ok: false, problems: [], waiting: `mirrors: ${e.message}` };
    mirrorProblems = [`couldn't check them: ${printable(String((e as Error).message ?? e), 200)}`];
  }
  if (mirrorProblems.length) return { ok: false, problems: mirrorProblems.map((p) => `mirrors: ${p}`) };
  const st = await runSelftest({ docker: d.docker, registry: d.registry, scratch: d.scratch, controls: d.controls, newId: d.newId }, {
    mode: "quick", runtime: c.runtime, image: base, probeNode: c.probeNode, dnsIp: c.dnsIp, host: await d.host(),
    mirrors: c.mirrors, resolvers: c.resolvers, limits: c.limits, probeDir: d.paths.probeDir,
  });
  if (!st.ok) problems.push(...st.problems.map((p) => `self-test: ${p}`));
  return { ok: problems.length === 0, problems };
}

/** Run one job on `slot` (or decline, with the reason). Never leaves a container or scratch behind. */
export async function runOneJob(d: JobDeps, c: JobConfig, slot: number): Promise<JobOutcome> {
  if (d.isPaused()) return { kind: "paused" };
  const pf = await d.preflightLock(() => preflight(d, c));
  if (!pf.ok) return pf.waiting !== undefined && !pf.problems.length ? { kind: "waiting", reason: pf.waiting } : { kind: "unhealthy", problems: pf.problems };

  let jit: RunnerJit;
  try { jit = await d.broker.jit(slot); } catch (e) {
    const be = e instanceof BrokerError ? e : null;
    // The net side refused the JIT config (decodeJitConfig): a fault, so the
    // machine is reported unhealthy and backs off (agent.ts brokerErrorAction).
    const code = be ? be.code : e instanceof JitConfigError ? BAD_JIT_CONFIG : null;
    return { kind: "broker_error", error: printable(String((e as Error).message ?? e), 300), code, status: be ? be.status : null };
  }

  if (!jit.labels.includes(c.rackLabel)) {
    return { kind: "refused", problems: [`the broker labelled ${jit.runner_name} ${jit.labels.filter((l) => l.startsWith("sd-rack")).join(",") || "without a rack label"}, but this machine's RAM now makes it ${c.rackLabel}: no runner started (re-enroll it: ./setup.sh remove, then ./setup.sh)`] };
  }
  // The flavor RAM floor, against the live RAM: an E2E runner never starts on a below-floor machine.
  const ramProblems = labelRamProblems(jit.labels, c.ramGib);
  if (ramProblems.length) {
    return { kind: "refused", problems: ramProblems.map((p) => `the broker labelled ${jit.runner_name} for a flavor this machine can't take: ${p}: no runner started (the broker labels from the RAM recorded at enrollment: after a RAM change, re-enroll this machine)`) };
  }
  const flavor = flavorFor(jit.labels);
  if (typeof flavor !== "string") return { kind: "refused", problems: [flavor.error] };
  const image = d.images.ready(flavor);
  if (!image) return { kind: "refused", problems: [`runner labels ask for img-${flavor}, but that image isn't ready here`] };
  // Every labelled flavor must be ready too, not only the richest: a label
  // for an image this machine doesn't have means the broker's view (the last
  // heartbeat) and the machine disagree, so no runner starts on it.
  const notReady = labelledFlavors(jit.labels).filter((f) => !d.images.ready(f as Flavor));
  if (notReady.length) return { kind: "refused", problems: [`runner labels ask for ${notReady.map((f) => `img-${f}`).join(", ")}, but that image isn't ready here (the broker labels from the last heartbeat): no runner started`] };
  // The runner's config files as bytes. The net side already decoded and
  // checked the JIT config; root only re-checks the IPC shape (exactly the
  // three names, 1..8 KiB each) and never parses their content. Failing
  // that is an isolation-side fault (unhealthy), never a guess.
  let runnerConfig: ReturnType<typeof runnerConfigBytes>;
  try { runnerConfig = runnerConfigBytes(jit.runner_config); } catch (e) {
    const why = e instanceof JitConfigError ? e.message : "the runner config couldn't be read";
    return { kind: "unhealthy", problems: [`${why}: no runner started for ${jit.runner_name}`] };
  }

  const id = `${slot}-${d.newId()}`;
  const name = `sdrr-job-${id}`;
  let scratch: string | null = null;
  let gone = false;
  d.registry.containers.add(name); // registered BEFORE docker run: a half-started run is still removed

  const body = async (): Promise<JobOutcome> => {
    const dir = makeScratch(d.scratch.root, id, RUNNER, d.scratch);
    scratch = dir;
    d.registry.scratch.add(dir);
    const args = jobContainerArgs({
      name, runtime: c.runtime, image, scratchRoot: d.scratch.root,
      memory: c.limits.memory, cpus: c.limits.cpus, pidsLimit: c.limits.pids, dnsIp: c.dnsIp,
      registryEnv: d.jobEnv(), cmd: [...RUNNER_CMD],
    });
    const problems = (d.argsProblems ?? containerArgsProblems)(args, { scratchRoot: d.scratch.root, dnsIp: c.dnsIp, cmd: RUNNER_CMD });
    // An isolation check failing: unhealthy (reported, alerted), never a sticky "refused" notice (#40 review).
    if (problems.length) return { kind: "unhealthy", problems: problems.map((p) => `container args: ${p}`) };
    // Into this job's own fresh scratch only (the `cfg` mount the checker
    // just required), before the container exists. A failure throws: the
    // catch below reports it and the scratch is removed.
    writeRunnerConfig(dir, runnerConfig, RUNNER, d.scratch);
    // No secret in argv or env: the runner reads its config from _cfg.
    await d.docker.run(args);
    d.log(`slot ${slot}: warm runner ${jit.runner_name} (${flavor}) started`);

    // Wait for the one job, with two watchdogs alongside.
    let disk = false;
    const diskTimer = setInterval(() => {
      let free = Infinity;
      try { free = d.freeBytes(d.scratch.root); } catch { free = 0; } // can't read: treat as full (fail closed)
      if (free < c.diskFloorBytes && !disk) {
        disk = true;
        d.log(`slot ${slot}: free disk below the floor: stopping ${jit.runner_name}`);
        void d.docker.kill(name);
      }
    }, d.diskPollMs ?? 15_000);
    // S4: the rules are re-verified while jobs run, not only before. If they're
    // gone or changed, EVERY job container (any slot) is stopped at once.
    let checking = false;
    const rulesTimer = setInterval(() => {
      if (checking) return;
      checking = true;
      void checkRules(d.exec, c.spec).then((r) => {
        if (!r.ok) haltAll(d, r.problems.map((p) => `rules: ${p}`), `slot ${slot}`);
      }, (e) => haltAll(d, [`rules: couldn't check them: ${String((e as Error).message ?? e)}`], `slot ${slot}`))
        .finally(() => { checking = false; });
    }, d.rulesPollMs ?? 15_000);
    // B1: two phases. Idle until the runner starts its job (at most idleMax),
    // then the job limit, counted from the job's start. Times come from
    // d.now() (the injected clock), looked at every phasePollMs.
    const idleMax = c.idleMaxMs ?? RUNNER_IDLE_MAX_MS;
    const warmAt = d.now();
    let jobAt: number | null = null;
    let stopped: "idle" | "timeout" | null = null;
    let stoppedAt = 0, lastKill = 0, removing = false;
    const phaseTimer = setInterval(() => {
      const t = d.now();
      if (stopped) {
        // A kill that didn't take (Docker.kill swallows errors) is retried
        // every KILL_RETRY_MS, and after KILL_ESCALATE_MS the container is
        // force-removed: the limit holds within minutes, never only at the
        // docker wait backstop (#40 review).
        if (t - lastKill >= KILL_RETRY_MS) { lastKill = t; void d.docker.kill(name); }
        if (!removing && t - stoppedAt >= KILL_ESCALATE_MS) {
          removing = true;
          d.log(`slot ${slot}: ${jit.runner_name} is still running ${Math.round((t - stoppedAt) / 1000)} s after its stop: removing it (rm -f)`);
          void d.docker.remove(name);
        }
        return;
      }
      // Looked at first, so a job seen starting this very tick is never stopped as idle.
      if (jobAt === null && jobStarted(dir, d.log)) {
        jobAt = t;
        d.log(`slot ${slot}: ${jit.runner_name} started a job after ${Math.round((t - warmAt) / 60_000)} min idle: its ${Math.round(c.jobMaxMs / 60_000)} min limit starts now`);
      }
      if (jobAt === null && t - warmAt >= idleMax) {
        stopped = "idle";
        stoppedAt = lastKill = t;
        d.log(`slot ${slot}: ${jit.runner_name} got no job in ${Math.round(idleMax / 60_000)} min: recycling it (fresh preflight and self-test)`);
        void d.docker.kill(name);
      } else if (jobAt !== null && t - jobAt >= c.jobMaxMs) {
        stopped = "timeout";
        stoppedAt = lastKill = t;
        d.log(`slot ${slot}: ${jit.runner_name} hit the ${Math.round(c.jobMaxMs / 60_000)} min job limit`);
        void d.docker.kill(name);
      }
    }, d.phasePollMs ?? PHASE_POLL_MS);
    let exit: number | "timeout" | "idle";
    try {
      // The backstop covers a job that starts right at the idle cap and runs its full limit.
      const w = await d.docker.wait(name, idleMax + c.jobMaxMs + WAIT_BACKSTOP_MS);
      exit = stopped ?? w;
    } finally { clearInterval(diskTimer); clearInterval(rulesTimer); clearInterval(phaseTimer); }
    if (exit === "timeout" && stopped === null) d.log(`slot ${slot}: ${jit.runner_name}: docker wait hit its backstop`);

    // S2: the container must be verifiably gone BEFORE its scratch is read:
    // scratch.ts's no-symlink-swap guarantee assumes nothing in the job can
    // still change it (on timeout the container is still running here).
    gone = await d.docker.remove(name);
    let spooled = false;
    if (!gone) d.log(`slot ${slot}: ${name} couldn't be removed: its logs aren't read and its scratch is kept`);
    else {
      try { spooled = spoolDiag(scratch, d.paths.spoolDir, jit.runner_name, d.now(), d.log, d.spoolGroup ?? null) !== null; } catch (e) { d.log(`slot ${slot}: couldn't spool logs: ${String((e as Error).message)}`); }
    }
    if (d.registry.halt) return { kind: "unhealthy", problems: [...d.registry.halt, `(${jit.runner_name} was stopped: the rules changed while it ran)`] };
    return { kind: "done", runner: jit.runner_name, exit, disk, spooled };
  };

  let outcome: JobOutcome;
  try {
    outcome = await body();
  } catch (e) {
    // S3: `docker run` failing after /jit, a scratch that can't be made, ...
    // An unhealthy outcome, never an exception that kills the slot.
    outcome = { kind: "unhealthy", problems: [`job ${name} couldn't run: ${printable(String((e as Error).message ?? e), 300)}`] };
  }
  // Always: remove the container (verified), and its scratch only once it's gone.
  gone = await removeJob(d.registry, d.docker, name, scratch, d.log, gone);
  if (!gone) {
    const stuck = `container ${name} couldn't be removed: no job until it's gone`;
    outcome = outcome.kind === "unhealthy" ? { ...outcome, problems: [...outcome.problems, stuck] } : { kind: "unhealthy", problems: [stuck] };
  }
  return outcome;
}

/** Rules lost or changed mid-job: kill every job container on the machine and hold until preflight re-applies them. */
function haltAll(d: JobDeps, problems: string[], who: string): void {
  if (d.registry.halt) return;
  d.registry.halt = problems;
  d.log(`${who}: ${problems.join("; ")}: stopping every job`);
  for (const n of d.registry.containers) void d.docker.kill(n);
}
