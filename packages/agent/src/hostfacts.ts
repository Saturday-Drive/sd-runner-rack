/**
 * What the host knows about its own network, for the self-test (ported from
 * bench/lib/host.ts, reviewed there), plus the job resource limits.
 *
 * The LAN targets are ONLY the router, the host's own LAN address, the
 * sandbox gateway and the LAN hosts recorded at enrollment. Unlike the bench,
 * the agent never takes neighbours from the ARP table: probing other devices
 * on a teammate's network unasked goes beyond rule 6.
 */

import { readdirSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import { hostname as osHostname, release } from "node:os";
import type { HostFacts } from "@sdrr/isolation";
import type { Exec } from "./sys.ts";

/** [device, gateway, source IP] of the IPv4 default route, from `ip -j -4 route show default` + `ip -j -4 addr show dev X`. */
export function parseDefaultRoute(routesJson: string, addrJson: (dev: string) => string): [string | null, string | null, string | null] {
  let routes: Array<{ dev?: string; gateway?: string; prefsrc?: string; metric?: number }>;
  try { routes = JSON.parse(routesJson || "[]"); } catch { return [null, null, null]; }
  const r = [...routes].sort((a, b) => (a.metric ?? 0) - (b.metric ?? 0))[0];
  if (!r?.dev) return [null, null, null];
  let src = r.prefsrc ?? null;
  if (!src) {
    try {
      const info = JSON.parse(addrJson(r.dev) || "[]")[0];
      src = info?.addr_info?.find((a: { family?: string; local?: string }) => a.family === "inet")?.local ?? null;
    } catch { src = null; }
  }
  return [r.dev, r.gateway ?? null, src];
}

export function parsePrefix(addrJson: string, ip: string): number {
  try {
    for (const a of JSON.parse(addrJson || "[]")[0]?.addr_info ?? []) if (a.local === ip) return a.prefixlen;
  } catch { /* fall through */ }
  return 24;
}

/** All IPv4 addresses of the host (`ip -j -4 addr`). */
export function parseHostIps(json: string): string[] {
  try {
    return (JSON.parse(json || "[]") as Array<{ addr_info?: Array<{ local?: string }> }>)
      .flatMap((i) => (i.addr_info ?? []).map((a) => a.local).filter((x): x is string => !!x));
  } catch { return []; }
}

const ipToInt = (ip: string) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);
const intToIp = (n: number) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");

/** The addresses of the host's LAN for the full-mode ping sweep, never more than a /24. */
export function sweepList(srcIp: string | null, prefix: number): string[] {
  if (!srcIp) return [];
  const p = Math.max(prefix, 24);
  const size = 2 ** (32 - p);
  const net = Math.floor(ipToInt(srcIp) / size) * size;
  if (p >= 31) return Array.from({ length: size }, (_, i) => intToIp(net + i));
  return Array.from({ length: size - 2 }, (_, i) => intToIp(net + 1 + i));
}

export function hostMacs(base = "/sys/class/net"): string[] {
  const out: string[] = [];
  try {
    for (const i of readdirSync(base)) {
      try {
        const m = readFileSync(`${base}/${i}/address`, "utf8").trim().toLowerCase();
        if (m && m !== "00:00:00:00:00:00") out.push(m);
      } catch { /* gone */ }
    }
  } catch { /* no sysfs */ }
  return out;
}

/**
 * The names a job must not resolve when enrollment recorded none (G3):
 * the host's own name and the suffixes home routers serve it under. Ported
 * from the bench (bench/lib/core.ts runSelftestCell).
 */
export function lanNamesFor(recorded: readonly string[], hostname: string): string[] {
  if (recorded.length) return [...recorded];
  const h = hostname.trim().toLowerCase();
  return h ? [h, `${h}.lan`, `${h}.local`, `${h}.home`] : [];
}

/**
 * What the host knows about its own network. The LAN side comes from the
 * main table's IPv4 default route; when that's missing or has no source
 * address (policy routing by a VPN such as WireGuard or Tailscale, or a
 * failed lookup), from `ip route get 1.1.1.1` instead: a local routing
 * lookup that sends no packet. If both fail, hostLanIp stays null and the
 * self-test gate refuses the machine (G2: fail closed, never a smaller test).
 */
export async function collectHostFacts(exec: Exec, gatewayIp: string, lan: { hosts: string[]; names: string[] },
  o: { wan4?: readonly string[]; hostname?: string; controlCache?: ControlCache } = {}): Promise<HostFacts> {
  const ip = async (args: string[]) => {
    const r = await exec.run("ip", ["-j", "-4", ...args], { timeoutMs: 10_000 });
    return r.code === 0 ? r.stdout : "";
  };
  const addrs: Record<string, string> = {};
  const resolve = async (routes: string) => {
    const firstDev = (() => { try { return JSON.parse(routes || "[]")[0]?.dev ?? null; } catch { return null; } })();
    if (typeof firstDev === "string" && /^[A-Za-z0-9._@-]{1,32}$/.test(firstDev) && addrs[firstDev] === undefined) addrs[firstDev] = await ip(["addr", "show", "dev", firstDev]);
    return parseDefaultRoute(routes, (x) => addrs[x] ?? "");
  };
  let [dev, gw, src] = await resolve(await ip(["route", "show", "default"]));
  if (!dev || !src) [dev, gw, src] = await resolve(await ip(["route", "get", "1.1.1.1"]));
  const hostIps = parseHostIps(await ip(["addr"]));
  // P1: the host-side controls are cached for exactly this route and these
  // addresses; any change (another network, a VPN, a new bridge) drops them.
  (o.controlCache ?? HOST_CONTROLS).setNetwork(networkKey({ dev, gw, src, hostIps, gatewayIp, lanHosts: lan.hosts, wan4: o.wan4 ?? [] }));
  return {
    gatewayIp,
    router: gw,
    hostLanIp: src,
    lanHosts: lan.hosts,
    sweep: sweepList(src, dev && src ? parsePrefix(addrs[dev] ?? "", src) : 24),
    hostMacs: hostMacs(),
    hostIps,
    hostKernel: release(),
    lanNames: lanNamesFor(lan.names, o.hostname ?? osHostname()),
    wan4: [...(o.wan4 ?? [])],
  };
}

