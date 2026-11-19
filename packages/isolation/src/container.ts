/**
 * The hardened job container (docs/SANDBOX.md "Each job's container").
 *
 * jobContainerArgs builds the `docker run` arguments for one job (or one
 * self-test); containerArgsProblems checks ANY argument list against the
 * same rules. The agent runs the checker on what it is about to execute, so
 * a code change that drops a flag (or adds a dangerous one) fails closed
 * instead of starting a weaker sandbox. Ported from bench/lib/core.ts
 * dockerRunArgs (reviewed there), with the rack's names.
 *
 * Per job:
 *   - a rack runtime (gVisor or a micro-VM), never runc;
 *   - its own network on sdrr0, the rack DNS cache as its only resolver,
 *     hostname sdrr-job (never the host's name);
 *   - read-only root, all capabilities dropped, no-new-privileges, default
 *     seccomp/AppArmor, private IPC and cgroup namespaces;
 *   - non-root (uid 61001 for the runner: never a possible host account);
 *   - pids/memory/cpu limits, swap off (memory-swap = memory);
 *   - writable paths ONLY from this job's fresh scratch directory on the
 *     SSD (never tmpfs, never a host path); an optional read-only probe dir
 *     for the self-test;
 *   - no docker socket, no devices, no added capabilities, no host
 *     namespaces, no published ports;
 *   - container logs off (--log-driver none): job output never lands in
 *     Docker's log files on the host (C8 spirit: no tokens on disk). The
 *     runner's own _diag logs are copied out and redacted by the agent.
 */

import { posix } from "node:path";
import { NETWORK, RUNNER_USER } from "@sdrr/shared";
import { DOCKER_RUNTIME_NAME, assertRackRuntime, isRuncName, type RackRuntime } from "./runtime.ts";

/** Every rack container is named with this prefix; the agent removes only these. */
export const JOB_CONTAINER_PREFIX = "sdrr-job-";
/** Inside the runner image (ghcr.io/actions/actions-runner). */
export const RUNNER_HOME = "/home/runner";
/** Where the self-test probe is mounted read-only. */
export const PROBE_MOUNT = "/sdrr-probe";

export interface JobContainerSpec {
  /** `sdrr-job-<slot>-<id>`: lowercase letters, digits and dashes. */
  name: string;
  runtime: RackRuntime;
  /** Must be pinned by digest: `repo@sha256:<64 hex>` (supply chain). */
  image: string;
  /** This job's scratch directory on the host (fresh, on the SSD). */
  scratch: string;
  /** Root of all scratch directories (/var/lib/sdrr/scratch); scratch must be inside it. */
  scratchRoot: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  /** The rack DNS cache address on sdrr-svc. */
  dnsIp: string;
  env?: Record<string, string>;
  cmd: string[];
  /** Read-only dir with the self-test probe (only for self-test containers). */
  probeDir?: string;
  user?: string;
}

/** The writable mounts: scratch subdirectory -> path in the container. */
export const SCRATCH_MOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["work", `${RUNNER_HOME}/_work`],
  ["diag", `${RUNNER_HOME}/_diag`],
  ["tmp", "/tmp"],
];

const NAME_RE = /^sdrr-job-[a-z0-9][a-z0-9-]{2,60}$/;
const DIGEST_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const MEM_RE = /^\d+(?:\.\d+)?[mg]$/;
const CPUS_RE = /^\d+(?:\.\d+)?$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

export class ContainerSpecError extends Error {}

