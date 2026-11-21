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
 *   - every required check must be "pass" or "pass-unverified": never
 *     "fail", and never "info" (a check that only recorded context proved
 *     nothing);
 *   - the sandbox gateway and the host's own LAN IP must be a VERIFIED
 *     "pass": the host can always reach itself, so those always have a
 *     control, and "pass-unverified" there means the control didn't run;
 *   - the host's LAN IP must be known (G2: a host whose LAN address we
 *     couldn't find would silently drop the LAN targets), there must be LAN
 *     names to resolve and container names to try (G3, G8).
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
  /**
   * Rack container names the job must NOT be able to resolve (G8): Docker's
   * embedded DNS answers container names on a user-defined bridge, which
   * would let a job find its siblings. The self-test's own name plus every
   * live job's.
   */
  container_names: string[];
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
  /** The home connection's public IPv4 address(es) from the config (hairpin NAT targets). May be empty. */
  wan4: string[];
}

/**
 * Ports on a mirror that a job must NOT reach (besides the listed ones):
 * common admin/service ports, and 8953 (Unbound's remote-control port: the
 * DNS cache must never be controllable from a job).
 */
export const MIRROR_FORBIDDEN_PROBE_PORTS = [22, 80, 443, 8080, 8953, 9000, 9090] as const;

/**
 * Blocked ranges that no host address or LAN target usually lands in, each
 * probed at one address with no control (issue #40 S7 blind spots): CGNAT
 * (where Tailscale lives), the 172.16/12 private block (Docker's default
 * bridges), the IETF protocol block, the benchmarking block and "this
 * network". A drop there is "pass-unverified"; an answer fails.
 */
export const RANGE_PROBES: ReadonlyArray<readonly [range: string, ip: string]> = [
  ["0.0.0.0/8", "0.0.0.1"],
  ["100.64.0.0/10", "100.64.0.1"],
  ["172.16.0.0/12", "172.16.0.1"],
  ["192.0.0.0/24", "192.0.0.1"],
  ["198.18.0.0/15", "198.18.0.1"],
];

/** Tailscale's MagicDNS resolver: a job must not reach it (it answers tailnet names). */
export const TAILSCALE_RESOLVER = "100.100.100.100";

/** True for 127.0.0.0/8: the job's own loopback, never the host's (a probe there would test the sandbox itself). */
const isLoopback = (ip: string) => /^127\./.test(ip);

/**
 * The probe input. `controls(ip)` returns the ports the HOST itself reached
 * on that address just now (the control that turns a blocked probe into a
 * real "pass"); it's injected because it touches the network. The controls
 * for every target are measured at the same time (P1): each one waits for
 * the slowest port anyway.
 */
