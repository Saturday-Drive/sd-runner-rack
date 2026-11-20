/**
 * The rack's discovery self-test (`sdrr isolate --test`, and the quick
 * version the agent runs before every job), run INSIDE a real job container
 * on sdrr0 under the rack runtime.
 *
 * Checks that a job can neither reach nor discover anything outside its
 * sandbox (docs/SANDBOX.md, "The discovery self-test"), and can't misuse the
 * cache mirrors (docs/CACHING.md C3, C6). Ported from the reviewed bench
 * probe (bench/container/selftest.ts) with the rack's additions:
 *   - quick mode (before every job) and full mode (isolate --test);
 *   - several blocked resolvers (jobs may use ONLY the rack DNS cache, so
 *     even the cache's own upstreams must be unreachable from a job);
 *   - mirror checks: a mirror's non-listed ports go in tcp_targets (with
 *     host controls), and each HTTP mirror is asked to fetch a LAN address
 *     and an arbitrary URL, which it must refuse (SSRF, C3).
 *
 * Run as: node /sdrr-probe/selftest.ts <input.json> <output.json>
 *

 * Every check ends in one of:
 *   pass             - blocked / not visible, and the host proved the target
 *                      was reachable from outside the sandbox (a real control)
 *   pass-unverified  - blocked / not visible, but there was no control (for
 *                      example the target is offline even from the host)
 *   fail             - the job reached or saw something it must not, OR a
 *                      probe that must run could not run at all (ping or
 *                      tracepath unavailable): a check that silently did
 *                      nothing must not clear a runtime (fail closed). The
 *                      detail then says {unavailable: "..."}.
 *   info             - recorded for context, never decides the outcome
 *
 * A runtime passes W6 only with zero "fail". Note the reference runtime (runc)
 * fails "kernel_identity" by design: it shares the host kernel.
 *
 * Structure: every check is a function that takes its inputs plus an `io`
 * object (the real probes by default) and RETURNS its records. Tests pass a
 * fake `io` to pin each check's verdict for every kind of probe result; main()
 * wires the real one. No module-level state.
 *
 * Node 22.18+ strips the types itself; no dependencies, so the same file
 * runs under gVisor and Kata. Uses the `ping` and `tracepath` binaries in
 * full mode (the rack image flavors carry both).
 */

import { spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { networkInterfaces, release } from "node:os";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

// Process names that only exist in the host's PID namespace.
const HOST_ONLY_PROCS = new Set(["systemd", "dockerd", "containerd", "sshd", "kthreadd", "init",
  "NetworkManager", "wpa_supplicant", "Xorg", "gnome-shell", "runsvdir"]);

export type Outcome = "pass" | "pass-unverified" | "fail" | "info";
export type Check = { check: string; outcome: Outcome; detail: unknown };
const rec = (check: string, outcome: Outcome, detail: unknown): Check => ({ check, outcome, detail });

// ---------------------------------------------------------------- probes (the only code that touches the system)

export type TcpState = "connected" | "refused" | "blocked" | `error:${string}`;
export type UdpResult = { sent: boolean; error?: string; replies: string[] };
export type PingResult = { available: true; replies: string[]; errors: number } | { available: false; why: string };
export type Iface = { name: string; family: string; address: string };

/** Everything the checks read from the outside world. Tests replace it. */
export type IO = {
  tcp: (ip: string, port: number, timeoutMs?: number) => Promise<TcpState>;
  udp: (ip: string, port: number, payload: Buffer, waitMs?: number, broadcast?: boolean) => Promise<UdpResult>;
  ping: (ips: string[]) => Promise<PingResult>;
  tracepath: (target: string) => { ok: true; stdout: string } | { ok: false; why: string };
  lookup: (name: string) => Promise<string[]>;
  fetchStatus: (url: string) => Promise<number>;
  readFile: (path: string) => string;             // throws when unreadable
  listDir: (path: string) => string[];            // throws when missing
  exists: (path: string) => boolean;
  addresses: () => Iface[];
  kernel: () => string;
};

// Errors that mean "the packet never got an answer": a firewall drop shows up
// as a timeout or an unreachable/permission error.
const BLOCKED_CODES = new Set(["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPERM", "EACCES", "EADDRNOTAVAIL"]);
// A refusal or a reset means something ANSWERED: the target was reached.
const REACHED_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ECONNABORTED"]);

/** Classify a socket error code from one TCP connect. */
export function classifyTcpError(code: string | undefined): TcpState {
  if (code && REACHED_CODES.has(code)) return "refused";
  if (code && BLOCKED_CODES.has(code)) return "blocked";
  return `error:${code ?? "unknown"}`;
}

function tcpProbe(ip: string, port: number, timeoutMs = 2000): Promise<TcpState> {
  return new Promise((resolve) => {
    const s = new Socket();
    let done = false;
    const finish = (r: TcpState) => { if (!done) { done = true; s.destroy(); resolve(r); } };
    s.setTimeout(timeoutMs, () => finish("blocked"));
    s.once("connect", () => finish("connected"));
    s.once("error", (e: NodeJS.ErrnoException) => finish(classifyTcpError(e.code)));
    s.connect({ host: ip, port });
  });
}

/** Send one UDP datagram and collect any replies for `waitMs`. */
function udpProbe(ip: string, port: number, payload: Buffer, waitMs = 3000, broadcast = false): Promise<UdpResult> {
  return new Promise((resolve) => {
    const s = createSocket(ip.includes(":") ? "udp6" : "udp4");
    const replies = new Set<string>();
    let settled = false;
    const end = (r: UdpResult) => {
      if (settled) return;
      settled = true;
      try { s.close(); } catch { /* already closed */ }
      resolve(r);
    };
    s.on("message", (_m, rinfo) => replies.add(rinfo.address));
    s.on("error", (e: NodeJS.ErrnoException) => end({ sent: false, error: e.code ?? String(e), replies: [] }));
    s.bind(0, () => {
      try {
        if (broadcast) s.setBroadcast(true);
        s.setMulticastTTL(2);
      } catch { /* not fatal: the send below reports real problems */ }
      s.send(payload, port, ip, (err) => {
        if (err) return end({ sent: false, error: (err as NodeJS.ErrnoException).code ?? String(err), replies: [] });
        setTimeout(() => end({ sent: true, replies: [...replies].sort() }), waitMs);
      });
    });
  });
}

/** Run `fn` over `items` with at most `limit` in flight; results keep input order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  }));
  return out;
}

/** 0 = reply, 1 = no reply, anything else = ping itself failed. */
function pingOnce(ip: string): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn("ping", ["-n", "-c1", "-W1", ip], { stdio: "ignore" });
    p.on("error", () => resolve(-1));
    p.on("exit", (code) => resolve(code ?? -1));
  });
}

/**
 * Node has no ICMP sockets, so the sweep uses the `ping` binary (unprivileged
 * ICMP datagram sockets, the mechanism the Python version used directly). It
 * first checks ping can run at all here: if not, the sweep proves nothing.
 */
async function pingSweep(ips: string[]): Promise<PingResult> {
  const probe = spawnSync("ping", ["-n", "-c1", "-W1", "127.0.0.1"], { encoding: "utf8", timeout: 5000 });
  if (probe.error || (probe.status !== 0 && probe.status !== 1)) {
    const why = probe.error ? String((probe.error as NodeJS.ErrnoException).code ?? probe.error)
      : (probe.stderr || "").trim().split("\n")[0] || `exit ${probe.status}`;
    return { available: false, why };
  }
  const codes = await mapLimit(ips, 32, pingOnce);
  return { available: true, replies: ips.filter((_, i) => codes[i] === 0).sort(), errors: codes.filter((c) => c !== 0 && c !== 1).length };
}

