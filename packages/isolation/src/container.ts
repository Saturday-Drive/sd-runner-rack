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
 *     SSD (never tmpfs, never a host path): _work, _diag, /tmp and _cfg,
 *     where the agent writes the runner's config files decoded from the JIT
 *     config before the container starts (writeRunnerConfig in the agent's
 *     scratch.ts); an optional read-only probe dir for the self-test;
 *   - no secret in argv or in the environment: the JIT config reaches the
 *     runner only as those files (no `-e NAME` pass-through at all);
 *   - the image's read-only tool cache (/opt/hostedtoolcache) as
 *     RUNNER_TOOL_CACHE, so setup-node finds the baked Node;
 *   - no docker socket, no devices, no added capabilities, no host
 *     namespaces, no published ports;
 *   - container logs off (--log-driver none): job output never lands in
 *     Docker's log files on the host (C8 spirit: no job output and no tokens in host log files). The
 *     runner's own _diag logs are copied out and redacted by the agent.
 */

import { posix } from "node:path";
import { JIT_CONFIG_ENV, NETWORK, RUNNER_USER } from "@sdrr/shared";
import { DOCKER_RUNTIME_NAME, assertRackRuntime, isRuncName, type RackRuntime } from "./runtime.ts";

/** Every rack container is named with this prefix; the agent removes only these. */
export const JOB_CONTAINER_PREFIX = "sdrr-job-";
/** Inside the runner image (ghcr.io/actions/actions-runner). */
export const RUNNER_HOME = "/home/runner";
/** Where the self-test probe is mounted read-only. */
export const PROBE_MOUNT = "/sdrr-probe";

export interface JobContainerSpec {
  /** `sdrr-job-<id>`: lowercase letters, digits and dashes. */
  name: string;
  runtime: RackRuntime;
  /** Must be pinned by digest: `repo@sha256:<64 hex>` (supply chain). */
  image: string;
  /**
   * Root of all scratch directories (/var/lib/sdrr/scratch). This job's
   * scratch is ALWAYS `<scratchRoot>/<id>` (see scratchFor), so the checker
   * can require the exact mount sources from the container name alone.
   */
  scratchRoot: string;
  memory: string;
  cpus: string;
  pidsLimit: number;
  /** The rack DNS cache address on sdrr-svc. */
  dnsIp: string;
  /**
   * Package-manager registry overrides for mirrors that aren't running
   * (jobEnvOverrides in @sdrr/mirrors): only REGISTRY_ENV_KEYS, only public
   * https URLs (registryEnvProblem). Not secrets, so they're plain KEY=value.
   */
  registryEnv?: Readonly<Record<string, string>>;
  cmd: string[];
  /** Read-only dir with the self-test probe (only for self-test containers). */
  probeDir?: string;
  user?: string;
}

/**
 * Where the runner's config files live in the container: the image links
 * /home/runner/.runner, .credentials and .credentials_rsaparams here
 * (images/flavors.Dockerfile base stage, images/flavors.json `configDir`).
 */
export const RUNNER_CONFIG_DIR = `${RUNNER_HOME}/_cfg`;

/**
 * The writable mounts: scratch subdirectory -> path in the container. Every
 * job and self-test container gets all four (a self-test's `cfg` stays
 * empty), each exactly once, read-write, from its own scratch.
 */
export const SCRATCH_MOUNTS: ReadonlyArray<readonly [string, string]> = [
  ["work", `${RUNNER_HOME}/_work`],
  ["diag", `${RUNNER_HOME}/_diag`],
  ["tmp", "/tmp"],
  ["cfg", RUNNER_CONFIG_DIR],
];

/**
 * The image's read-only tool cache (images/flavors.Dockerfile, images/toolcache.sh).
 * The runner hands RUNNER_TOOL_CACHE to every step (actions/runner v2.338.2
 * src/Runner.Common/HostContext.cs 409-418, src/Runner.Worker/JobRunner.cs
 * 174-176), and setup-node looks there first. Root-owned: a job can't add or
 * change a version, and a version that isn't baked fails setup-node instead
 * of being downloaded into it.
 */
