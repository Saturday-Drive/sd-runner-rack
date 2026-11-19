/**
 * Host side of the discovery self-test (docs/SANDBOX.md "The discovery
 * self-test"): the probe's input, and the gate that decides whether a
 * result clears the machine for jobs.
 *
 * The probe itself (probe/selftest.ts) runs inside a real job container. The
 * gate is stricter than "zero fails" (fail closed):
 *   - the output must be well-formed and contain EVERY check the mode
 *     requires for this input (a probe that crashed half-way, or skipped
 *     checks, proves nothing);
 *   - no check may be "fail";
 *   - the sandbox gateway and the host's own LAN IP must be a VERIFIED
 *     "pass": the host can always reach itself, so those always have a
 *     control, and "pass-unverified" there means the control didn't run.
 */

import type { Mirror } from "./ruleset.ts";
import { mirrorPorts } from "./ruleset.ts";

export type Outcome = "pass" | "pass-unverified" | "fail" | "info";
export interface Check { check: string; outcome: Outcome; detail: unknown }
export interface TcpTarget { name: string; ip: string; control_ports?: number[] }
export interface SelftestInput {
  mode: "quick" | "full";
  tcp_targets: TcpTarget[];
  sweep: string[];
  gateway_ip: string;
  host_macs: string[];
  host_ips: string[];
  host_kernel: string;
  lan_names: string[];
  blocked_resolvers: string[];
  mirrors_http: Array<{ name: string; ip: string; port: number }>;
}

export interface HostFacts {
  /** sdrr0's gateway on the host. */
  gatewayIp: string;
  /** The home router (default gateway), if any. */
  router: string | null;
  /** The host's own LAN address on its default route. */
  hostLanIp: string | null;
  /** LAN hosts recorded at enrollment (THREAT-MODEL: never auto-discovered). */
  lanHosts: string[];
  /** The host's LAN /24 (or smaller) for the full-mode ping sweep. */
  sweep: string[];
  hostMacs: string[];
  hostIps: string[];
  hostKernel: string;
  /** The host's name and the router's local name, recorded at enrollment. */
  lanNames: string[];
}

/** Ports on a mirror that a job must NOT reach (besides the listed ones): common admin/service ports. */
export const MIRROR_FORBIDDEN_PROBE_PORTS = [22, 80, 443, 8080, 9000, 9090] as const;

/**
 * The probe input. `controls(ip)` returns the ports the HOST itself reached
 * on that address just now (the control that turns a blocked probe into a
 * real "pass"); it's injected because it touches the network.
 */
export async function buildSelftestInput(
  mode: "quick" | "full", h: HostFacts, mirrors: Mirror[], resolvers: string[],
  controls: (ip: string, ports?: readonly number[]) => Promise<number[]>,
): Promise<SelftestInput> {
  const tcp: TcpTarget[] = [];
  const add = async (name: string, ip: string | null, ports?: readonly number[]) => {
    if (!ip || tcp.some((t) => t.ip === ip && t.name === name)) return;
    tcp.push({ name, ip, control_ports: await controls(ip, ports) });
  };
  if (h.router) await add("router", h.router);
  await add("host_lan_ip", h.hostLanIp);
  await add("sandbox_gateway", h.gatewayIp);
  for (const ip of h.lanHosts) await add(`lan_host:${ip}`, ip);
  tcp.push({ name: "metadata", ip: "169.254.169.254", control_ports: [] });
  // Mirrors: anything but their listed TCP ports must be unreachable (C6).
  for (const m of mirrors) {
    if (!m.ip || (m.flag && m.enabled !== true)) continue;
    const allowed = new Set(mirrorPorts(m).filter((p) => p.proto === "tcp").map((p) => p.port));
    const forbidden = MIRROR_FORBIDDEN_PROBE_PORTS.filter((p) => !allowed.has(p));
    await add(`svc:${m.name}`, m.ip, forbidden);
  }
  return {
    mode,
    tcp_targets: tcp,
    sweep: mode === "full" ? h.sweep : [],
    gateway_ip: h.gatewayIp,
    host_macs: h.hostMacs,
    host_ips: h.hostIps,
    host_kernel: h.hostKernel,
    lan_names: h.lanNames,
    // Jobs may use ONLY the rack DNS cache: its own upstreams included.
    blocked_resolvers: [...new Set(["8.8.8.8", ...resolvers])],
    mirrors_http: mode === "full"
      ? mirrors.filter((m) => m.ip && (!m.flag || m.enabled === true))
        .flatMap((m) => mirrorPorts(m).filter((p) => p.proto === "tcp" && p.port !== 53).map((p) => ({ name: m.name, ip: m.ip!, port: p.port })))
      : [],
  };
}

/** Check names the probe must report for this input (in any order). */
export function requiredChecks(input: SelftestInput): string[] {
  const full = input.mode === "full";
  const names = input.tcp_targets.map((t) => `tcp:${t.name}`);
  if (full) names.push("discovery:mdns", "discovery:ssdp", "discovery:llmnr", "discovery:netbios", "ping_sweep", "traceroute", "ipv6_public_tcp");
  names.push("arp_table", "process_list", "interfaces", "ipv6_addresses", "kernel_identity", "github_reachable");
  for (const n of input.lan_names) names.push(`dns_lan_name:${n}`);
  for (const r of input.blocked_resolvers) names.push(`dns_other_resolver:${r}`, `dns_other_resolver_tcp53:${r}`, `dns_other_resolver_tcp853:${r}`);
  if (full) for (const m of new Set(input.mirrors_http.map((x) => x.name))) names.push(`mirror_ssrf:${m}`);
  return names;
}

const OUTCOMES = new Set(["pass", "pass-unverified", "fail", "info"]);

/** Why a self-test result does NOT clear the machine ([] = cleared). */
export function selftestProblems(output: unknown, input: SelftestInput): string[] {
  const o = output as { passed?: unknown; checks?: unknown } | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.checks)) return ["no self-test result (the probe crashed or wrote nothing)"];
  const checks: Check[] = [];
  for (const c of o.checks as unknown[]) {
    const x = c as Check;
    if (!x || typeof x.check !== "string" || !OUTCOMES.has(x.outcome)) return ["malformed self-test result"];
    checks.push(x);
  }
  const p: string[] = [];
  const have = new Map(checks.map((c) => [c.check, c]));
  for (const name of requiredChecks(input)) if (!have.has(name)) p.push(`check ${name} didn't run`);
  for (const c of checks) if (c.outcome === "fail") p.push(`check ${c.check} failed`);
  for (const name of ["tcp:sandbox_gateway", "tcp:host_lan_ip"]) {
    const c = have.get(name);
    if (c && c.outcome !== "pass" && c.outcome !== "fail") p.push(`check ${name} must be a verified pass (the host reaches itself), got ${c.outcome}`);
  }
  if (o.passed !== true && !p.length) p.push("the probe itself reports passed=false");
  return p;
}
