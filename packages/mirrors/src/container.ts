/**
 * The `docker run` arguments for a mirror container (rule C7: mirrors are
 * hardened like jobs). The agent (M4) runs these against the rack's own Docker
 * Engine on bridge sdrr-svc. Every mirror gets:
 *   - its image by pinned digest only (refused otherwise: catalog.runnable);
 *   - the rack's sandbox runtime (gVisor or a micro-VM): plain runc is refused;
 *   - its non-root user, a read-only root filesystem, all capabilities dropped,
 *     no-new-privileges, private IPC and cgroup namespaces, pid/memory/cpu
 *     limits, container logs off (--log-driver none, C8);
 *   - no restart policy (--restart no): Docker never starts it at boot, only
 *     the agent does, after a preflight verified the rules (issue #40 S5);
 *   - an allowlist check of the finished args (mirrorArgsProblems) before
 *     every start: anything else is refused (fail closed);
 *   - exactly two writable places: its named data volume and a small /tmp;
 *   - its generated config mounted read-only;
 *   - the rack's pinned public resolvers (NETWORK.upstreamResolvers) as its
 *     only resolvers (--dns). Without them Docker's embedded resolver forwards
 *     to the HOST's resolvers, usually the LAN router, a LAN device in every
 *     mirror's lookups. Not the rack DNS cache: the isolation rules drop all
 *     mirror <-> mirror traffic at layer 2 and 3 (NETWORK-ISOLATION), and the
 *     rules allow mirrors DNS to exactly these resolvers. Plain DNS to them
 *     crosses the home router, but every mirror upstream is HTTPS with
 *     certificate checks, so a forged answer can only make a fetch fail, and
 *     a private answer is dropped by the blocked ranges. The DNS cache itself
 *     gets none: it forwards to the same IPs over TLS and resolves nothing
 *     else;
 *   - a fixed address on sdrr-svc, and no published ports (jobs reach it over
 *     the bridge; nothing on the LAN or the host can).
 */

import { NETWORK } from "@sdrr/shared";
import { runnable, type MirrorSpec } from "./catalog.ts";
import { ipToInt } from "./network.ts";

/**
 * The Docker runtime names the rack engine registers (docs/SANDBOX.md;
 * DOCKER_RUNTIME_NAME in @sdrr/isolation, which a mirrors test ties this to).
 * Never "runc". `runsc-tuned` and `kata-fc` are bench-only names (issue #40
 * S5): the rack engine never registers them, so they aren't listed.
 */
export const SANDBOX_RUNTIMES = ["runsc", "kata-qemu", "kata-clh"] as const;
export type SandboxRuntime = (typeof SANDBOX_RUNTIMES)[number];

export interface MirrorRunOptions {
  runtime: string;
  /** Host path of the generated config file (root-owned, read-only). */
  configHostPath: string;
  /** Override enabled state (e.g. the cache mirror's flag). */
  enabled?: boolean;
  /** CPU limit, e.g. "1". */
  cpus?: string;
  /**
   * The resolvers every mirror but the DNS cache uses: must be exactly the
   * rack's pinned public resolvers (the isolation rules allow mirror DNS to
   * those only). Anything else is refused (fail closed).
   */
  resolvers: readonly string[];
}

export function containerName(m: MirrorSpec): string {
  return `sdrr-mirror-${m.name}`;
}

export function volumeName(m: MirrorSpec): string {
  return `sdrr-mirror-${m.name}-data`;
}

function assertRuntime(rt: string): asserts rt is SandboxRuntime {
  if (!(SANDBOX_RUNTIMES as readonly string[]).includes(rt)) {
    throw new Error(`runtime ${JSON.stringify(rt)} is not a rack sandbox runtime (${SANDBOX_RUNTIMES.join(", ")}); plain runc is never allowed (C7, SANDBOX.md)`);
  }
}

const SAFE_PATH = /^\/[A-Za-z0-9._\/-]+$/;

/** The DNS cache's OOM score adjustment (issue #25): job containers keep the default 0. */
export const DNS_OOM_SCORE_ADJ = -500;