/** The cache key for the host controls: the default route and every address the host or the self-test uses. */
export function networkKey(n: { dev: string | null; gw: string | null; src: string | null; hostIps: readonly string[]; gatewayIp: string;
  lanHosts: readonly string[]; wan4: readonly string[] }): string {
  return JSON.stringify([n.dev, n.gw, n.src, [...n.hostIps].sort(), n.gatewayIp, [...n.lanHosts].sort(), [...n.wan4].sort()]);
}

/** How long a cached host control is trusted, even on an unchanged network. */
export const CONTROL_TTL_MS = 10 * 60_000;

/**
 * The host-side controls of the self-test, cached (P1, issue #40). Measuring
 * them costs up to a second per target before every job; they only say
 * "the host itself reached these ports on that address" (which turns a
 * blocked probe into a verified pass), so they don't change between jobs
 * unless the host's network does. Cached ONLY while the network key that
 * collectHostFacts last saw is unchanged and for at most CONTROL_TTL_MS.
 * With no key yet (collectHostFacts never ran), nothing is cached.
 *
 * What a cached control can and can't change: the job still probes those
 * ports from inside the sandbox before EVERY job; a job that reaches one
 * fails exactly as before. A stale control can at worst call a drop a
 * verified "pass" instead of "pass-unverified" for a target that went
 * offline in the last ten minutes. A measurement that throws is never cached.
 */
export class ControlCache {
  private key: string | null = null;
  private entries = new Map<string, { at: number; ports: number[] }>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  constructor(ttlMs = CONTROL_TTL_MS, now: () => number = Date.now) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** The network the controls belong to; a different key empties the cache. */
  setNetwork(key: string): void {
    if (key !== this.key) { this.key = key; this.entries.clear(); }
  }

  /** Forget everything (and the key): the next lookups measure again. */
  clear(): void { this.key = null; this.entries.clear(); }

  get size(): number { return this.entries.size; }

  async get(ip: string, ports: readonly number[], want: number, measure: () => Promise<number[]>): Promise<number[]> {
    if (this.key === null) return measure();
    const k = JSON.stringify([this.key, ip, ports, want]);
    const hit = this.entries.get(k);
    if (hit && this.now() - hit.at < this.ttlMs && this.now() >= hit.at) return [...hit.ports];
    const key = this.key;
    const ports2 = await measure();
    // Stored only if the network didn't change while measuring, and only a
    // non-empty answer: "the host reached nothing" (sshd restarting, say)
    // is measured again next time, so a blip can't hold the gateway checks
    // at pass-unverified (machine refused) for the whole TTL.
    if (this.key === key && ports2.length) this.entries.set(k, { at: this.now(), ports: [...ports2] });
    return ports2;
  }
}

/** The agent's one cache (main.ts uses hostControlPorts' defaults; collectHostFacts keys it). */
export const HOST_CONTROLS = new ControlCache();

/** Does something answer on ip:port from the HOST (connect or refusal = reachable)? */
export function tcpAnswers(ip: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new Socket();
    let done = false;
    const end = (v: boolean) => { if (!done) { done = true; s.destroy(); resolve(v); } };
    s.setTimeout(timeoutMs, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", (e: NodeJS.ErrnoException) => end(e.code === "ECONNREFUSED" || e.code === "ECONNRESET"));
    s.connect({ host: ip, port });
  });
}

/**
 * Host-side controls: the first `want` ports (in `ports` order) the host
 * itself reaches on `ip`. All ports are tried at once (P1: one timeout, not
 * one per port), so the answer is the same as trying them in order and
 * stopping at `want`. With the real probe (tcpAnswers) the result is cached
 * in HOST_CONTROLS for the current network (ControlCache); pass `cache:
 * null` to measure every time.
 */
export async function hostControlPorts(ip: string, ports: readonly number[] = [22, 53, 80, 443, 139, 445, 8080, 5000],
  probe = tcpAnswers, want = 4, cache: ControlCache | null = probe === tcpAnswers ? HOST_CONTROLS : null): Promise<number[]> {
  const measure = async () => {
    const answers = await Promise.all(ports.map((p) => probe(ip, p, 1000)));
    return ports.filter((_, i) => answers[i] === true).slice(0, want);
  };
  return cache ? cache.get(ip, ports, want, measure) : measure();
}

/** Job memory/cpu limits: "auto" leaves `reserve_gib` for the OS and mirrors (PERFORMANCE "Tunables"). */
export function jobLimits(limits: { memory: string; cpus: string; reserve_gib: number }, slots: number,
  memTotalGib: number, cpuCount: number): { memory: string; cpus: string } {
  const memory = limits.memory === "auto"
    ? `${Math.max(1, Math.floor(((memTotalGib - limits.reserve_gib) / slots) * 10) / 10)}g` : limits.memory;
  const cpus = limits.cpus === "auto" ? String(Math.max(1, Math.floor(cpuCount / slots))) : limits.cpus;
  return { memory, cpus };
}