export const RUNNER_TOOL_CACHE = "/opt/hostedtoolcache";

const NAME_RE = /^sdrr-job-[a-z0-9][a-z0-9-]{2,60}$/;
const DIGEST_IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const MEM_RE = /^\d+(?:\.\d+)?[mg]$/;
const CPUS_RE = /^\d+(?:\.\d+)?$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export class ContainerSpecError extends Error {}

/**
 * The fixed, non-secret environment of every job container: HOME in scratch,
 * TMPDIR on the scratch /tmp, and the image's read-only tool cache (#40: it
 * was _work/_tool, an empty scratch dir that hid the baked Node from
 * setup-node in every real job).
 */
export const FIXED_ENV: Readonly<Record<string, string>> = {
  HOME: `${RUNNER_HOME}/_work/_home`,
  TMPDIR: "/tmp",
  RUNNER_TOOL_CACHE,
};

/**
 * The only variables a job may get besides FIXED_ENV: the registry URLs the
 * image flavors bake in (pointing at the rack mirrors), overridden to the
 * public registries when a mirror is off (@sdrr/mirrors jobEnvOverrides).
 */
export const REGISTRY_ENV_KEYS: readonly string[] = [
  "NPM_CONFIG_REGISTRY", "YARN_REGISTRY", "YARN_NPM_REGISTRY_SERVER", "COREPACK_NPM_REGISTRY", "PIP_INDEX_URL", "PIP_TRUSTED_HOST",
];

/** A public https URL: a DNS name (no IP literal, no port, no user:password@), a plain path, no query. */
const PUBLIC_HTTPS_URL = /^https:\/\/(?=[^/]*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)+(\/[A-Za-z0-9._~/-]*)?$/;

/**
 * Why `k=v` can't be a registry override, or null if it can. Fail closed:
 * any other key (LD_PRELOAD, NODE_OPTIONS ...) is refused; URLs must be
 * public https names (an IP literal could be a LAN address, and lan-deny
 * would drop it anyway); PIP_TRUSTED_HOST may only be cleared ("": every
 * host verified by TLS again).
 */
export function registryEnvProblem(k: string, v: string): string | null {
  if (!REGISTRY_ENV_KEYS.includes(k)) return `env ${k} isn't one of the job's fixed or registry variables`;
  if (k === "PIP_TRUSTED_HOST") return v === "" ? null : "env PIP_TRUSTED_HOST may only be cleared (\"\"): no host is exempt from TLS checks";
  if (!PUBLIC_HTTPS_URL.test(v)) return `env ${k} must be a public https URL (no IP, port or credentials), got ${JSON.stringify(v.slice(0, 100))}`;
  return null;
}

/** This container's scratch directory: `<scratchRoot>/<id>` for `sdrr-job-<id>`. */
export function scratchFor(name: string, scratchRoot: string): string {
  return posix.join(posix.normalize(scratchRoot).replace(/\/+$/, ""), name.slice(JOB_CONTAINER_PREFIX.length));
}