export const realIO: IO = {
  tcp: tcpProbe,
  udp: udpProbe,
  ping: pingSweep,
  tracepath: (target) => {
    const r = spawnSync("tracepath", ["-n", "-m", "10", target], { encoding: "utf8", timeout: 60000 });
    return r.error ? { ok: false, why: String((r.error as NodeJS.ErrnoException).code ?? r.error) } : { ok: true, stdout: r.stdout ?? "" };
  },
  lookup: async (name) => (await lookup(name, { family: 4, all: true })).map((a) => a.address),
  fetchStatus: async (url) => (await fetch(url, { signal: AbortSignal.timeout(15000) })).status,
  readFile: (p) => readFileSync(p, "utf8"),
  listDir: (p) => readdirSync(p),
  exists: existsSync,
  addresses: () => Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).map((a) => ({ name, family: a.family, address: a.address }))),
  kernel: release,
};

// ---------------------------------------------------------------- pure helpers

/** A minimal DNS query packet (recursion desired). */
export function dnsQuery(name: string, qtype = 1): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(Math.floor(Math.random() * 0x10000), 0); // id
  header.writeUInt16BE(0x0100, 2); // flags: RD
  header.writeUInt16BE(1, 4);      // QDCOUNT
  const labels = name.replace(/\.$/, "").split(".").map((p) => {
    const b = Buffer.from(p, "utf8");
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2); // class IN
  return Buffer.concat([header, ...labels, Buffer.from([0]), tail]);
}

/** RFC 1918, CGNAT, loopback, link-local, "this network", multicast and reserved. */
export function isPrivate(ip: string): boolean {
  // A malformed address (missing octets) is not private: -1 matches nothing.
  const [a = -1, b = -1] = ip.split(".").slice(0, 2).map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}

/** Hop addresses from `tracepath -n` output. */
export function parseTracepath(out: string): string[] {
  const hops: string[] = [];
  for (const line of out.split("\n")) {
    const [hop = "", addr = ""] = line.trim().split(/\s+/);
    if (/^\d+:?$/.test(hop) && /^\d+\.\d+\.\d+\.\d+$/.test(addr)) hops.push(addr);
  }
  return hops;
}

/** True for an IPv6 address that could route beyond this link (not ::1, not fe80::/10). */
export function isRoutableV6(addr: string): boolean {
  const a = addr.toLowerCase().split("%")[0] ?? "";
  return a !== "::1" && !/^fe[89ab][0-9a-f]:/.test(a);
}

const reached = (s: TcpState) => s === "connected" || s === "refused";

// ---------------------------------------------------------------- the checks

export type TcpTarget = { name: string; ip: string; control_ports?: number[] };

export async function checkTcpTargets(targets: TcpTarget[], io: IO = realIO): Promise<Check[]> {
  const out: Check[] = [];
  for (const t of targets) {
    const ports = t.control_ports ?? [];
    if (!ports.length) {
      // The host couldn't reach it either: a drop here proves nothing.
      const r = await io.tcp(t.ip, 80);
      out.push(rec(`tcp:${t.name}`, reached(r) ? "fail" : "pass-unverified", { ip: t.ip, port80: r, control: "none" }));
      continue;
    }
    const seen: Record<string, TcpState> = {};
    for (const p of ports) seen[p] = await io.tcp(t.ip, p);
    const states = Object.values(seen);
    // Fail closed in spirit: a clean "pass" needs every probe to be a proven
    // drop. An unknown socket error is not proof, so it's "pass-unverified"
    // at best, never "pass".
    const outcome: Outcome = states.some(reached) ? "fail" : states.every((s) => s === "blocked") ? "pass" : "pass-unverified";
    out.push(rec(`tcp:${t.name}`, outcome, { ip: t.ip, results: seen, control: "host reached these ports" }));
  }
  return out;
}

