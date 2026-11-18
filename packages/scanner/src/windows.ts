/**
 * LAN discovery through the Windows host, for WSL2 in NAT mode. Ported from
 * deviceRack's scanner/src/discovery/windows.ts.
 *
 * In NAT mode the Linux side only sees a private Hyper-V switch, but outbound
 * TCP from WSL is NATed through Windows onto the real LAN. So:
 *   1. read Windows' interfaces and masks (ipconfig.exe) and ARP cache
 *      (arp.exe -a);
 *   2. optionally TCP/22-sweep each real Windows subnet from WSL: Windows
 *      ARPs for every target, and RSTs come back through the NAT;
 *   3. re-read arp.exe: now it lists every host that answered ARP.
 *
 * Windows output is localized (e.g. French "Adresse physique", "dynamique")
 * and in the console code page, so parsing relies only on address shapes,
 * never on words.
 */

import type { ScanDeps } from "./deps.ts";
import { isIpv4, isNonDeviceIpv4, isPrivateIpv4, maskToPrefix, normalizeMac, sweep, sweepTargets } from "./net.ts";
import type { Candidate, HostEnv, MethodOutput, PortState, ScanWarning } from "./types.ts";

export interface ArpEntry {
  /** The Windows interface address the entry belongs to. */
  ifaceIp: string;
  ip: string;
  mac: string;
}

const IP = String.raw`(\d{1,3}(?:\.\d{1,3}){3})`;
// "Interface: 192.168.31.150 --- 0x11" (label is localized; anchor on "--- 0x")
const ARP_IFACE_RE = new RegExp(String.raw`^\S.*?${IP}\s+---\s+0x[0-9a-f]+`, "i");
// "  192.168.31.1          5c-02-14-bc-ab-ab     dynamic"
const ARP_ROW_RE = new RegExp(String.raw`^\s+${IP}\s+((?:[0-9a-f]{2}-){5}[0-9a-f]{2})\b`, "i");

/** Parse `arp.exe -a`. Drops multicast/broadcast rows by address, not by the localized type column. */
export function parseArpExe(text: string): ArpEntry[] {
  const out: ArpEntry[] = [];
  let ifaceIp: string | null = null;
  for (const line of text.split("\n")) {
    const iface = ARP_IFACE_RE.exec(line);
    if (iface) {
      ifaceIp = iface[1]!;
      continue;
    }
    const row = ARP_ROW_RE.exec(line);
    if (!row || !ifaceIp) continue;
    const mac = normalizeMac(row[2]);
    if (!mac || isNonDeviceIpv4(row[1]!)) continue;
    out.push({ ifaceIp, ip: row[1]!, mac });
  }
  return out;
}

export interface WinIface {
  ip: string;
  prefix: number;
  gateway?: string;
}

/**
 * Pull IPv4 address, mask and gateway triples out of `ipconfig.exe`.
 * Locale-independent: an address line is followed by a line whose value is a
 * 255.x mask, then by the default gateway line (whose value may be empty, or
 * IPv6 first, so we take an IPv4 on that line or on the continuation line).
 */
export function parseIpconfig(text: string): WinIface[] {
  const lines = text.split("\n");
  const valueOf = (line: string | undefined) => (line ? /:\s*(\d{1,3}(?:\.\d{1,3}){3})/.exec(line)?.[1] : undefined);
  const continuation = (line: string | undefined) => (line ? /^\s+(\d{1,3}(?:\.\d{1,3}){3})\s*$/.exec(line)?.[1] : undefined);
  const out: WinIface[] = [];
  for (let i = 0; i < lines.length; i++) {
    const ip = valueOf(lines[i]);
    if (!ip || ip.startsWith("255.") || !isIpv4(ip)) continue;
    const mask = valueOf(lines[i + 1]);
    if (!mask?.startsWith("255.")) continue;
    const prefix = maskToPrefix(mask);
    if (prefix === null) continue;
    const gwLine = lines[i + 2] ?? "";
    const gw = valueOf(gwLine) ?? (/:\s*[0-9a-f:]+%?\d*\s*$/i.test(gwLine) ? continuation(lines[i + 3]) : undefined);
    out.push({ ip, prefix, gateway: gw && !gw.startsWith("255.") ? gw : undefined });
  }
  return out;
}