/** `docker run` arguments (without the leading `docker`) for one job container. */
export function jobContainerArgs(s: JobContainerSpec): string[] {
  const runtime = assertRackRuntime(s.runtime);
  if (!NAME_RE.test(s.name)) throw new ContainerSpecError(`container name ${JSON.stringify(s.name)} must match ${NAME_RE}`);
  if (!DIGEST_IMAGE_RE.test(s.image)) throw new ContainerSpecError(`image ${JSON.stringify(s.image)} must be pinned by digest (repo@sha256:...)`);
  if (!posix.isAbsolute(s.scratchRoot)) throw new ContainerSpecError(`scratch root ${s.scratchRoot} must be absolute`);
  if (!MEM_RE.test(s.memory)) throw new ContainerSpecError(`bad memory limit ${s.memory}`);
  if (!CPUS_RE.test(s.cpus)) throw new ContainerSpecError(`bad cpu limit ${s.cpus}`);
  if (!Number.isInteger(s.pidsLimit) || s.pidsLimit < 64 || s.pidsLimit > 65536) throw new ContainerSpecError(`bad pids limit ${s.pidsLimit}`);
  if (!IPV4_RE.test(s.dnsIp)) throw new ContainerSpecError(`bad DNS address ${s.dnsIp}`);
  for (const [k, v] of Object.entries(s.registryEnv ?? {})) {
    const why = registryEnvProblem(k, v);
    if (why) throw new ContainerSpecError(why);
  }
  const scratch = scratchFor(s.name, s.scratchRoot);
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
    // No core dumps: a crashing job process (a browser renderer, say) would
    // otherwise write hundreds of MB into scratch, and under plain runc a host
    // core_pattern pipe handler runs as host root on the crash. Rack runtimes
    // never use plain runc; this is defence in depth (#48 review).
    "--ulimit", "core=0",
  ];
  for (const [sub, dst] of SCRATCH_MOUNTS) args.push("-v", `${posix.join(scratch, sub)}:${dst}`);
  if (s.probeDir) args.push("-v", `${s.probeDir}:${PROBE_MOUNT}:ro`);
  for (const [k, v] of Object.entries(FIXED_ENV)) args.push("-e", `${k}=${v}`);
  for (const [k, v] of Object.entries(s.registryEnv ?? {})) args.push("-e", `${k}=${v}`);
  return [...args, s.image, ...s.cmd];
}

/**
 * Every flag jobContainerArgs emits, and NOTHING else. `true` = takes one
 * value (always the next argument, never `--flag=value`); `false` = boolean
 * (never with `=value`). Any other argument starting with `-` before the
 * image is refused, so an unknown flag can never swallow the one after it.
 */
const ALLOWED_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ["-d", false], ["--rm", false], ["--read-only", false],
  ["--name", true], ["--runtime", true], ["--network", true], ["--hostname", true], ["--dns", true], ["--dns-search", true],
  ["--cap-drop", true], ["--security-opt", true], ["--ipc", true], ["--cgroupns", true], ["--pids-limit", true],
  ["--memory", true], ["--memory-swap", true], ["--cpus", true], ["--user", true], ["--log-driver", true], ["--ulimit", true],
  ["-v", true], ["-e", true],
]);
/** Flags that may appear more than once. Every other allowed flag must appear EXACTLY once. */
const REPEATABLE = new Set(["-v", "-e"]);

/** Flags with a specific reason (all unknown flags are refused anyway; these get a clearer message). */
const FORBIDDEN_REASON: ReadonlyMap<string, string> = new Map([
  ["--privileged", "full host device and capability access"],
  ["--use-api-socket", "hands the job the Docker API socket"],
  ["--cgroup-parent", "moves the job out of the engine's cgroup limits"],
  ["--oom-kill-disable", "lets a job exhaust host memory"],
  ["--oom-score-adj", "would let a job outrank the agent and the DNS cache when the host runs out of memory"],
  ["--env-file", "env files could carry secrets or unchecked variables"],
  ["--volume", "mounts are checked only in the -v spelling jobContainerArgs uses"],
  ["--mount", "host mounts"], ["--tmpfs", "RAM-backed scratch (scratch must be on the SSD)"], ["--volumes-from", "another container's mounts"],
  ["--cap-add", "adds capabilities"], ["--device", "host devices"], ["--device-cgroup-rule", "host devices"], ["--gpus", "host devices"],
  ["-p", "published ports"], ["--publish", "published ports"], ["-P", "published ports"], ["--publish-all", "published ports"],
  ["--add-host", "custom host entries"], ["--link", "container links"], ["--sysctl", "kernel parameters"], ["--group-add", "extra groups"],
  ["--userns", "host user namespace"], ["--uts", "host UTS namespace"], ["--pid", "host PID namespace"], ["--net", "network alias spelling"],
  ["--env", "env is checked only in the -e spelling jobContainerArgs uses"],
]);

