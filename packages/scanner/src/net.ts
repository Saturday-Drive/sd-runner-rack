/**
 * Small IPv4 / TCP utilities, ported from deviceRack's scanner/src/net.ts.
 *
 * No dependencies on purpose: nmap isn't always installed, and a TCP connect
 * sweep plus the kernel's neighbour table gets us a rootless ARP scan anyway
 * (see sweep()). The connect itself is the whole probe: no byte is ever
 * written to the socket, so no service sees a login attempt or credentials.
 */

import { Socket } from "node:net";
import type { PortState } from "./types.ts";

export function isIpv4(s: string): boolean {
  return /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split(".").every((p) => Number(p) <= 255);
}

export function ipv4ToInt(ip: string): number {
  if (!isIpv4(ip)) throw new Error(`not an IPv4 address: ${ip}`);
  const p = ip.split(".").map(Number) as [number, number, number, number];
  // >>> 0 keeps it unsigned; bitwise ops in JS are signed 32-bit.
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

export function intToIpv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** "255.255.255.0" -> 24. Returns null for non-contiguous or invalid masks. */
export function maskToPrefix(mask: string): number | null {
  if (!isIpv4(mask)) return null;
  const n = ipv4ToInt(mask);
  const prefix = 32 - Math.log2((~n >>> 0) + 1);
  return Number.isInteger(prefix) ? prefix : null;
}

/**
 * Usable host addresses in ip/prefix, excluding network and broadcast for
 * normal subnets. /31 (point-to-point, RFC 3021) keeps both addresses; /32 has
 * no peers to sweep.
 */
export function subnetHosts(ip: string, prefix: number): string[] {
  if (prefix >= 32) return [];
  const size = 2 ** (32 - prefix);
  const base = (ipv4ToInt(ip) & (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0)) >>> 0;
  if (prefix === 31) return [intToIpv4(base), intToIpv4(base + 1)];
  const out: string[] = [];
  for (let i = 1; i < size - 1; i++) out.push(intToIpv4(base + i));
  return out;
}

/** The smallest prefix we're willing to sweep in full (1022 hosts). */
export const MAX_SWEEP_PREFIX = 22;

/**
 * What to sweep for an interface. Big subnets (a /16 on some routers) would
 * be 65k connects, so we fall back to the /24 around our own address, which
 * is where home DHCP pools almost always live.
 */
export function sweepTargets(ip: string, prefix: number): { hosts: string[]; narrowed: boolean } {
  if (prefix >= MAX_SWEEP_PREFIX) return { hosts: subnetHosts(ip, prefix), narrowed: false };
  return { hosts: subnetHosts(ip, 24), narrowed: true };
}

/**
 * RFC 1918 private ranges: the only addresses scan will sweep. A person's
 * own network is private; scan never sweeps public addresses.
 */
export function isPrivateIpv4(ip: string): boolean {
  if (!isIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Multicast, broadcast, link-local and "this network" addresses aren't devices. */
export function isNonDeviceIpv4(ip: string): boolean {
  if (!isIpv4(ip)) return true;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  // Subnet broadcasts (x.x.x.255 on a /24) aren't caught here because .255 is
  // a valid host on bigger subnets; they're dropped by their ff:ff:.. MAC instead.
  return (a >= 224 && a <= 239) || ip === "255.255.255.255" || (a === 169 && b === 254) || a === 0;
}

/** Normalize to lowercase colon form; null for multicast/broadcast/zero MACs. */
export function normalizeMac(raw: string | undefined): string | null {
  if (!raw) return null;
  const mac = raw.trim().toLowerCase().replace(/-/g, ":");
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) return null;
  if (mac === "ff:ff:ff:ff:ff:ff" || mac === "00:00:00:00:00:00") return null;
  // Low bit of the first octet = group (multicast) address, e.g. 01:00:5e:..
  if (parseInt(mac.slice(0, 2), 16) & 1) return null;
  return mac;
}

/** One TCP connect, as a function so callers (and tests) can swap it. */
export type ProbeTcp = (host: string, port: number, timeoutMs: number) => Promise<PortState>;

/**
 * One TCP connect, and nothing else: the socket is destroyed the moment the
 * handshake completes, before anything is written. "closed" (RST) is as good
 * as "open" for liveness: only a running host answers with a reset.
 */
export const probeTcp: ProbeTcp = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    const done = (state: PortState) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done("open"));
    socket.once("timeout", () => done("timeout"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      done(err.code === "ECONNREFUSED" ? "closed" : err.code === "ETIMEDOUT" ? "timeout" : "unreachable");
    });
    socket.connect({ host, port });
  });

/** Run fn over items with at most `limit` in flight. Preserves input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

/**
 * Connect to `port` on every host. Results only include hosts that answered
 * (open/closed). Hosts that time out may still exist (firewalled machines
 * drop SYNs), but the attempt makes the OS ARP for them, so callers re-read
 * the neighbour table afterwards to catch those too: the rootless ARP scan.
 */
export async function sweep(hosts: string[], opts: { port?: number; timeoutMs: number; concurrency: number; probe?: ProbeTcp }): Promise<Map<string, PortState>> {
  const port = opts.port ?? 22;
  const probe = opts.probe ?? probeTcp;
  const states = await mapLimit(hosts, opts.concurrency, (h) => probe(h, port, opts.timeoutMs));
  const alive = new Map<string, PortState>();
  hosts.forEach((h, i) => {
    const s = states[i]!;
    if (s === "open" || s === "closed") alive.set(h, s);
  });
  return alive;
}