export function mirrorRunArgs(m: MirrorSpec, o: MirrorRunOptions): string[] {
  runnable(m, o.enabled ?? m.enabledByDefault);
  assertRuntime(o.runtime);
  if (!SAFE_PATH.test(o.configHostPath) || o.configHostPath.includes("..")) {
    throw new Error(`config path must be an absolute plain path: ${o.configHostPath}`);
  }
  if (!/^\d+:\d+$/.test(m.user) || m.user.startsWith("0:") || m.user.endsWith(":0")) {
    throw new Error(`mirror ${m.name} must run as a numeric non-root uid:gid, got ${m.user}`);
  }
  // Required and checked: a missing or odd value must not fall back to Docker's
  // default (the host's resolvers). Fail closed.
  if (m.name !== "dns") {
    const want = [...NETWORK.upstreamResolvers];
    const got = Array.isArray(o.resolvers) ? [...o.resolvers] : [];
    if (got.length !== want.length || got.some((r, i) => r !== want[i] || (() => { try { ipToInt(r); return false; } catch { return true; } })())) {
      throw new Error(`mirror ${m.name} needs resolvers = ${JSON.stringify(want)} (the rack's pinned resolvers), got ${JSON.stringify(o.resolvers)}`);
    }
  }
  const args = [
    "run", "-d",
    "--name", containerName(m),
    "--runtime", o.runtime,
    "--network", NETWORK.serviceBridge,
    "--ip", m.ip,
    "--hostname", containerName(m),
    ...(m.name === "dns" ? [] : o.resolvers.flatMap((r) => ["--dns", r])),
    // Never restarted by Docker (issue #40 S5): with a restart policy the
    // engine starts mirrors at boot, before the agent's first preflight has
    // loaded and verified the isolation rules (C4, C6). The agent's ensure(),
    // which every preflight runs AFTER the rules and the engine check out,
    // (re)starts any mirror that isn't running on its current spec, the DNS
    // cache first among them (CACHING "DNS cache").
    "--restart", "no",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    // Private IPC and cgroup namespaces, as for jobs (C7).
    "--ipc", "private", "--cgroupns", "private",
    "--user", m.user,
    "--pids-limit", "256",
    "--memory", m.memory, "--memory-swap", m.memory,
    // The DNS cache is the only resolver jobs may use (rule 4): under host
    // memory pressure the kernel should pick a job first (as the agent and
    // the rack engine, -500). 🔶 that gVisor's sandbox processes inherit it.
    ...(m.name === "dns" ? ["--oom-score-adj", String(DNS_OOM_SCORE_ADJ)] : []),
    "--cpus", o.cpus ?? "1",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m",
    "--mount", `type=volume,src=${volumeName(m)},dst=${m.dataPath}`,
    "--mount", `type=bind,src=${o.configHostPath},dst=${m.configPath},readonly`,
    // No container logs on the host (C8: a mirror never stores or logs a
    // token; the request lines it would print could carry one).
    "--log-driver", "none",
  ];
  for (const [k, v] of Object.entries(m.sysctls)) args.push("--sysctl", `${k}=${v}`);
  for (const [k, v] of Object.entries(m.env)) args.push("-e", `${k}=${v}`);
  args.push(mirrorImage(m));
  args.push(...commandFor(m));
  // Fail closed (issue #40 S5): every start path (ensure, the quota
  // watchdog's restart, cache purge) builds its args here, so the allowlist
  // runs before every mirror start.
  const problems = mirrorArgsProblems(args, m, o);
  if (problems.length) throw new Error(`mirror ${m.name}: refusing weaker container args: ${problems.join("; ")}`);
  return args;
}

/** Repository without its tag (a registry host may carry a port, so only a colon after the last slash is a tag), then the pinned digest. */
function mirrorImage(m: MirrorSpec): string {
  return `${m.image.ref.replace(/:[^/]*$/, "")}@${m.image.digest}`;
}

/** Sysctls a mirror may set: namespaced, and only the one the DNS cache needs (bind :53 as non-root). */
export const MIRROR_SYSCTLS: Readonly<Record<string, string>> = { "net.ipv4.ip_unprivileged_port_start": "53" };

/** Env names a mirror may get: Verdaccio's port, proxpi's settings, and HOME=/tmp (gunicorn's temp files). */
const MIRROR_ENV_KEY = /^(VERDACCIO_PORT|PROXPI_[A-Z_]+|HOME)$/;

