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
 *      flag before it starts), `run.sh --jitconfig`. The JIT config reaches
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
import { RUNNER_USER } from "@sdrr/shared";
import { checkEngine, ensureRules, runSelftest, type CheckResult, type SelftestDeps } from "./checks.ts";
import type { Docker } from "./docker.ts";
import { runnerExpired, type ImageManager } from "./images.ts";
import type { Registry } from "./registry.ts";
import { makeScratch, removeScratch, type ScratchDeps } from "./scratch.ts";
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
}

export type JobOutcome =
  | { kind: "paused" }
  | { kind: "unhealthy"; problems: string[] }
  | { kind: "broker_error"; error: string }
  | { kind: "refused"; problems: string[] }
  | { kind: "done"; runner: string; exit: number | "timeout"; disk: boolean; spooled: boolean };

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
 * docs/manual-checklist/m4.md).
 */
export const RUNNER_CMD = ["/bin/sh", "-c", 'jit="$SDRR_JIT_CONFIG"; unset SDRR_JIT_CONFIG; exec /home/runner/run.sh --jitconfig "$jit"'];

/**
 * The image for a JIT runner: the flavor its labels advertise. More than one
 * img-* label can't be satisfied by one container, so it's refused (the
 * broker should hand out one flavor per runner: see the M4 contract gaps).
 */
export function flavorFor(labels: string[]): Flavor | { error: string } {
  const imgs = labels.filter((l) => l.startsWith("img-")).map((l) => l.slice(4));
  if (imgs.length > 1) return { error: `runner labels advertise several image flavors (${imgs.join(", ")}); one container can't provide all` };
  return (imgs[0] ?? "base") as Flavor;
}

/** Everything that must hold before asking for a job. Fail closed on any problem. */
export async function preflight(d: JobDeps, c: JobConfig): Promise<CheckResult> {
  const problems: string[] = [];
  if (runnerExpired(c.runnerDeadline, new Date(d.now()))) problems.push(`runner version is past GitHub's deadline (${c.runnerDeadline}): update the image`);
  const base = d.images.ready("base");
  if (!base) problems.push("the base image isn't pulled and verified yet");
  let free = 0;
  try { free = d.freeBytes(d.scratch.root); } catch (e) { problems.push(`can't read free disk space: ${String((e as Error).message)}`); }
  if (free && free < c.diskFloorBytes * 2) problems.push(`free disk ${Math.floor(free / 2 ** 30)} GiB is below twice the ${Math.floor(c.diskFloorBytes / 2 ** 30)} GiB floor`);
  const rules = await ensureRules(d.exec, c.spec, d.paths.rulesFile);
  if (!rules.ok) problems.push(...rules.problems.map((p) => `rules: ${p}`));
  // The engine as configured and as running (S6): a default of runc, a lost
  // runtime or a changed network would weaken every job started next.
  const engine = await checkEngine(d.docker, d.paths.engineConfig, c.runtime, c.spec);
  if (!engine.ok) problems.push(...engine.problems.map((p) => `engine: ${p}`));
  if (problems.length || !base) return { ok: false, problems };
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
  try { jit = await d.broker.jit(slot); } catch (e) { return { kind: "broker_error", error: printable(String((e as Error).message ?? e), 300) }; }

  const flavor = flavorFor(jit.labels);
  if (typeof flavor !== "string") return { kind: "refused", problems: [flavor.error] };
  const image = d.images.ready(flavor);
  if (!image) return { kind: "refused", problems: [`runner labels ask for img-${flavor}, but that image isn't ready here`] };

  const id = `${slot}-${d.newId()}`;
  const name = `sdrr-job-${id}`;
  let scratch: string | null = null;
  d.registry.containers.add(name); // registered BEFORE docker run: a half-started run is still removed
  try {
    scratch = makeScratch(d.scratch.root, id, RUNNER, d.scratch);
    d.registry.scratch.add(scratch);
    const args = jobContainerArgs({
      name, runtime: c.runtime, image, scratchRoot: d.scratch.root,
      memory: c.limits.memory, cpus: c.limits.cpus, pidsLimit: c.limits.pids, dnsIp: c.dnsIp,
      passEnv: ["SDRR_JIT_CONFIG"], cmd: RUNNER_CMD,
    });
    const problems = containerArgsProblems(args, { scratchRoot: d.scratch.root, dnsIp: c.dnsIp });
    if (problems.length) return { kind: "refused", problems: problems.map((p) => `container args: ${p}`) };
    // The value travels only in the docker CLI's environment (B1).
    await d.docker.run(args, { SDRR_JIT_CONFIG: jit.encoded_jit_config });
    d.log(`slot ${slot}: warm runner ${jit.runner_name} (${flavor}) started`);

    // Wait for the one job, with the disk watchdog alongside.
    let disk = false;
    const timer = setInterval(() => {
      let free = Infinity;
      try { free = d.freeBytes(d.scratch.root); } catch { free = 0; } // can't read: treat as full (fail closed)
      if (free < c.diskFloorBytes && !disk) {
        disk = true;
        d.log(`slot ${slot}: free disk below the floor: stopping ${jit.runner_name}`);
        void d.docker.kill(name);
      }
    }, d.diskPollMs ?? 15_000);
    let exit: number | "timeout";
    try { exit = await d.docker.wait(name, c.jobMaxMs); } finally { clearInterval(timer); }
    if (exit === "timeout") d.log(`slot ${slot}: ${jit.runner_name} hit the ${Math.round(c.jobMaxMs / 3_600_000)} h limit`);

    let spooled = false;
    try { spooled = spoolDiag(scratch, d.paths.spoolDir, jit.runner_name, d.now(), d.log) !== null; } catch (e) { d.log(`slot ${slot}: couldn't spool logs: ${String((e as Error).message)}`); }
    return { kind: "done", runner: jit.runner_name, exit, disk, spooled };
  } finally {
    await d.docker.remove(name);
    d.registry.containers.delete(name);
    if (scratch) { removeScratch(scratch, d.log); d.registry.scratch.delete(scratch); }
  }
}