/**
 * Everything wrong with a `docker run` argument list for a rack job ([] =
 * it's a properly hardened job container). An ALLOWLIST: exactly the flags
 * jobContainerArgs emits, each with its exact value, each single-value flag
 * exactly once, the mounts exactly this job's own scratch subdirectories
 * (plus the read-only probe for a self-test), the DNS exactly the rack
 * cache, the env exactly FIXED_ENV plus checked registry overrides, no
 * `-e NAME` pass-through (it would copy the docker CLI's environment), and
 * never the JIT config in any form.
 */
export function containerArgsProblems(args: readonly string[], opts: { scratchRoot: string; dnsIp: string; probeDir?: string; cmd?: readonly string[] }): string[] {
  const p: string[] = [];
  if (args[0] !== "run") return ["not a `docker run` argument list"];
  const seen = new Map<string, string[]>();
  let i = 1;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) break; // the image
    const takesValue = ALLOWED_FLAGS.get(a);
    if (takesValue === undefined) {
      const base = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      const why = FORBIDDEN_REASON.get(base);
      if (why) p.push(`${base} is forbidden (${why})`);
      else if (ALLOWED_FLAGS.has(base)) p.push(`${a}: the --flag=value spelling is refused (use the exact form jobContainerArgs emits)`);
      else p.push(`flag ${a} is not allowed (unknown flags are refused)`);
      // Don't guess whether it takes a value: the next argument is parsed as
      // a flag of its own, so `--unknown --privileged` reports both.
      continue;
    }
    if (!takesValue) { seen.set(a, [...(seen.get(a) ?? []), ""]); continue; }
    const v = args[i + 1];
    if (v === undefined || v.startsWith("-")) { p.push(`${a} needs a value, got ${v === undefined ? "nothing" : JSON.stringify(v)}`); continue; }
    seen.set(a, [...(seen.get(a) ?? []), v]);
    i++;
  }
  for (const [f] of ALLOWED_FLAGS) {
    const n = seen.get(f)?.length ?? 0;
    if (!REPEATABLE.has(f) && n !== 1) p.push(n === 0 ? `missing ${f}` : `${f} given ${n} times (exactly once allowed)`);
  }
  const one = (f: string, what: string, ok: (v: string) => boolean) => {
    const vs = seen.get(f) ?? [];
    if (vs.length === 1 && !ok(vs[0]!)) p.push(`${what}: bad value ${JSON.stringify(vs[0])}`);
  };
  const name = seen.get("--name")?.[0] ?? "";
  one("--name", "name", (v) => NAME_RE.test(v));
  one("--runtime", "runtime", (v) => !isRuncName(v) && Object.values(DOCKER_RUNTIME_NAME).includes(v));
  one("--network", "network", (v) => v === NETWORK.jobBridge);
  one("--hostname", "hostname", (v) => v === "sdrr-job");
  one("--dns", "dns (must be the rack DNS cache)", (v) => v === opts.dnsIp);
  one("--dns-search", "dns-search", (v) => v === ".");
  one("--cap-drop", "cap-drop", (v) => v === "ALL");
  one("--security-opt", "security-opt (must be exactly no-new-privileges)", (v) => v === "no-new-privileges");
  one("--ipc", "ipc", (v) => v === "private");
  one("--cgroupns", "cgroupns", (v) => v === "private");
  one("--pids-limit", "pids-limit", (v) => /^\d+$/.test(v) && Number(v) >= 64 && Number(v) <= 65536);
  one("--memory", "memory", (v) => MEM_RE.test(v));
  one("--memory-swap", "memory-swap must equal memory (no swap)", (v) => v === seen.get("--memory")?.[0]);
  one("--cpus", "cpus", (v) => CPUS_RE.test(v));
  one("--user", "user", (v) => /^(\d+):(\d+)$/.test(v) && Number(v.split(":")[0]) > 60000 && Number(v.split(":")[1]) > 60000);
  one("--log-driver", "log-driver", (v) => v === "none");
  one("--ulimit", "ulimit (exactly core=0: no core dumps)", (v) => v === "core=0");

  // Mounts: EXACTLY this job's own scratch subdirectories (rw), plus the probe (ro) when expected.
  const want = new Set<string>();
  if (NAME_RE.test(name)) {
    const scratch = scratchFor(name, opts.scratchRoot);
    if (!posix.isAbsolute(scratch) || !scratch.startsWith(`${posix.normalize(opts.scratchRoot).replace(/\/+$/, "")}/`)) p.push(`scratch ${scratch} is outside ${opts.scratchRoot}`);
    for (const [sub, dst] of SCRATCH_MOUNTS) want.add(`${posix.join(scratch, sub)}:${dst}`);
  }
  if (opts.probeDir) want.add(`${opts.probeDir}:${PROBE_MOUNT}:ro`);
  const mounts = seen.get("-v") ?? [];
  for (const v of mounts) {
    if (/docker\.sock/.test(v)) p.push(`mount ${v}: the docker socket is forbidden`);
    else if (opts.probeDir && v === `${opts.probeDir}:${PROBE_MOUNT}`) p.push(`mount ${v}: the probe must be read-only`);
    else if (!want.has(v)) p.push(`mount ${v}: not one of this job's own scratch mounts`);
  }
  for (const w of want) {
    const n = mounts.filter((m) => m === w).length;
    if (n !== 1) p.push(`mount ${w}: expected exactly once, got ${n}`);
  }

  // Env: only the fixed values and checked registry overrides, inline. Nothing by name.
  const envSeen = new Set<string>();
  for (const e of seen.get("-e") ?? []) {
    const eq = e.indexOf("=");
    const k = eq < 0 ? e : e.slice(0, eq);
    if (envSeen.has(k)) p.push(`env ${k} given twice`);
    envSeen.add(k);
    if (k === JIT_CONFIG_ENV) {
      p.push(`env ${k}: the JIT config never goes into a job container's environment or argv (the agent writes it to ${RUNNER_CONFIG_DIR})`);
    } else if (eq < 0) {
      p.push(`env ${k} passed by name isn't allowed (it would copy the agent's own environment)`);
    } else if (FIXED_ENV[k] === undefined) {
      const why = registryEnvProblem(k, e.slice(eq + 1));
      if (why) p.push(why);
    } else if (e.slice(eq + 1) !== FIXED_ENV[k]) {
      p.push(`env ${k} must be ${FIXED_ENV[k]}`);
    }
  }
  for (const k of Object.keys(FIXED_ENV)) if (!envSeen.has(k)) p.push(`missing env ${k}`);

  if (i >= args.length) p.push("no image");
  else if (!DIGEST_IMAGE_RE.test(args[i]!)) p.push(`image ${args[i]} is not pinned by digest`);

  // The command after the image is on the docker CLI's host argv too
  // (/proc/<pid>/cmdline is world-readable): never a JIT config there (#40
  // review). With opts.cmd it must be exactly that command.
  const cmd = args.slice(i + 1);
  for (const a of cmd) {
    if (/jitconfig|SDRR_JIT_CONFIG/i.test(a)) p.push("command: a JIT config (or --jitconfig) never goes on a command line");
    else if (/[A-Za-z0-9+/_-]{200,}={0,2}/.test(a)) p.push("command: holds a long base64 run (a secret?) on the command line");
  }
  if (opts.cmd && JSON.stringify(cmd) !== JSON.stringify(opts.cmd)) p.push(`command must be exactly ${JSON.stringify(opts.cmd)}, got ${JSON.stringify(cmd.map((a) => a.slice(0, 60)))}`);
  return p;
}