/** `docker run` arguments (without the leading `docker`) for one job container. */
export function jobContainerArgs(s: JobContainerSpec): string[] {
  const runtime = assertRackRuntime(s.runtime);
  if (!NAME_RE.test(s.name)) throw new ContainerSpecError(`container name ${JSON.stringify(s.name)} must match ${NAME_RE}`);
  if (!DIGEST_IMAGE_RE.test(s.image)) throw new ContainerSpecError(`image ${JSON.stringify(s.image)} must be pinned by digest (repo@sha256:...)`);
  if (!isInside(s.scratch, s.scratchRoot)) throw new ContainerSpecError(`scratch ${s.scratch} must be inside ${s.scratchRoot}`);
  if (!MEM_RE.test(s.memory)) throw new ContainerSpecError(`bad memory limit ${s.memory}`);
  if (!CPUS_RE.test(s.cpus)) throw new ContainerSpecError(`bad cpu limit ${s.cpus}`);
  if (!Number.isInteger(s.pidsLimit) || s.pidsLimit < 64 || s.pidsLimit > 65536) throw new ContainerSpecError(`bad pids limit ${s.pidsLimit}`);
  const args = [
    "run", "-d", "--rm", "--name", s.name,
    "--runtime", DOCKER_RUNTIME_NAME[runtime],
    "--network", NETWORK.jobBridge, "--hostname", "sdrr-job",
    "--dns", s.dnsIp, "--dns-search", ".",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--ipc", "private", "--cgroupns", "private",
    "--pids-limit", String(s.pidsLimit), "--memory", s.memory, "--memory-swap", s.memory, "--cpus", s.cpus,
    "--user", s.user ?? RUNNER_USER,
    "--log-driver", "none",
  ];
  for (const [sub, dst] of SCRATCH_MOUNTS) args.push("-v", `${posix.join(s.scratch, sub)}:${dst}`);
  if (s.probeDir) args.push("-v", `${s.probeDir}:${PROBE_MOUNT}:ro`);
  // Tool caches and HOME live in the job's own scratch, never the image's read-only root.
  const env: Record<string, string> = {
    HOME: `${RUNNER_HOME}/_work/_home`,
    TMPDIR: "/tmp",
    RUNNER_TOOL_CACHE: `${RUNNER_HOME}/_work/_tool`,
    ...s.env,
  };
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(k)) throw new ContainerSpecError(`bad env name ${k}`);
    args.push("-e", `${k}=${v}`);
  }
  return [...args, s.image, ...s.cmd];
}

function isInside(path: string, root: string): boolean {
  const p = posix.normalize(path), r = posix.normalize(root).replace(/\/+$/, "");
  return posix.isAbsolute(p) && p.startsWith(`${r}/`) && !p.split("/").includes("..");
}

/**
 * Everything wrong with a `docker run` argument list for a rack job
 * ([] = it's a properly hardened job container). Checks presence of every
 * hardening flag with its exact value, and absence of every flag that
 * weakens the sandbox, in any spelling (`--x v`, `--x=v`).
 */