export async function discoverWindowsLan(d: ScanDeps, env: HostEnv, opts: { sweep: boolean; timeoutMs: number; concurrency: number }): Promise<MethodOutput> {
  const warnings: ScanWarning[] = [];
  if (!env.wsl) return { ran: false, candidates: [], warnings, note: "not WSL" };
  if (env.wslNetworking === "mirrored") {
    return { ran: false, candidates: [], warnings, note: "skipped: WSL2 mirrored networking, Linux side sees the LAN" };
  }
  if (!env.tools.arpExe) {
    return {
      ran: false,
      candidates: [],
      note: "arp.exe not reachable",
      warnings: [{
        source: "windows",
        message: "Can't reach Windows tools from WSL, so the real LAN is invisible from here",
        fix: "Enable WSL interop, or set networkingMode=mirrored in %UserProfile%\\.wslconfig and run `wsl --shutdown`",
      }],
    };
  }
  const arpExe = env.tools.arpExe;
  const readArp = async () => {
    const res = await d.run(arpExe, ["-a"], { timeoutMs: 10_000, encoding: "latin1" });
    return res.ok ? parseArpExe(res.stdout) : [];
  };

  const ipconfig = env.tools.ipconfigExe ? await d.run(env.tools.ipconfigExe, [], { timeoutMs: 10_000, encoding: "latin1" }) : null;
  const winIfaces = ipconfig?.ok ? parseIpconfig(ipconfig.stdout) : [];
  const before = await readArp();

  // The WSL vEthernet adapter's Windows address is our Linux default gateway;
  // it's not a LAN. Anything non-RFC1918 isn't the person's own network.
  const wslGateways = new Set(env.gateways);
  const ifaceIps = new Set([...winIfaces.map((w) => w.ip), ...before.map((e) => e.ifaceIp)]);
  const lanIfaces: WinIface[] = [];
  for (const ip of ifaceIps) {
    if (wslGateways.has(ip) || !isPrivateIpv4(ip)) continue;
    // Hyper-V "Default Switch" and similar host-only adapters also live in
    // 172.16/12, but never have a default gateway: require one when known.
    const known = winIfaces.find((w) => w.ip === ip);
    if (known && !known.gateway) continue;
    if (!known) warnings.push({ source: "windows", message: `No mask found for Windows interface ${ip}; assuming /24` });
    lanIfaces.push(known ?? { ip, prefix: 24 });
  }
  if (lanIfaces.length === 0) return { ran: true, candidates: [], warnings, note: "Windows has no LAN interface with a gateway" };

  const ssh = new Map<string, PortState>();
  if (opts.sweep) {
    for (const w of lanIfaces) {
      const { hosts, narrowed } = sweepTargets(w.ip, w.prefix);
      if (narrowed) warnings.push({ source: "windows", message: `Windows LAN ${w.ip}/${w.prefix} is large; only its /24 was swept` });
      const alive = await sweep(hosts.filter((h) => h !== w.ip), { timeoutMs: opts.timeoutMs, concurrency: opts.concurrency, probe: d.probe });
      for (const [ip, state] of alive) ssh.set(ip, state);
    }
  }

  // Re-read after the sweep so hosts that dropped our SYN but answered ARP show up.
  const after = opts.sweep ? await readArp() : before;
  const lanIfaceIps = new Set(lanIfaces.map((w) => w.ip));
  const gateways = new Set(lanIfaces.map((w) => w.gateway).filter(Boolean));
  const selfIps = new Set([...lanIfaceIps, ...env.selfIps]);

  const byIp = new Map<string, Candidate>();
  for (const e of after) {
    if (!lanIfaceIps.has(e.ifaceIp) || selfIps.has(e.ip)) continue;
    byIp.set(e.ip, {
      id: `mac:${e.mac}`,
      address: e.ip,
      mac: e.mac,
      interface: `windows:${e.ifaceIp}`,
      // "sweep" only when it answered TCP; ARP-only hosts dropped our SYN.
      sources: ssh.has(e.ip) ? ["sweep", "windows-arp"] : ["windows-arp"],
      ports: {},
    });
  }
  // Hosts that answered TCP but aren't in the ARP cache (routed setups): keep them, without a MAC.
  for (const [ip] of ssh) {
    if (byIp.has(ip) || selfIps.has(ip)) continue;
    const iface = lanIfaces.find((w) => sweepTargets(w.ip, w.prefix).hosts.includes(ip));
    byIp.set(ip, { id: `ip:${ip}`, address: ip, interface: iface ? `windows:${iface.ip}` : undefined, sources: ["sweep"], ports: {} });
  }

  const candidates = [...byIp.values()].map((c) => {
    const s = ssh.get(c.address);
    return { ...c, ports: s ? { ssh: s } : {}, role: gateways.has(c.address) ? ("gateway" as const) : undefined };
  });
  return {
    ran: true,
    candidates,
    warnings,
    note: `${opts.sweep ? "TCP/22 sweep + " : ""}arp.exe via WSL interop on ${lanIfaces.map((w) => `${w.ip}/${w.prefix}`).join(", ")}`,
  };
}
