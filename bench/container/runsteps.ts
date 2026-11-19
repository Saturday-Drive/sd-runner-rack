/**
 * Run one benchmark job inside the sandbox and time every phase.
 *
 * Runs as the unprivileged job user inside the job container. Reads the job
 * description written by the host harness from /bench-job/job.json, then, in
 * the same order as a real workflow (checkout first, then the cache step):
 *
 *   1. checkout       - clone the pinned commit from the read-only local mirror
 *   2. cache_restore  - extract the seed archive into the container (C1/C2 only),
 *                       the way actions/cache would restore a cache
 *   3. each step      - run it with bash, timed, grouped into phases
 *
 * Results go to /work/out/phases.json (rewritten after every step, so a crash or
 * timeout still leaves partial timings) and the full log to /work/out/job.log.
 * Any JSON file a step writes into /work/out/metrics/ (for example fio output)
 * is picked up by the host harness.
 *
 * Structure: runJob() holds the step loop and takes the command runner and
 * clock as parameters, so tests drive it with a fake runner; main() wires the
 * real ones (bash, the monotonic clock, the real files).
 *
 * Run as: /opt/node22/bin/node /bench/runsteps.ts (Node 22.18+ strips the
 * types itself; no dependencies, so the same file runs under runc, gVisor and
 * Kata).
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const JOB_FILE = "/bench-job/job.json";
const OUT_DIR = "/work/out";
const PHASES_FILE = join(OUT_DIR, "phases.json");
const LOG_FILE = join(OUT_DIR, "job.log");

/** Exit code a runner returns when a command hit its timeout. */
export const TIMEOUT_CODE = 124;

const round3 = (x: number) => Math.round(x * 1000) / 1000;

/** Accumulates step timings and rewrites phases.json after each change. */
export class Recorder {
  steps: Record<string, number> = {};   // step name -> seconds
  phases: Record<string, number> = {};  // phase name -> summed seconds
  status = "running";
  failedStep: string | null = null;
  file: string;

  constructor(file = PHASES_FILE) {
    this.file = file;
  }

  add(step: string, phase: string, seconds: number): void {
    this.steps[step] = round3(seconds);
    this.phases[phase] = round3((this.phases[phase] ?? 0) + seconds);
    this.flush();
  }

  finish(status: string, failedStep: string | null = null): void {
    this.status = status;
    this.failedStep = failedStep;
    this.flush();
  }

  flush(): void {
    const data = { status: this.status, failed_step: this.failedStep, phases: this.phases, steps: this.steps };
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, this.file); // atomic: the host never reads half a file
  }
}

/** Runs one shell command; resolves to its exit code (TIMEOUT_CODE on timeout). */
export type Runner = (cmd: string, cwd: string, env: NodeJS.ProcessEnv, timeoutS: number) => Promise<number>;

/** The real runner: `bash -eo pipefail -c`, output appended to the log fd. */
export function bashRunner(logFd: number): Runner {
  return (cmd, cwd, env, timeoutS) => {
    writeSync(logFd, `\n===== $ ${cmd}  (cwd=${cwd})\n`);
    return new Promise((resolve) => {
      const p = spawn("bash", ["-eo", "pipefail", "-c", cmd], { cwd, env, stdio: ["ignore", logFd, logFd] });
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; p.kill("SIGKILL"); }, timeoutS * 1000);
      p.on("error", (e) => {
        clearTimeout(timer);
        writeSync(logFd, `\n===== could not start bash: ${e.message}\n`);
        resolve(127);
      });
      p.on("exit", (code) => {
        clearTimeout(timer);
        if (timedOut) {
          writeSync(logFd, `\n===== TIMEOUT after ${timeoutS}s\n`);
          resolve(TIMEOUT_CODE);
        } else resolve(code ?? 1);
      });
    });
  };
}

export type Step = { name: string; phase?: string; cmd: string; cwd?: string };
export type Job = {
  timeout_s?: number; env?: Record<string, string>; path_prepend?: string[];
  repo?: { mirror: string; dest: string; commit: string }; seed?: string; steps: Step[];
};

/** The job environment: the container's own env plus the workload's extras.
 *  path_prepend lets a workload choose Node 20 vs 22. */
export function jobEnv(job: Job, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...(job.env ?? {}) };
  if (job.path_prepend?.length) env.PATH = job.path_prepend.join(":") + ":" + (env.PATH ?? "");
  return env;
}

/**
 * The step loop. Records every phase into `rec`, stops at the first failure,
 * and finishes with status ok / failed / timeout and the failing step's name.
 * Returns the process exit code (0 ok, 1 otherwise).
 */
export async function runJob(job: Job, rec: Recorder, run: Runner, env: NodeJS.ProcessEnv,
  now: () => number = () => performance.now() / 1000): Promise<number> {
  const deadline = now() + (job.timeout_s ?? 3600);
  // Every command gets what's left of the job's whole budget (at least 1 s).
  const remaining = () => Math.max(1, Math.floor(deadline - now()));
  rec.flush();

  // 1. Checkout from the local bare mirror: no network, so this phase
  //    measures the sandbox's file-system speed, not the internet.
  const repo = job.repo;
  if (repo) {
    const t0 = now();
    const rc = await run(`git clone --quiet --no-hardlinks --no-checkout ${repo.mirror} ${repo.dest}` +
      ` && git -C ${repo.dest} checkout --quiet ${repo.commit}`, "/work", env, remaining());
    rec.add("checkout", "checkout", now() - t0);
    if (rc !== 0) { rec.finish(rc === TIMEOUT_CODE ? "timeout" : "failed", "checkout"); return 1; }
  }

  // 2. Cache restore (C1/C2): the seed archive is mounted read-only and
  //    holds absolute paths under /work and /tmp, like an actions/cache
  //    restore after checkout.
  if (job.seed) {
    const flag = job.seed.endsWith(".zst") ? "--zstd" : job.seed.endsWith(".gz") ? "-z" : "";
    const t0 = now();
    const rc = await run(`tar ${flag} -xf ${job.seed} -C /`, "/work", env, remaining());
    rec.add("cache_restore", "cache_restore", now() - t0);
    if (rc !== 0) { rec.finish(rc === TIMEOUT_CODE ? "timeout" : "failed", "cache_restore"); return 1; }
  }

  // 3. The workload's own steps, in order; stop at the first failure.
  for (const step of job.steps) {
    const t0 = now();
    const rc = await run(step.cmd, step.cwd ?? (repo ? repo.dest : "/work"), env, remaining());
    rec.add(step.name, step.phase ?? step.name, now() - t0);
    if (rc !== 0) { rec.finish(rc === TIMEOUT_CODE ? "timeout" : "failed", step.name); return 1; }
  }
  rec.finish("ok");
  return 0;
}

async function main(): Promise<number> {
  const job: Job = JSON.parse(readFileSync(JOB_FILE, "utf8"));
  mkdirSync(join(OUT_DIR, "metrics"), { recursive: true });
  mkdirSync(process.env.HOME ?? "/work/home", { recursive: true });
  const log = openSync(LOG_FILE, "w");
  try {
    return await runJob(job, new Recorder(), bashRunner(log), jobEnv(job, process.env));
  } finally {
    closeSync(log);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; });
}