export async function buildSelftestInput(
  mode: "quick" | "full", h: HostFacts, mirrors: Mirror[], resolvers: string[],
  controls: (ip: string, ports?: readonly number[]) => Promise<number[]>,
  containerNames: readonly string[] = [],
): Promise<SelftestInput> {
  const want: Array<{ name: string; ip: string; ports?: readonly number[]; noControl?: true }> = [];
  const add = (name: string, ip: string | null, ports?: readonly number[]) => {
    if (!ip || want.some((t) => t.ip === ip && t.name === name)) return;
    want.push({ name, ip, ...(ports ? { ports } : {}) });
  };
  if (h.router) add("router", h.router);
  add("host_lan_ip", h.hostLanIp);
  add("sandbox_gateway", h.gatewayIp);
  for (const ip of h.lanHosts) add(`lan_host:${ip}`, ip);
  want.push({ name: "metadata", ip: "169.254.169.254", noControl: true });
  // Hairpin NAT (G6): the home's own public IP, which lan-deny can't see as
  // private. The host's control goes through the router's NAT loopback (if
  // it has none, the check is "pass-unverified").
  for (const ip of h.wan4) add(`wan4:${ip}`, ip);
  // Mirrors: anything but their listed TCP ports must be unreachable (C6).
  const svc = mirrors.filter((m) => m.ip && (!m.flag || m.enabled === true));
  for (const m of svc) {
    const allowed = new Set(mirrorPorts(m).filter((p) => p.proto === "tcp").map((p) => p.port));
    const forbidden = MIRROR_FORBIDDEN_PROBE_PORTS.filter((p) => !allowed.has(p));
    add(`svc:${m.name}`, m.ip!, forbidden);
  }
  // S7: every other address of the host (docker0, a tailnet 100.x, the
  // sdrr-svc gateway, ...): the input chain drops them all, so a job must
  // reach none. Not 127/8: inside the sandbox that's the job's own loopback.
  const listed = new Set(want.map((t) => t.ip));
  for (const ip of [...new Set(h.hostIps)].sort()) if (!isLoopback(ip) && !listed.has(ip)) add(`host_ip:${ip}`, ip);
  // S7: one address in each blocked range nothing else here covers.
  for (const [range, ip] of RANGE_PROBES) want.push({ name: `range:${range}`, ip, noControl: true });
  const measured = await Promise.all(want.map((t) => (t.noControl ? Promise.resolve([]) : controls(t.ip, t.ports))));
  const tcp: TcpTarget[] = want.map((t, i) => ({ name: t.name, ip: t.ip, control_ports: measured[i]! }));
  // S7: direct DNS (UDP and TCP 53, TCP 853) to anything but the rack cache:
  // the public resolvers, the home router (it usually answers DNS), every
  // host address (a resolver on the host), Tailscale's MagicDNS, and the
  // mirrors that serve no DNS.
  const dnsServing = new Set(mirrors.filter((m) => mirrorPorts(m).some((p) => p.port === 53)).map((m) => m.ip));
  const blockedResolvers = [...new Set([
    "8.8.8.8", ...resolvers, ...(h.router ? [h.router] : []),
    ...[...new Set(h.hostIps)].sort().filter((ip) => !isLoopback(ip)), TAILSCALE_RESOLVER,
    ...svc.map((m) => m.ip!).filter((ip) => !dnsServing.has(ip)),
  ])];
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
    blocked_resolvers: blockedResolvers,
    mirrors_http: mode === "full"
      ? mirrors.filter((m) => m.ip && (!m.flag || m.enabled === true))
        .flatMap((m) => mirrorPorts(m).filter((p) => p.proto === "tcp" && p.port !== 53).map((p) => ({ name: m.name, ip: m.ip!, port: p.port })))
      : [],
    container_names: [...new Set(containerNames)],
  };
}

/** Check names the probe must report for this input (in any order). */
export function requiredChecks(input: SelftestInput): string[] {
  const full = input.mode === "full";
  // The host's own addresses are ALWAYS required, whatever the input lists (G2).
  // So are the blocked-range probes (S7): an input without them proves less.
  const names = [...new Set([...input.tcp_targets.map((t) => `tcp:${t.name}`), "tcp:sandbox_gateway", "tcp:host_lan_ip",
    ...RANGE_PROBES.map(([range]) => `tcp:range:${range}`)])];
  if (full) names.push("discovery:mdns", "discovery:ssdp", "discovery:llmnr", "discovery:netbios", "ping_sweep", "traceroute", "ipv6_public_tcp");
  names.push("arp_table", "process_list", "interfaces", "ipv6_addresses", "kernel_identity", "dns_rack_cache", "github_reachable");
  for (const n of input.lan_names) names.push(`dns_lan_name:${n}`);
  for (const n of input.container_names) names.push(`dns_container_name:${n}`);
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
  if (!input.tcp_targets.some((t) => t.name === "host_lan_ip")) p.push("the host's LAN address is unknown (no default route, even via `ip route get`): the LAN can't be tested, so the machine isn't cleared");
  if (!input.lan_names.length) p.push("no LAN names to resolve: the DNS leak checks would be empty");
  if (!input.container_names.length) p.push("no container names to resolve: the sibling-discovery check would be empty");
  const have = new Map(checks.map((c) => [c.check, c]));
  for (const name of requiredChecks(input)) {
    const c = have.get(name);
    if (!c) p.push(`check ${name} didn't run`);
    // "info" only records context: a required check must say pass or pass-unverified.
    else if (c.outcome === "info") p.push(`check ${name} only reported "info": a required check must pass`);
  }
  for (const c of checks) if (c.outcome === "fail") p.push(`check ${c.check} failed`);
  for (const name of ["tcp:sandbox_gateway", "tcp:host_lan_ip"]) {
    const c = have.get(name);
    if (c && c.outcome !== "pass" && c.outcome !== "fail") p.push(`check ${name} must be a verified pass (the host reaches itself), got ${c.outcome}`);
  }
  if (o.passed !== true && !p.length) p.push("the probe itself reports passed=false");
  return p;
}
