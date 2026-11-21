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
 *   4. A fresh scratch dir and a fresh hardened container (checked flag by
 *      flag before it starts), `run.sh --jitconfig`. A mirror that isn't up
 *      gets its registry override (`-e NPM_CONFIG_REGISTRY=https://...`),
 *      so the job goes to the public registry instead. The JIT config reaches
 *      the container through the docker CLI's environment (`-e SDRR_JIT_CONFIG`
 *      by name), never the host command line (see RUNNER_CMD).
 *      The runner registers and waits idle: the warm runner.
 *   5. Wait for it to exit (one job), with a hard time limit and the disk
 *      watchdog (below the floor: stop the job, report "disk").
 *   6. Copy _diag to the root-only spool (redacted), then delete the
 *      container and the scratch, whatever happened. Rule 1.
 * Log upload happens elsewhere, in the background (spool.ts).
 */

import type { Flavor, JitResponse } from "@sdrr/shared";
import {
  containerArgsProblems, jobContainerArgs, printable, type HostFacts, type Mirror, type RackRuntime, type RulesetSpec,
} from "@sdrr/isolation";
import { JIT_CONFIG_ENV, RUNNER_USER, labelFlavor, labelRamProblems, richestFlavor } from "@sdrr/shared";
import { checkEngine, checkRules, ensureRules, runSelftest, type CheckResult, type SelftestDeps } from "./checks.ts";
import type { ForwardDecision } from "./forward.ts";
import { BrokerError } from "./broker.ts";
import type { Docker } from "./docker.ts";
import { runnerExpired, type ImageManager } from "./images.ts";
import { removeJob, retryStuck, type Registry } from "./registry.ts";
import { makeScratch, type ScratchDeps } from "./scratch.ts";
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
  broker: { jit(slot: number): Promise<JitResponse> };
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
  /** The statfs magic of the filesystem holding a path (scratch must not be RAM-backed). */
  fsType: (path: string) => number;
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
  | { kind: "unhealthy"; problems: string[] }
  /**
   * /jit failed. `code` is the broker's error code (shared contract) or a
   * client-side one (bad_json, http_error, ...); null when there was no HTTP
   * answer at all (network down, timeout). `status` is the HTTP status, if any.
   * The agent decides retry vs stop from these (agent.ts brokerErrorAction).
   */
  | { kind: "broker_error"; error: string; code: string | null; status: number | null }
  | { kind: "refused"; problems: string[] }
  | { kind: "done"; runner: string; exit: number | "timeout"; disk: boolean; spooled: boolean };

/** statfs f_type magics of RAM-backed filesystems (linux/magic.h): TMPFS_MAGIC, RAMFS_MAGIC. */
export const RAM_FS: ReadonlySet<number> = new Set([0x01021994, 0x858458f6]);

const RUNNER = (() => { const [u, g] = RUNNER_USER.split(":").map(Number); return { uid: u!, gid: g! }; })();

/**
 * The command the runner container runs.
 *
 * On the HOST, the JIT config is never in any argv: the agent hands it to the
 * docker CLI as an environment variable (root-only /proc/<pid>/environ) and
 * the run args say only `-e SDRR_JIT_CONFIG`. The `sh -c` text below is a
 * fixed string with no secret in it.
 *
 * INSIDE the sandbox, precisely what stays visible: the shell copies the
 * value into an unexported variable and unsets SDRR_JIT_CONFIG before exec,
 * so run.sh, the runner and every job step start WITHOUT it in their
 * environment. But run.sh and Runner.Listener do receive it as
 * `--jitconfig <value>`, so their /proc/<pid>/cmdline inside the container
 * shows it to processes of the same sandbox (the job runs as the same uid,
 * and can read the runner's own files and memory anyway). That is the
 * runner's own design: a JIT config is single-use and bound to this one
 * ephemeral runner, which the job already controls. Host processes don't
 * see the sandbox's /proc: gVisor's sentry and Kata's guest kernel keep the
 * sandboxed argv out of the host's process table (🔶 checked on s5,
 * docs/MANUAL-CHECKLIST.md).
 */
export const RUNNER_CMD = ["/bin/sh", "-c", `jit="$${JIT_CONFIG_ENV}"; unset ${JIT_CONFIG_ENV}; exec /home/runner/run.sh --jitconfig "$jit"`];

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
export async function preflight(d: JobDeps, c: JobConfig): Promise<CheckResult> {
  const problems: string[] = [];
  if (runnerExpired(c.runnerDeadline, new Date(d.now()))) problems.push(`runner version is past GitHub's deadline (${c.runnerDeadline}): update the image`);
  const base = d.images.ready("base");
  if (!base) problems.push("the base image isn't pulled and verified yet");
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
  try { mirrorProblems = await d.ensureMirrors(); } catch (e) { mirrorProblems = [`couldn't check them: ${printable(String((e as Error).message ?? e), 200)}`]; }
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
  if (!pf.ok) return { kind: "unhealthy", problems: pf.problems };

  let jit: JitResponse;
  try { jit = await d.broker.jit(slot); } catch (e) {
    const be = e instanceof BrokerError ? e : null;
    return { kind: "broker_error", error: printable(String((e as Error).message ?? e), 300), code: be ? be.code : null, status: be ? be.status : null };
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

  const id = `${slot}-${d.newId()}`;
  const name = `sdrr-job-${id}`;
  let scratch: string | null = null;
  let gone = false;
  d.registry.containers.add(name); // registered BEFORE docker run: a half-started run is still removed

  const body = async (): Promise<JobOutcome> => {
    scratch = makeScratch(d.scratch.root, id, RUNNER, d.scratch);
    d.registry.scratch.add(scratch);
    const args = jobContainerArgs({
      name, runtime: c.runtime, image, scratchRoot: d.scratch.root,
      memory: c.limits.memory, cpus: c.limits.cpus, pidsLimit: c.limits.pids, dnsIp: c.dnsIp,
      passEnv: [JIT_CONFIG_ENV], registryEnv: d.jobEnv(), cmd: RUNNER_CMD,
    });
    const problems = containerArgsProblems(args, { scratchRoot: d.scratch.root, dnsIp: c.dnsIp });
    if (problems.length) return { kind: "refused", problems: problems.map((p) => `container args: ${p}`) };
    // The value travels only in the docker CLI's environment (B1).
    await d.docker.run(args, { [JIT_CONFIG_ENV]: jit.encoded_jit_config });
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
    let exit: number | "timeout";
    try { exit = await d.docker.wait(name, c.jobMaxMs); } finally { clearInterval(diskTimer); clearInterval(rulesTimer); }
    if (exit === "timeout") d.log(`slot ${slot}: ${jit.runner_name} hit the ${Math.round(c.jobMaxMs / 3_600_000)} h limit`);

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
