/**
 * scan(): find candidate machines on the person's own network and say what
 * to run on each (ARCHITECTURE "Scanning", INSTALL "3. Find candidate
 * machines"). Ported from deviceRack's scanner/src/scan.ts.
 *
 * Steps: refuse unless a person is running it (guards.ts) -> detect the host
 * (native Linux, WSL NAT, WSL mirrored) -> discover (neighbour table,
 * optional TCP/22 sweep, or Windows' ARP cache from WSL) -> probe SSH, SMB
 * and RDP with bare TCP connects -> names (reverse DNS, then mDNS) ->
 * a verdict and a "next step" per machine.
 *
 * It only reports: no login, no credentials, no data written to any socket,
 * nothing changed on any machine, nothing saved.
 */

import type { ScanDeps } from "./deps.ts";
import { detectEnv } from "./env.ts";
import { requirePerson } from "./guards.ts";
import { discoverLan } from "./lan.ts";
import { isIpv4, mapLimit } from "./net.ts";
import { PROBE_PORTS, type Assessed, type Candidate, type MethodOutput, type PortName, type PortState, type ScanReport, type ScanWarning, type Verdict } from "./types.ts";
import { discoverWindowsLan } from "./windows.ts";

export interface ScanOptions {
  /** Actively sweep subnets (TCP/22). Off = only read caches (neighbour / ARP tables). */
  sweep?: boolean;
  /** Per-connect timeout, ms. */
  timeoutMs?: number;
  /** Max concurrent connects. */
  concurrency?: number;
  /** Resolve names with reverse DNS and mDNS. */
  names?: boolean;
}

/** A hostname-shaped string, or undefined: names come from the network, so they're untrusted. */
export function cleanName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const n = name.trim().replace(/\.$/, "");
  return /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9_-]{0,62}))*$/.test(n) && n.length <= 253 ? n : undefined;
}

/** Merge candidates that share an id (seen by sweep and neighbour table). */
export function mergeCandidates(all: Candidate[]): Candidate[] {
  const rank: Record<PortState, number> = { open: 3, closed: 2, timeout: 1, unreachable: 0 };
  const byId = new Map<string, Candidate>();
  for (const c of all) {
    const prev = byId.get(c.id);
    if (!prev) {
      byId.set(c.id, { ...c, sources: [...c.sources], ports: { ...c.ports } });
      continue;
    }
    prev.mac ??= c.mac;
    prev.hostname ??= c.hostname;
    prev.interface ??= c.interface;
    prev.role ??= c.role;
    // The most informative state wins per port: open > closed > timeout > unreachable.
    for (const [p, s] of Object.entries(c.ports) as Array<[PortName, PortState]>) {
      const cur = prev.ports[p];
      if (!cur || rank[s] > rank[cur]) prev.ports[p] = s;
    }
    for (const s of c.sources) if (!prev.sources.includes(s)) prev.sources.push(s);
  }
  return [...byId.values()];
}

/** What it probably is, and the one thing the person should do next. */
export function assess(c: Candidate): Assessed {
  const open = (p: PortName) => c.ports[p] === "open";
  let verdict: Verdict;
  let next: string;
  if (c.role === "gateway") {
    verdict = "router";
    next = "your router: not a rack host.";
  } else if (open("ssh")) {
    verdict = "ssh";
    next = "Linux or macOS with SSH. On that machine, clone the repo and run `./setup.sh` (it runs `sdrr doctor`, then guides you through `sdrr enroll`).";
  } else if (open("rdp")) {
    verdict = "windows";
    next = "Windows. v1 hosts run Ubuntu: on that machine, run `npx sdrr doctor` to see if it qualifies (Windows 11 can join as-is from v1.1).";
  } else if (open("smb")) {
    verdict = "file-share";
    next = "file sharing only (a NAS, or Windows with Remote Desktop off). If it's a spare PC, run `npx sdrr doctor` on it.";
  } else {
    verdict = "unknown";
    next = "nothing we check is open (a phone, TV or smart device, or a firewalled PC). If it's a spare computer, run `npx sdrr doctor` on it.";
  }
  return { ...c, verdict, next };
}

/** Numeric IPv4 order (so .9 comes before .10), gateway first. */
export function compareCandidates(a: Candidate, b: Candidate): number {
  if ((a.role === "gateway") !== (b.role === "gateway")) return a.role === "gateway" ? -1 : 1;
  if (isIpv4(a.address) && isIpv4(b.address)) {
    const pa = a.address.split(".").map(Number);
    const pb = b.address.split(".").map(Number);
    for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
    return 0;
  }
  return a.address.localeCompare(b.address);
}

export async function scan(d: ScanDeps, opts: ScanOptions = {}): Promise<ScanReport> {
  // Refuse first, before touching anything (rule 6).
  requirePerson(d, "sdrr scan");
  const t0 = d.now();
  const net = { sweep: opts.sweep ?? true, timeoutMs: opts.timeoutMs ?? 400, concurrency: opts.concurrency ?? 64 };
  const env = await detectEnv(d);
  const warnings: ScanWarning[] = [];
  if (env.wsl && env.wslNetworking === "nat") {
    warnings.push({
      source: "env",
      message: "WSL2 is in NAT mode: LAN discovery goes through Windows (arp.exe)",
      fix: "A rack host should be native Ubuntu; for scanning from WSL, networkingMode=mirrored in .wslconfig also works",
    });
  }

  const guard = async (fn: () => Promise<MethodOutput>): Promise<MethodOutput> => {
    try {
      return await fn();
    } catch (err) {
      // A bug in one method shouldn't sink the other.
      return { ran: true, candidates: [], warnings: [{ source: "env", message: `discovery error: ${(err as Error).message}` }], note: "crashed" };
    }
  };
  const [lan, windows] = await Promise.all([guard(() => discoverLan(d, env, net)), guard(() => discoverWindowsLan(d, env, net))]);
  const methods: ScanReport["methods"] = {};
  for (const [name, out] of Object.entries({ lan, windows })) {
    methods[name] = { ran: out.ran, found: out.candidates.length, note: out.note };
    warnings.push(...out.warnings);
  }

  const merged = mergeCandidates([...lan.candidates, ...windows.candidates]);

  // Port probes: bare TCP connects to SSH, SMB, RDP. The router is skipped:
  // it's never a candidate, so there's no reason to knock on it.
  const toProbe: Array<[Candidate, PortName]> = [];
  for (const c of merged) {
    if (c.role === "gateway") continue;
    for (const p of Object.keys(PROBE_PORTS) as PortName[]) if (!c.ports[p]) toProbe.push([c, p]);
  }
  const states = await mapLimit(toProbe, net.concurrency, ([c, p]) => d.probe(c.address, PROBE_PORTS[p], net.timeoutMs * 2));
  toProbe.forEach(([c, p], i) => {
    c.ports[p] = states[i]!;
  });

  if (opts.names ?? true) {
    const needName = merged.filter((c) => !c.hostname);
    const names = await mapLimit(needName, 16, async (c) =>
      cleanName(await d.reverseDns(c.address, 1500)) ?? cleanName(await d.mdnsName(c.address, 1000)));
    needName.forEach((c, i) => {
      if (names[i]) c.hostname = names[i];
    });
  }

  const candidates = merged.map(assess).sort(compareCandidates);
  return { env, candidates, warnings, methods, duration_ms: Math.round(d.now() - t0) };
}
