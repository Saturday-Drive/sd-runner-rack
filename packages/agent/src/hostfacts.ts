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
  o: { wan4?: readonly string[]; hostname?: string } = {}): Promise<HostFacts> {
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
  return {
    gatewayIp,
    router: gw,
    hostLanIp: src,
    lanHosts: lan.hosts,
    sweep: sweepList(src, dev && src ? parsePrefix(addrs[dev] ?? "", src) : 24),
    hostMacs: hostMacs(),
    hostIps: parseHostIps(await ip(["addr"])),
    hostKernel: release(),
    lanNames: lanNamesFor(lan.names, o.hostname ?? osHostname()),
    wan4: [...(o.wan4 ?? [])],
  };
}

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

/** Host-side controls: the ports (of `ports`) the host itself reaches on `ip`, up to `want`. */
export async function hostControlPorts(ip: string, ports: readonly number[] = [22, 53, 80, 443, 139, 445, 8080, 5000],
  probe = tcpAnswers, want = 4): Promise<number[]> {
  const good: number[] = [];
  for (const p of ports) {
    if (await probe(ip, p, 1000)) good.push(p);
    if (good.length >= want) break;
  }
  return good;
}

/** Job memory/cpu limits: "auto" leaves `reserve_gib` for the OS and mirrors (PERFORMANCE "Tunables"). */
export function jobLimits(limits: { memory: string; cpus: string; reserve_gib: number }, slots: number,
  memTotalGib: number, cpuCount: number): { memory: string; cpus: string } {
  const memory = limits.memory === "auto"
    ? `${Math.max(1, Math.floor(((memTotalGib - limits.reserve_gib) / slots) * 10) / 10)}g` : limits.memory;
  const cpus = limits.cpus === "auto" ? String(Math.max(1, Math.floor(cpuCount / slots))) : limits.cpus;
  return { memory, cpus };
}