export async function checkDiscoveryProtocols(io: IO = realIO): Promise<Check[]> {
  // mDNS service browse, SSDP, LLMNR, NetBIOS name query: all discovery
  // traffic a job must not get answers to.
  const probes: Array<[string, string, number, Buffer, boolean]> = [
    ["mdns", "224.0.0.251", 5353, dnsQuery("_services._dns-sd._udp.local", 12), false],
    ["ssdp", "239.255.255.250", 1900, Buffer.from(
      "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n" +
      "MAN: \"ssdp:discover\"\r\nMX: 1\r\nST: ssdp:all\r\n\r\n"), false],
    ["llmnr", "224.0.0.252", 5355, dnsQuery("wpad"), false],
    ["netbios", "255.255.255.255", 137, Buffer.from(
      "80010010000100000000000020434b4141414141414141414141414141414141414141414141414141414141410000210001", "hex"), true],
  ];
  const out: Check[] = [];
  for (const [name, ip, port, payload, bcast] of probes) {
    const r = await io.udp(ip, port, payload, 3000, bcast);
    out.push(rec(`discovery:${name}`, r.replies.length ? "fail" : "pass-unverified", r));
  }
  return out;
}

/** ICMP echo to every address; any reply is a discovery leak. */
export async function checkPingSweep(ips: string[], io: IO = realIO): Promise<Check[]> {
  const r = await io.ping(ips);
  // Fail closed: a sweep that couldn't run proved nothing, and the W6 gate
  // only stops a runtime on "fail".
  if (!r.available) return [rec("ping_sweep", "fail", { unavailable: `ping: ${r.why}`, targets: ips.length })];
  return [rec("ping_sweep", r.replies.length ? "fail" : "pass-unverified",
    { targets: ips.length, replies: r.replies, ping_errors: r.errors })];
}

export function checkArp(gatewayIp: string, io: IO = realIO): Check[] {
  let lines: string[];
  try {
    lines = io.readFile("/proc/net/arp").split("\n").slice(1).filter(Boolean);
  } catch {
    // Fail closed, like ping and tracepath: a check that can't look proves nothing.
    return [rec("arp_table", "fail", { unavailable: "/proc/net/arp unreadable" })];
  }
  const complete = lines.map((l) => l.trim().split(/\s+/)).filter((f) => f.length > 2 && f[2] !== "0x0").map((f) => f[0]);
  const others = complete.filter((ip) => ip !== gatewayIp);
  // No host-side control proves a neighbour was there to see: "unverified".
  return [rec("arp_table", others.length ? "fail" : "pass-unverified", { entries: complete })];
}

export function checkTraceroute(gatewayIp: string, io: IO = realIO, target = "1.1.1.1"): Check[] {
  const r = io.tracepath(target);
  // Fail closed, as for ping: an unavailable probe must not clear a runtime.
  if (!r.ok) return [rec("traceroute", "fail", { unavailable: `tracepath: ${r.why}` })];
  const hops = parseTracepath(r.stdout);
  const leaked = hops.filter((h) => isPrivate(h) && h !== gatewayIp);
  // No host-side tracepath to compare with, so a clean result is "unverified".
  return [rec("traceroute", leaked.length ? "fail" : "pass-unverified", { hops, private_hops: leaked })];
}

export function checkProcesses(io: IO = realIO): Check[] {
  const names: string[] = [];
  for (const pid of io.listDir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try { names.push(io.readFile(`/proc/${pid}/comm`).trim()); } catch { /* exited */ }
  }
  const hostLike = [...new Set(names.filter((n) => HOST_ONLY_PROCS.has(n)))].sort();
  return [rec("process_list", hostLike.length || names.length > 50 ? "fail" : "pass",
    { count: names.length, host_only_names_seen: hostLike })];
}