/** Every flag mirrorRunArgs emits, plus the agent's spec label; `true` = takes one value (the next argument). */
const MIRROR_FLAGS: ReadonlyMap<string, boolean> = new Map([
  ["-d", false], ["--read-only", false],
  ["--name", true], ["--runtime", true], ["--network", true], ["--ip", true], ["--hostname", true], ["--dns", true], ["--restart", true],
  ["--cap-drop", true], ["--security-opt", true], ["--ipc", true], ["--cgroupns", true], ["--user", true], ["--pids-limit", true],
  ["--memory", true], ["--memory-swap", true], ["--oom-score-adj", true], ["--cpus", true], ["--tmpfs", true], ["--mount", true],
  ["--log-driver", true], ["--sysctl", true], ["-e", true], ["--label", true],
]);
const MIRROR_REPEATABLE = new Set(["--dns", "--mount", "--sysctl", "-e"]);
/** Flags that may be absent (everything else must appear exactly once, or as listed for the repeatable ones). */
const MIRROR_OPTIONAL = new Set(["--dns", "--oom-score-adj", "--sysctl", "-e", "--label"]);

/**
 * Everything wrong with a mirror's `docker run` argument list ([] = it is
 * hardened as C7 says). An ALLOWLIST, like containerArgsProblems for jobs:
 * exactly the flags above, each single-value flag exactly once with its
 * exact value, the two mounts exactly this mirror's volume and read-only
 * config, its pinned image, its own command. `--label sdrr.spec=<hash>`
 * (the agent's spec label, packages/agent/src/mirrors.ts) is the one
 * optional extra, so the check also fits the args the agent finally runs
 * (`run -d --label ... ...args.slice(2)`): mirrorRunArgs checks its own
 * output, and the agent's startMirror checks that final list again before
 * it runs it.
 */