export function containerArgsProblems(args: readonly string[], opts: { scratchRoot: string; probeDir?: string }): string[] {
  const p: string[] = [];
  if (args[0] !== "run") return ["not a `docker run` argument list"];
  // Split into [flag, value] pairs up to the image (the first non-flag word).
  const flags: Array<[string, string | null]> = [];
  const BOOL = new Set(["-d", "--detach", "--rm", "--read-only", "--privileged", "--init", "-i", "-t", "--interactive", "--tty"]);
  let i = 1;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) break;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) { flags.push([a.slice(0, eq), a.slice(eq + 1)]); continue; }
    if (BOOL.has(a)) { flags.push([a, null]); continue; }
    flags.push([a, args[i + 1] ?? ""]);
    i++;
  }
  const values = (f: string[]) => flags.filter(([k]) => f.includes(k)).map(([, v]) => v ?? "");
  const has = (f: string) => flags.some(([k]) => k === f);
  const one = (f: string[], what: string, ok: (v: string) => boolean) => {
    const vs = values(f);
    if (vs.length !== 1) p.push(`${what}: expected exactly one ${f[0]}, got ${vs.length}`);
    else if (!ok(vs[0]!)) p.push(`${what}: bad value ${JSON.stringify(vs[0])}`);
  };

  // Required, with exact values.
  for (const f of ["--rm", "--read-only"]) if (!has(f)) p.push(`missing ${f}`);
  if (!has("-d") && !has("--detach")) p.push("missing -d");
  one(["--name"], "name", (v) => v.startsWith(JOB_CONTAINER_PREFIX));
  one(["--runtime"], "runtime", (v) => !isRuncName(v) && Object.values(DOCKER_RUNTIME_NAME).includes(v));
  one(["--network", "--net"], "network", (v) => v === NETWORK.jobBridge);
  one(["--hostname", "-h"], "hostname", (v) => v === "sdrr-job");
  one(["--cap-drop"], "cap-drop", (v) => v.toUpperCase() === "ALL");
  one(["--ipc"], "ipc", (v) => v === "private");
  one(["--cgroupns"], "cgroupns", (v) => v === "private");
  one(["--pids-limit"], "pids-limit", (v) => /^\d+$/.test(v) && Number(v) >= 64);
  one(["--memory", "-m"], "memory", (v) => MEM_RE.test(v));
  one(["--cpus"], "cpus", (v) => CPUS_RE.test(v));
  one(["--user", "-u"], "user", (v) => /^(\d+):(\d+)$/.test(v) && Number(v.split(":")[0]) > 60000 && Number(v.split(":")[1]) > 60000);
  one(["--log-driver"], "log-driver", (v) => v === "none");
  one(["--dns"], "dns", (v) => /^\d+\.\d+\.\d+\.\d+$/.test(v));
  const mem = values(["--memory", "-m"])[0];
  if (values(["--memory-swap"])[0] !== mem) p.push("memory-swap must equal memory (no swap)");
  const so = values(["--security-opt"]);
  if (!so.includes("no-new-privileges") && !so.includes("no-new-privileges:true")) p.push("missing --security-opt no-new-privileges");

  // Forbidden.
  if (has("--privileged")) p.push("--privileged is forbidden");
  for (const f of ["--cap-add", "--device", "--device-cgroup-rule", "--tmpfs", "--mount", "--volumes-from", "-p", "--publish", "-P", "--publish-all", "--add-host", "--link", "--gpus", "--sysctl", "--group-add", "--userns", "--uts", "--pid"]) {
    if (has(f)) p.push(`${f} is forbidden`);
  }
  for (const v of so) {
    if (/unconfined/.test(v) || /^(seccomp|apparmor|systempaths|label)[=:]/.test(v) && !/^no-new-privileges/.test(v)) p.push(`--security-opt ${v} is forbidden`);
  }
  for (const v of values(["--network", "--net"])) if (/^(host|container:|none$)/.test(v)) p.push(`--network ${v} is forbidden`);
  for (const v of values(["--ipc", "--cgroupns"])) if (/^(host|container:)/.test(v)) p.push(`namespace sharing ${v} is forbidden`);

  // Mounts: only this job's scratch subdirs (rw) and the probe (ro).
  for (const v of values(["-v", "--volume"])) {
    const [src = "", dst = "", mode = ""] = v.split(":");
    if (/docker\.sock/.test(v)) { p.push(`mount ${v}: the docker socket is forbidden`); continue; }
    if (opts.probeDir && src === opts.probeDir && dst === PROBE_MOUNT) {
      if (mode !== "ro") p.push(`mount ${v}: the probe must be read-only`);
      continue;
    }
    if (!isInside(src, opts.scratchRoot)) p.push(`mount ${v}: source must be inside ${opts.scratchRoot}`);
    if (!SCRATCH_MOUNTS.some(([sub, d]) => d === dst && src.endsWith(`/${sub}`))) p.push(`mount ${v}: not one of the scratch mounts`);
    if (mode && mode !== "rw") p.push(`mount ${v}: unexpected mode ${mode}`);
  }
  if (i >= args.length) p.push("no image");
  else if (!DIGEST_IMAGE_RE.test(args[i]!)) p.push(`image ${args[i]} is not pinned by digest`);
  return p;
}
