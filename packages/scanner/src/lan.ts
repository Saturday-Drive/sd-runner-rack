/**
 * LAN discovery from the Linux side, ported from deviceRack's
 * scanner/src/discovery/lan.ts (the nmap path is dropped: one method, no
 * optional tool whose behaviour differs between hosts).
 *
 * 1. Optionally, a TCP/22 connect sweep of each real interface's subnet
 *    (private ranges only). Every attempt makes the kernel ARP for the
 *    target, so afterwards the neighbour table lists every host that answered
 *    ARP, firewalled ones included. That's an ARP scan without root.
 * 2. The neighbour table (`ip -j neigh`) is always read, so hosts we talked to
 *    recently show up even with --no-sweep.
 */

import type { NetworkInterfaceInfo } from "node:os";
import type { ScanDeps } from "./deps.ts";
import { isNonDeviceIpv4, isPrivateIpv4, normalizeMac, sweep, sweepTargets } from "./net.ts";
import type { Candidate, HostEnv, MethodOutput, PortState, ScanWarning } from "./types.ts";

export interface Neighbor {
  ip: string;
  mac: string;
  dev: string;
}

/** Interfaces that never lead to rack hardware: containers, VMs, VPNs, the rack's own bridges. */
export const VIRTUAL_IFACE = /^(lo|docker\d*|br-|veth|virbr|lxcbr|lxdbr|cni|flannel|cali|vxlan|tailscale|zt|wg|tun|tap|sdrr)/;

export interface LanInterface {
  name: string;
  address: string;
  prefix: number;
}

export function listLanInterfaces(ifaces: Record<string, NetworkInterfaceInfo[] | undefined>): LanInterface[] {
  const out: LanInterface[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (VIRTUAL_IFACE.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal || !a.cidr) continue;
      if (a.address.startsWith("169.254.")) continue; // link-local: no LAN here
      out.push({ name, address: a.address, prefix: Number(a.cidr.split("/")[1]) });
    }
  }
  return out;
}

/**
 * Parse `ip -j neigh show`. Keeps IPv4 entries with a MAC that aren't known to
 * be dead. STALE is kept on purpose: it means "worked recently, not
 * re-verified", which the port probes then settle.
 */
export function parseIpNeigh(json: string): Neighbor[] {
  let rows: unknown;
  try {
    rows = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const out: Neighbor[] = [];
  for (const r of rows as Array<{ dst?: unknown; dev?: unknown; lladdr?: unknown; state?: unknown }>) {
    if (typeof r.dst !== "string" || typeof r.dev !== "string" || r.dst.includes(":")) continue;
    const state = Array.isArray(r.state) ? r.state : [];
    if (state.some((s) => s === "FAILED" || s === "INCOMPLETE")) continue;
    const mac = normalizeMac(typeof r.lladdr === "string" ? r.lladdr : undefined);
    if (!mac || isNonDeviceIpv4(r.dst)) continue;
    out.push({ ip: r.dst, mac, dev: r.dev });
  }
  return out;
}

export interface LanOptions {
  sweep: boolean;
  timeoutMs: number;
  concurrency: number;
}

export async function discoverLan(d: ScanDeps, env: HostEnv, opts: LanOptions): Promise<MethodOutput> {
  const warnings: ScanWarning[] = [];

  // In WSL2 NAT mode the Linux side sits on a private Hyper-V switch; the only
  // thing there is the Windows host. The Windows path covers the real LAN.
  if (env.wsl && env.wslNetworking === "nat") {
    return { ran: false, candidates: [], warnings, note: "skipped: WSL2 NAT network only contains the Windows host" };
  }
  if (!env.tools.ip) {
    return {
      ran: false,
      candidates: [],
      note: "ip (iproute2) not found",
      warnings: [{ source: "lan", message: "iproute2 is missing, so LAN discovery can't run", fix: "sudo apt install iproute2" }],
    };
  }

  // Only private (RFC 1918) networks: a person's own network. Anything else
  // (a public address on a server's NIC) is never swept.
  const ifaces = listLanInterfaces(d.interfaces()).filter((i) => isPrivateIpv4(i.address));
  if (ifaces.length === 0) return { ran: true, candidates: [], warnings, note: "no private IPv4 LAN interface" };

  const selfIps = new Set(env.selfIps);
  const ifaceNames = new Set(ifaces.map((i) => i.name));
  const byIp = new Map<string, Candidate>();
  const ssh = new Map<string, PortState>();
  const methods: string[] = [];

  const upsert = (ip: string, patch: { mac?: string; interface?: string; source: string }) => {
    if (selfIps.has(ip) || isNonDeviceIpv4(ip)) return;
    const prev = byIp.get(ip);
    if (prev) {
      prev.mac ??= patch.mac;
      prev.interface ??= patch.interface;
      if (!prev.sources.includes(patch.source)) prev.sources.push(patch.source);
      return;
    }
    byIp.set(ip, { id: "", address: ip, mac: patch.mac, interface: patch.interface, sources: [patch.source], ports: {} });
  };

  if (opts.sweep) {
    for (const iface of ifaces) {
      const { hosts, narrowed } = sweepTargets(iface.address, iface.prefix);
      if (narrowed) {
        warnings.push({ source: "lan", message: `${iface.name} is a /${iface.prefix}; only the /24 around ${iface.address} was swept` });
      }
      const alive = await sweep(hosts.filter((h) => !selfIps.has(h)), { timeoutMs: opts.timeoutMs, concurrency: opts.concurrency, probe: d.probe });
      for (const [ip, state] of alive) {
        ssh.set(ip, state);
        upsert(ip, { interface: iface.name, source: "sweep" });
      }
    }
    methods.push("TCP/22 sweep");
  }

  // Read neighbours last: the sweep has just populated the table.
  const neigh = await d.run("ip", ["-j", "neigh", "show"], { timeoutMs: 5000 });
  for (const n of neigh.ok ? parseIpNeigh(neigh.stdout) : []) {
    if (!ifaceNames.has(n.dev)) continue;
    upsert(n.ip, { mac: n.mac, interface: n.dev, source: "neigh" });
  }
  methods.push("ip neigh");

  const gateways = new Set(env.gateways);
  const candidates = [...byIp.values()].map((c) => {
    const s = ssh.get(c.address);
    return {
      ...c,
      id: c.mac ? `mac:${c.mac}` : `ip:${c.address}`,
      ports: s ? { ssh: s } : {},
      role: gateways.has(c.address) ? ("gateway" as const) : undefined,
    };
  });
  return {
    ran: true,
    candidates,
    warnings,
    note: `${methods.join(" + ")} on ${ifaces.map((i) => `${i.name} (${i.address}/${i.prefix})`).join(", ")}`,
  };
}