export function mirrorArgsProblems(args: readonly string[], m: MirrorSpec, o: MirrorRunOptions): string[] {
  const p: string[] = [];
  if (args[0] !== "run") return ["not a `docker run` argument list"];
  const seen = new Map<string, string[]>();
  let i = 1;
  for (; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-")) break; // the image
    const takesValue = MIRROR_FLAGS.get(a);
    if (takesValue === undefined) { p.push(`flag ${a} is not allowed for a mirror (unknown flags are refused)`); continue; }
    if (!takesValue) { seen.set(a, [...(seen.get(a) ?? []), ""]); continue; }
    const v = args[i + 1];
    if (v === undefined || v.startsWith("-") && a !== "--oom-score-adj") { p.push(`${a} needs a value, got ${v === undefined ? "nothing" : JSON.stringify(v)}`); continue; }
    seen.set(a, [...(seen.get(a) ?? []), v]);
    i++;
  }
  for (const [f] of MIRROR_FLAGS) {
    const n = seen.get(f)?.length ?? 0;
    if (MIRROR_REPEATABLE.has(f)) continue;
    if (n > 1) p.push(`${f} given ${n} times (at most once)`);
    else if (n === 0 && !MIRROR_OPTIONAL.has(f)) p.push(`missing ${f}`);
  }
  const one = (f: string, ok: (v: string) => boolean, what = f) => {
    const vs = seen.get(f) ?? [];
    if (vs.length === 1 && !ok(vs[0]!)) p.push(`${what}: bad value ${JSON.stringify(vs[0])}`);
  };
  one("--name", (v) => v === containerName(m));
  one("--runtime", (v) => (SANDBOX_RUNTIMES as readonly string[]).includes(v), "--runtime (a rack sandbox runtime, never runc)");
  one("--network", (v) => v === NETWORK.serviceBridge);
  one("--ip", (v) => v === m.ip);
  one("--hostname", (v) => v === containerName(m));
  one("--restart", (v) => v === "no", "--restart (Docker must never start a mirror before the agent's preflight)");
  one("--cap-drop", (v) => v === "ALL");
  one("--security-opt", (v) => v === "no-new-privileges");
  one("--ipc", (v) => v === "private");
  one("--cgroupns", (v) => v === "private");
  // Never a possible host account: uid and gid above Ubuntu's UID_MAX (60000), as for jobs.
  one("--user", (v) => /^(\d+):(\d+)$/.test(v) && v === m.user && v.split(":").every((x) => Number(x) > 60000));
  one("--pids-limit", (v) => v === "256");
  one("--memory", (v) => v === m.memory && /^\d+[mg]$/.test(v));
  one("--memory-swap", (v) => v === seen.get("--memory")?.[0], "--memory-swap (must equal --memory: no swap)");
  one("--cpus", (v) => /^\d+(\.\d+)?$/.test(v));
  one("--tmpfs", (v) => v === "/tmp:rw,noexec,nosuid,nodev,size=64m");
  one("--log-driver", (v) => v === "none");
  one("--label", (v) => /^sdrr\.spec=[0-9a-f]{64}$/.test(v), "--label (only the agent's sdrr.spec label)");
  // Only the DNS cache gets an OOM score, and exactly DNS_OOM_SCORE_ADJ (a mirror must never outrank the agent).
  const oom = seen.get("--oom-score-adj") ?? [];
  if (m.name === "dns" ? oom.length !== 1 || oom[0] !== String(DNS_OOM_SCORE_ADJ) : oom.length) p.push(`--oom-score-adj: only the DNS cache, exactly ${DNS_OOM_SCORE_ADJ}; got ${JSON.stringify(oom)}`);
  // Resolvers: none for the DNS cache, exactly the pinned ones in order for the rest.
  const dns = seen.get("--dns") ?? [];
  const wantDns = m.name === "dns" ? [] : [...NETWORK.upstreamResolvers];
  if (dns.join(",") !== wantDns.join(",")) p.push(`--dns must be ${JSON.stringify(wantDns)}, got ${JSON.stringify(dns)}`);
  // Mounts: exactly its own data volume and its read-only config. Nothing else (no host path, no socket).
  const mounts = [...(seen.get("--mount") ?? [])].sort();
  const wantMounts = [`type=volume,src=${volumeName(m)},dst=${m.dataPath}`, `type=bind,src=${o.configHostPath},dst=${m.configPath},readonly`].sort();
  if (mounts.join("\n") !== wantMounts.join("\n")) p.push(`mounts must be exactly ${JSON.stringify(wantMounts)}, got ${JSON.stringify(mounts)}`);
  // Sysctls: exactly the catalog's, each one in MIRROR_SYSCTLS.
  const sysctls = seen.get("--sysctl") ?? [];
  for (const s of sysctls) {
    const eq = s.indexOf("=");
    const k = eq < 0 ? s : s.slice(0, eq), v = eq < 0 ? undefined : s.slice(eq + 1);
    if (MIRROR_SYSCTLS[k] === undefined || MIRROR_SYSCTLS[k] !== v || m.sysctls[k] !== v) p.push(`--sysctl ${s} is not allowed`);
  }
  if (sysctls.length !== Object.keys(m.sysctls).length) p.push(`--sysctl: expected exactly ${JSON.stringify(m.sysctls)}`);
  // Env: only the mirror software's own settings (never LD_PRELOAD,
  // NODE_OPTIONS, a proxy, a secret), and exactly the catalog's (never by name only).
  for (const e of seen.get("-e") ?? []) {
    const k = e.includes("=") ? e.slice(0, e.indexOf("=")) : e;
    if (!MIRROR_ENV_KEY.test(k) || (k === "HOME" && e !== "HOME=/tmp") || /[\r\n\0]/.test(e)) p.push(`env ${k} is not a mirror setting`);
  }
  const env = [...(seen.get("-e") ?? [])].sort();
  const wantEnv = Object.entries(m.env).map(([k, v]) => `${k}=${v}`).sort();
  if (env.join("\n") !== wantEnv.join("\n")) p.push(`env must be exactly ${JSON.stringify(wantEnv)}, got ${JSON.stringify(env)}`);
  // The image by pinned digest, then exactly its own command.
  if (i >= args.length) return [...p, "no image"];
  if (!/@sha256:[0-9a-f]{64}$/.test(args[i]!) || args[i] !== mirrorImage(m)) p.push(`image ${args[i]} is not ${m.name}'s pinned image`);
  const cmd = args.slice(i + 1);
  if (cmd.join("\0") !== commandFor(m).join("\0")) p.push(`command ${JSON.stringify(cmd)} is not ${m.name}'s own`);
  return p;
}

/** Per-mirror command line (after the image). Keeps each process on its generated config. */
function commandFor(m: MirrorSpec): string[] {
  switch (m.name) {
    case "dns": return ["unbound", "-d", "-p", "-c", m.configPath];
    case "npm": return []; // image default (ours, from upstream's): verdaccio --config /verdaccio/conf/config.yaml
    case "pypi": return []; // image default: gunicorn proxpi, settings from the environment
    case "apt": return ["apt-cacher-ng", "-c", "/etc/apt-cacher-ng", "ForeGround=1"];
    case "cache": return [];
  }
}