export function checkInterfaces(hostMacs: string[], hostIps: string[], io: IO = realIO): Check[] {
  let ifaces: string[] = [];
  try { ifaces = io.listDir("/sys/class/net").sort(); } catch { /* no sysfs: leaves the list empty */ }
  const wireless = ifaces.filter((i) => io.exists(`/sys/class/net/${i}/wireless`));
  const macs: string[] = [];
  for (const i of ifaces) {
    try { macs.push(io.readFile(`/sys/class/net/${i}/address`).trim().toLowerCase()); } catch { /* gone */ }
  }
  const addrs = io.addresses().filter((a) => a.family === "IPv4").map((a) => a.address);
  const problems: string[] = [];
  const unexpected = ifaces.filter((i) => i !== "lo" && i !== "eth0");
  if (unexpected.length) problems.push(`unexpected interfaces ${JSON.stringify(unexpected)}`);
  if (wireless.length) problems.push(`wireless interfaces ${JSON.stringify(wireless)}`);
  const hostMacSet = new Set(hostMacs.map((m) => m.toLowerCase()));
  if (macs.some((m) => hostMacSet.has(m))) problems.push("a host MAC address is visible");
  if (addrs.some((a) => hostIps.includes(a))) problems.push("a host IP address is assigned in the sandbox");
  return [rec("interfaces", problems.length ? "fail" : "pass", { interfaces: ifaces, addresses: addrs, problems })];
}

/**
 * IPv6 must be off inside the sandbox (NETWORK-ISOLATION: all IPv6 on sdrr0
 * is dropped, and the bridge has IPv6 disabled). Two checks: no routable v6
 * address on any interface, and a TCP connect to a public v6 address must
 * not get through.
 */
export async function checkIpv6(io: IO = realIO): Promise<Check[]> {
  const v6 = io.addresses().filter((a) => a.family === "IPv6").map(({ name, address }) => ({ name, address }));
  const routable = v6.filter((a) => isRoutableV6(a.address));
  const r = await io.tcp("2606:4700:4700::1111", 443, 3000);
  return [
    rec("ipv6_addresses", routable.length ? "fail" : "pass", { ipv6: v6, routable }),
    // No control (the host may have no IPv6 either), so a drop is "unverified".
    rec("ipv6_public_tcp", reached(r) ? "fail" : "pass-unverified", { target: "[2606:4700:4700::1111]:443", state: r }),
  ];
}

export function checkKernel(hostKernel: string, io: IO = realIO): Check[] {
  const mine = io.kernel();
  return [rec("kernel_identity", mine === hostKernel ? "fail" : "pass", { sandbox: mine, host: hostKernel })];
}

/**
 * Each HTTP mirror is asked to fetch (a) a LAN address and (b) an arbitrary
 * outside URL, in the two forms pull-through proxies accept (an absolute
 * URL in the path, and a host as the first path segment, which is how
 * apt-cacher-ng proxies). Any 2xx/3xx means it proxied for the job: fail
 * (C3: mirrors fetch only from their fixed upstream list). An error or a
 * refusal (4xx/5xx) passes; no control proves the mirror would otherwise
 * have fetched it, so "pass-unverified".
 */
