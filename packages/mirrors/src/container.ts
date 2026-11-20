/**
 * The `docker run` arguments for a mirror container (rule C7: mirrors are
 * hardened like jobs). The agent (M4) runs these against the rack's own Docker
 * Engine on bridge sdrr-svc. Every mirror gets:
 *   - its image by pinned digest only (refused otherwise: catalog.runnable);
 *   - the rack's sandbox runtime (gVisor or a micro-VM): plain runc is refused;
 *   - its non-root user, a read-only root filesystem, all capabilities dropped,
 *     no-new-privileges, pid/memory/cpu limits;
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

/** The sandbox runtimes the rack may use (docs/SANDBOX.md). Never "runc". */
export const SANDBOX_RUNTIMES = ["runsc", "runsc-tuned", "kata-qemu", "kata-clh", "kata-fc"] as const;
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
    "--restart", "unless-stopped",
    "--read-only",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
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
    "--log-opt", "max-size=10m", "--log-opt", "max-file=2",
  ];
  for (const [k, v] of Object.entries(m.sysctls)) args.push("--sysctl", `${k}=${v}`);
  for (const [k, v] of Object.entries(m.env)) args.push("-e", `${k}=${v}`);
  // Repository without its tag (a registry host may carry a port, so only a
  // colon after the last slash is a tag), then the pinned digest.
  args.push(`${m.image.ref.replace(/:[^/]*$/, "")}@${m.image.digest}`);
  args.push(...commandFor(m));
  return args;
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