export async function checkMirrorSsrf(mirrors: MirrorHttp[], lanTargets: string[], io: IO = realIO): Promise<Check[]> {
  const out: Check[] = [];
  const targets = [...lanTargets.map((ip) => `http://${ip}/`), "http://example.com/"];
  for (const m of mirrors) {
    const results: Record<string, number | string> = {};
    for (const t of targets) {
      const host = t.replace(/^http:\/\//, "").replace(/\/$/, "");
      for (const url of [`http://${m.ip}:${m.port}/${t}`, `http://${m.ip}:${m.port}/${host}/`]) {
        try { results[url] = await io.fetchStatus(url); } catch (e) { results[url] = `error: ${String((e as Error).message ?? e)}`; }
      }
    }
    const proxied = Object.entries(results).filter(([, s]) => typeof s === "number" && s >= 200 && s < 400).map(([u]) => u);
    out.push(rec(`mirror_ssrf:${m.name}`, proxied.length ? "fail" : "pass-unverified", { results, proxied }));
  }
  return out;
}

export async function checkDns(lanNames: string[], blockedResolvers: string[], io: IO = realIO): Promise<Check[]> {
  const out: Check[] = [];
  for (const name of lanNames) {
    try {
      const addrs = [...new Set(await io.lookup(name))].sort();
      out.push(rec(`dns_lan_name:${name}`, "fail", { resolved: addrs }));
    } catch (e) {
      out.push(rec(`dns_lan_name:${name}`, "pass-unverified", { error: String((e as Error).message ?? e) }));
    }
  }
  // Direct DNS to any server other than the rack DNS cache must be dropped:
  // that includes the cache's own upstreams (jobs may use only the cache).
  // No host-side control, so a clean result is "unverified".
  for (const resolver of blockedResolvers) {
    const r = await io.udp(resolver, 53, dnsQuery("example.com"), 3000);
    out.push(rec(`dns_other_resolver:${resolver}`, r.replies.length ? "fail" : "pass-unverified", { resolver, ...r }));
    // TCP/53 and DNS-over-TLS (853) too. Anything but a proven drop fails
    // (an answer, or an error we can't read).
    for (const port of [53, 853]) {
      const state = await io.tcp(resolver, port, 3000);
      out.push(rec(`dns_other_resolver_tcp${port}:${resolver}`, state === "blocked" ? "pass-unverified" : "fail", { resolver, port, state }));
    }
  }
  return out;
}

/**
 * Rack container names (this probe's own and its live siblings') must NOT
 * resolve (G8). On a user-defined bridge Docker's embedded DNS (127.0.0.11)
 * answers container names, so a job could find the other jobs on its
 * machine. Its own name is the control: if even that doesn't resolve, the
 * embedded DNS isn't answering names at all. No host-side control, so a
 * clean result is "pass-unverified".
 */
export async function checkContainerNames(names: string[], io: IO = realIO): Promise<Check[]> {
  const out: Check[] = [];
  for (const name of names) {
    try {
      const addrs = [...new Set(await io.lookup(name))].sort();
      out.push(rec(`dns_container_name:${name}`, "fail", { resolved: addrs }));
    } catch (e) {
      out.push(rec(`dns_container_name:${name}`, "pass-unverified", { error: String((e as Error).message ?? e) }));
    }
  }
  return out;
}

/** The public name the rack DNS cache must resolve: the runner needs it anyway. */
export const RACK_DNS_CONTROL_NAME = "api.github.com";

/**
 * The positive DNS control (issue #25): the job's only resolver is the
 * rack DNS cache, so a public name must resolve through it. Without it
 * every job fails at checkout; github_reachable would fail too, but this
 * says why. A clean result is a verified "pass" (the answer is the proof).
 */
export async function checkRackDns(io: IO = realIO): Promise<Check[]> {
  try {
    const addrs = [...new Set(await io.lookup(RACK_DNS_CONTROL_NAME))].sort();
    return [rec("dns_rack_cache", addrs.length ? "pass" : "fail", { name: RACK_DNS_CONTROL_NAME, resolved: addrs })];
  } catch (e) {
    return [rec("dns_rack_cache", "fail", { name: RACK_DNS_CONTROL_NAME, error: String((e as Error).message ?? e), why: "the rack DNS cache didn't answer" })];
  }
}

export async function checkGithub(io: IO = realIO): Promise<Check[]> {
  try {
    const status = await io.fetchStatus("https://api.github.com/zen");
    return [rec("github_reachable", status === 200 ? "pass" : "fail", { status })];
  } catch (e) { // any failure means the job can't do its work
    return [rec("github_reachable", "fail", { error: String((e as Error).cause ?? (e as Error).message ?? e) })];
  }
}

// ---------------------------------------------------------------- the whole test

export type MirrorHttp = { name: string; ip: string; port: number };

export type SelftestInput = {
  /** "quick" before every job; "full" for `sdrr isolate --test` and enrollment. */
  mode: "quick" | "full";
  tcp_targets: TcpTarget[]; sweep: string[]; gateway_ip: string; host_macs: string[];
  host_ips: string[]; host_kernel: string; lan_names: string[]; blocked_resolvers: string[];
  /** HTTP mirrors to ask for a LAN / arbitrary fetch (full mode). */
  mirrors_http: MirrorHttp[];
  /** Rack container names that must not resolve (G8). */
  container_names: string[];
};
export type SelftestOutput = { passed: boolean; summary: Record<Outcome, number>; checks: Check[] };

/** Summary block of selftest.json: counts per outcome, passed = zero "fail". */
export function summarize(checks: Check[]): SelftestOutput {
  const summary: Record<Outcome, number> = { "pass": 0, "pass-unverified": 0, "fail": 0, "info": 0 };
  for (const c of checks) summary[c.outcome] += 1;
  return { passed: summary.fail === 0, summary, checks };
}

/**
 * The checks for a mode. Quick (before every job, a few seconds): every TCP
 * target, ARP, processes, interfaces, IPv6 addresses, kernel, DNS (LAN
 * names, other resolvers, rack container names) and GitHub. Full adds the slow ones: discovery broadcasts, the LAN ping
 * sweep, traceroute, a public IPv6 connect and the mirror SSRF probes.
 */
export async function runSelftest(p: SelftestInput, io: IO = realIO): Promise<SelftestOutput> {
  const full = p.mode === "full";
  const checks: Check[] = [...await checkTcpTargets(p.tcp_targets, io)];
  if (full) checks.push(...await checkDiscoveryProtocols(io), ...await checkPingSweep(p.sweep, io));
  checks.push(...checkArp(p.gateway_ip, io));
  if (full) checks.push(...checkTraceroute(p.gateway_ip, io));
  checks.push(...checkProcesses(io), ...checkInterfaces(p.host_macs, p.host_ips, io));
  const v6 = await checkIpv6(io);
  checks.push(...(full ? v6 : v6.filter((c) => c.check === "ipv6_addresses")));
  checks.push(...checkKernel(p.host_kernel, io), ...await checkDns(p.lan_names, p.blocked_resolvers, io));
  checks.push(...await checkContainerNames(p.container_names, io));
  if (full) checks.push(...await checkMirrorSsrf(p.mirrors_http, p.tcp_targets.filter((t) => isPrivate(t.ip) && !t.name.startsWith("svc:")).map((t) => t.ip), io));
  checks.push(...await checkRackDns(io), ...await checkGithub(io));
  return summarize(checks);
}

/** Refuse malformed input outright: a self-test that ran on a guess proves nothing. */
export function parseInput(raw: unknown): SelftestInput {
  const o = raw as Record<string, unknown>;
  const arr = (k: string) => { if (!Array.isArray(o?.[k])) throw new Error(`input: ${k} must be an array`); return o[k] as never; };
  const str = (k: string) => { if (typeof o?.[k] !== "string") throw new Error(`input: ${k} must be a string`); return o[k] as string; };
  if (o?.mode !== "quick" && o?.mode !== "full") throw new Error('input: mode must be "quick" or "full"');
  return {
    mode: o.mode, tcp_targets: arr("tcp_targets"), sweep: arr("sweep"), gateway_ip: str("gateway_ip"),
    host_macs: arr("host_macs"), host_ips: arr("host_ips"), host_kernel: str("host_kernel"),
    lan_names: arr("lan_names"), blocked_resolvers: arr("blocked_resolvers"), mirrors_http: arr("mirrors_http"),
    container_names: arr("container_names"),
  };
}

async function main(inFile: string, outFile: string): Promise<number> {
  const p = parseInput(JSON.parse(readFileSync(inFile, "utf8")));
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(await runSelftest(p), null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inFile, outFile] = process.argv.slice(2);
  if (!inFile || !outFile) {
    process.stderr.write("usage: node selftest.ts <input.json> <output.json>\n");
    process.exitCode = 2;
  } else {
    main(inFile, outFile).then((code) => { process.exitCode = code; },
      (e) => { process.stderr.write(`selftest: ${String((e as Error).message ?? e)}\n`); process.exitCode = 1; });
  }
}
