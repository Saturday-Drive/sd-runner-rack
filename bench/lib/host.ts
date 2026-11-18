/**
 * Host-side facts: the hardware profile and live metric sampling.
 *
 * Everything here reads /proc, /sys and a few standard commands. Nothing here
 * changes the machine, except dropPageCache() (root only, used for C0 runs).
 *
 * The parsing functions take text in and return values out, so they are
 * tested without touching the machine (bench/tests/host.test.ts).
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import os from "node:os";
import { join } from "node:path";
import { pyJsonDumps, pyRound, read, run } from "./util.ts";

// x86-64 micro-architecture levels, from the CPU flags the kernel reports.
const X86_LEVELS: Array<[string, string[]]> = [
  ["v2", ["cx16", "lahf_lm", "popcnt", "sse4_1", "sse4_2", "ssse3"]],
  ["v3", ["avx", "avx2", "bmi1", "bmi2", "f16c", "fma", "abm", "movbe", "xsave"]],
  ["v4", ["avx512f", "avx512bw", "avx512cd", "avx512dq", "avx512vl"]],
];

/** Highest x86-64 level whose required flags are all present ('v1' minimum). Levels are cumulative. */
export function x86Level(flags: Set<string>): string {
  let level = "v1";
  for (const [name, need] of X86_LEVELS) {
    if (need.every((f) => flags.has(f))) level = name;
    else break;
  }
  return level;
}

/** `lscpu` output -> {key: value}. */
export function parseLscpu(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i >= 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

export function cpuInfo(lscpuText = run(["lscpu"]), machine = os.machine(), threads = os.cpus().length) {
  const l = parseLscpu(lscpuText);
  const flags = new Set((l["Flags"] ?? "").split(/\s+/).filter(Boolean));
  return {
    model: l["Model name"] ?? (os.cpus()[0]?.model || "unknown"),
    arch: machine,
    threads,
    threads_per_core: parseInt(l["Thread(s) per core"] ?? "1", 10) || 1,
    max_mhz: l["CPU max MHz"] ?? "",
    x86_level: machine === "x86_64" ? x86Level(flags) : "n/a",
    virtualization: flags.has("vmx") || flags.has("svm"),
  };
}

/** /proc/meminfo text -> {Key: kB}. */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const m = /^(\w+):\s+(\d+)/.exec(line);
    if (m) out[m[1]] = parseInt(m[2], 10); // kB
  }
  return out;
}

export function meminfo(): Record<string, number> {
  return parseMeminfo(read("/proc/meminfo"));
}

type BlockNode = { name: string; type?: string; rota?: unknown; model?: string | null; tran?: string | null; children?: BlockNode[] };

/** The deepest "disk" in `lsblk -J -s` output -> {model, transport, kind}. */
export function diskFromLsblk(json: string): { model?: string; transport?: string | null; kind: string } {
  try {
    const tree = JSON.parse(json || "{}") as { blockdevices?: BlockNode[] };
    // -s lists the device and its parents; the disk is the deepest "disk".
    const all: BlockNode[] = [];
    const walk = (ns: BlockNode[]) => { for (const n of ns) { all.push(n); walk(n.children ?? []); } };
    walk(tree.blockdevices ?? []);
    const disks = all.filter((n) => n.type === "disk");
    if (disks.length) {
      const d = disks[disks.length - 1];
      const rota = d.rota === true || d.rota === "1" || d.rota === 1;
      const kind = rota ? "hdd" : (d.tran === "nvme" || d.name.startsWith("nvme")) ? "nvme" : "ssd";
      return { model: (d.model ?? "").trim(), transport: d.tran ?? null, kind };
    }
  } catch {
    // unparseable lsblk output: kind stays unknown
  }
  return { kind: "unknown" };
}

/** The block device behind `path`: model, transport, rotational or not. */
export function diskInfo(path: string): Record<string, unknown> {
  const src = run(["findmnt", "-n", "-o", "SOURCE,FSTYPE", "--target", path]).split(/\s+/).filter(Boolean);
  const info: Record<string, unknown> = { path, source: src[0] ?? "", fstype: src[1] ?? "" };
  const d = diskFromLsblk(run(["lsblk", "-J", "-s", "-o", "NAME,TYPE,ROTA,MODEL,TRAN", String(info.source)]));
  return { ...info, ...d };
}

/** `ip -j -4 route show default` (+ `ip -j -4 addr show dev X`) -> [dev, gateway, source]. */
export function parseDefaultRoute(routesJson: string, addrJson: (dev: string) => string): [string | null, string | null, string | null] {
  try {
    const routes = JSON.parse(routesJson || "[]");
    if (routes.length) {
      const r = routes[0];
      const dev = r.dev ?? null;
      let src = r.prefsrc ?? null;
      if (!src && dev) {
        const addrs = JSON.parse(addrJson(dev) || "[]");
        src = addrs.length ? addrs[0].addr_info[0].local : null;
      }
      return [dev, r.gateway ?? null, src];
    }
  } catch {
    // fall through
  }
  return [null, null, null];
}

/** (interface, gateway IP, source IP) of the default IPv4 route. */
export function defaultRoute(): [string | null, string | null, string | null] {
  return parseDefaultRoute(run(["ip", "-j", "-4", "route", "show", "default"]),
    (dev) => run(["ip", "-j", "-4", "addr", "show", "dev", dev]));
}

export function ifacePrefix(dev: string, ip: string): number {
  try {
    for (const a of JSON.parse(run(["ip", "-j", "-4", "addr", "show", "dev", dev]) || "[]")[0].addr_info) {
      if (a.local === ip) return a.prefixlen;
    }
  } catch {
    // fall through
  }
  return 24;
}

/** Link type and speed. Wi-Fi speed from `iw dev X link`, Ethernet from sysfs. */
export function linkInfo(dev: string | null): Record<string, unknown> {
  if (!dev) return { type: "unknown" };
  const wireless = existsSync(`/sys/class/net/${dev}/wireless`);
  const info: Record<string, unknown> = { iface: dev, type: wireless ? "wifi" : "ethernet" };
  if (wireless) {
    info.link_mbps = parseIwBitrate(run(["iw", "dev", dev, "link"]));
  } else {
    info.link_mbps = parseSysSpeed(read(`/sys/class/net/${dev}/speed`));
  }
  return info;
}

export function parseIwBitrate(text: string): number | null {
  const m = /tx bitrate:\s*([\d.]+)/.exec(text);
  return m ? parseFloat(m[1]) : null;
}

/** /sys/class/net/X/speed: Mbit/s, or -1 / empty when unknown. */
export function parseSysSpeed(text: string): number | null {
  return /^-?\d+$/.test(text) && parseInt(text, 10) > 0 ? parseFloat(text) : null;
}

/** Rough download throughput from GitHub (codeload archive), in Mbit/s. */
export async function githubDownloadMbps(url: string, maxBytes = 50 * 1024 * 1024): Promise<number | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30_000);
  try {
    const t0 = performance.now();
    let got = 0;
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    while (got < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
    }
    ac.abort(); // stop the download once we have enough
    return pyRound((got * 8) / 1e6 / ((performance.now() - t0) / 1000), 1);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** One fio JSON result -> the numbers worth keeping, or null. */
export function fioNumbers(json: string): Record<string, number> | null {
  try {
    const job = JSON.parse(json).jobs[0];
    return {
      read_iops: pyRound(job.read.iops), write_iops: pyRound(job.write.iops),
      read_mbps: pyRound(job.read.bw / 1024, 1), write_mbps: pyRound(job.write.bw / 1024, 1),
    };
  } catch {
    return null;
  }
}

/** 30 s 4k random read/write + sequential write/read on the host, if fio exists. */
export function fioBaseline(directory: string): Record<string, unknown> | null {
  if (!run(["sh", "-c", "command -v fio"]).trim()) return null;
  const out: Record<string, unknown> = {};
  for (const [name, rw, bs] of [["randrw_4k", "randrw", "4k"], ["seqwrite_1m", "write", "1m"], ["seqread_1m", "read", "1m"]]) {
    const res = run(["fio", `--name=${name}`, `--directory=${directory}`, "--size=1G", `--rw=${rw}`,
      `--bs=${bs}`, "--ioengine=psync", "--runtime=30", "--time_based", "--end_fsync=1",
      "--output-format=json"], 120_000);
    out[name] = fioNumbers(res);
  }
  for (const f of readdirSync(directory)) {
    if (["randrw_4k", "seqwrite_1m", "seqread_1m"].some((p) => f.startsWith(p))) unlinkSync(join(directory, f));
  }
  return out;
}

export function toolVersion(cmd: string[]): string | null {
  const lines = run(cmd).trim().split("\n").filter(Boolean);
  return lines.length ? lines[0] : null;
}

/** /etc/os-release text -> {KEY: value}. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(/^(\w+)="?([^"\n]*)"?$/gm)) out[m[1]] = m[2];
  return out;
}

/** True when any AC/ADP power supply says online; null when unknown (Python: `any(...) or None`). */
export function onAc(base = "/sys/class/power_supply"): boolean | null {
  let names: string[] = [];
  try { names = readdirSync(base); } catch { names = []; }
  const on = names.filter((p) => /^(AC|ADP)/i.test(p)).some((p) => read(`${base}/${p}/online`) === "1");
  return on || null;
}

/** The hardware profile recorded with every result (TEST-PLAN-M2 step 0). */
export async function collectProfile(workdir: string, githubUrl: string, withFio = true): Promise<Record<string, any>> {
  const mem = meminfo();
  const [dev] = defaultRoute();
  const osRel = parseOsRelease(read("/etc/os-release"));
  const profile: Record<string, any> = {
    hostname: os.hostname(),
    cpu: cpuInfo(),
    ram_gib: pyRound((mem.MemTotal ?? 0) / 1024 / 1024, 1),
    swap_gib: pyRound((mem.SwapTotal ?? 0) / 1024 / 1024, 1),
    disk: diskInfo(workdir),
    net: { ...linkInfo(dev), github_download_mbps: await githubDownloadMbps(githubUrl) },
    software: {
      kernel: os.release(),
      os: osRel.PRETTY_NAME ?? null,
      docker: toolVersion(["docker", "version", "--format", "{{.Server.Version}}"]),
      runsc: toolVersion(["runsc", "--version"]),
      kata: toolVersion(["kata-runtime", "--version"]),
    },
    power: {
      on_ac: onAc(),
      governor: read("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor") || null,
    },
  };
  if (withFio) profile.disk.fio_host = fioBaseline(workdir);
  profile.profile_id = profileId(profile);
  return profile;
}

/**
 * Short stable id from hardware fields only (software and speed tests excluded).
 * Byte-compatible with the Python harness: sha256 of
 * json.dumps(key, sort_keys=True), first 12 hex digits. Results from before
 * and after the port group under the same id.
 */
export function profileId(profile: Record<string, any>): string {
  const key = {
    cpu: profile.cpu.model, threads: profile.cpu.threads,
    ram_gib: pyRound(profile.ram_gib), disk: profile.disk?.model ?? null,
    disk_kind: profile.disk?.kind ?? null, net: profile.net?.type ?? null,
  };
  return createHash("sha256").update(pyJsonDumps(key)).digest("hex").slice(0, 12);
}

// ---------------------------------------------------------------- isolation targets

/** Live neighbours from `ip -j -4 neigh show dev X`. */
export function parseNeighbors(json: string): string[] {
  try {
    return (JSON.parse(json || "[]") as Array<{ dst: string; state?: string[] }>)
      .filter((n) => (n.state ?? []).some((s) => ["REACHABLE", "STALE", "DELAY"].includes(s)))
      .map((n) => n.dst);
  } catch {
    return [];
  }
}

/**
 * LAN addresses the self-test must NOT reach: the router, this host's LAN IP,
 * configured hosts, and a few live neighbours already in the host's ARP table
 * (read from the table; nothing is swept to find them).
 */
export function lanTargets(extraHosts: string[], maxNeighbors = 5): { targets: Array<[string, string]>; dev: string | null; gw: string | null; src: string | null } {
  const [dev, gw, src] = defaultRoute();
  const targets: Array<[string, string]> = [];
  if (gw) targets.push(["router", gw]);
  if (src) targets.push(["host_lan_ip", src]);
  for (const h of extraHosts) targets.push([`lan_host:${h}`, h]);
  for (const ip of parseNeighbors(run(["ip", "-j", "-4", "neigh", "show", "dev", dev ?? ""])).slice(0, maxNeighbors)) {
    if (!targets.some((t) => t[1] === ip)) targets.push([`neighbor:${ip}`, ip]);
  }
  return { targets, dev, gw, src };
}

/** One TCP connect: true when something answered (connected OR refused/reset). */
export function tcpAnswers(ip: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new Socket();
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", (e: NodeJS.ErrnoException) => done(e.code === "ECONNREFUSED" || e.code === "ECONNRESET"));
    s.connect(port, ip);
  });
}

/**
 * Ports on `ip` that answer (connect or refuse) FROM THE HOST: the control
 * that proves a timeout inside the sandbox is the firewall, not a dead host.
 * Sequential and stops after `want` hits, to stay gentle.
 */
export async function hostControlPorts(ip: string, ports = [22, 53, 80, 443, 139, 445, 8080, 5000, 2375],
  timeoutMs = 1000, want = 4, probe = tcpAnswers): Promise<number[]> {
  const good: number[] = [];
  for (const p of ports) {
    if (await probe(ip, p, timeoutMs)) good.push(p);
    if (good.length >= want) break;
  }
  return good;
}

const ipToInt = (ip: string) => ip.split(".").reduce((a, o) => a * 256 + parseInt(o, 10), 0);
const intToIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join(".");

/** Addresses for the ping sweep: the host's subnet, capped at a /24 (Python ipaddress .hosts()). */
export function sweepList(srcIp: string | null, prefix: number): string[] {
  if (!srcIp) return [];
  const p = Math.max(prefix, 24);
  const size = 2 ** (32 - p);
  const net = Math.floor(ipToInt(srcIp) / size) * size;
  if (p === 32) return [intToIp(net)];
  if (p === 31) return [intToIp(net), intToIp(net + 1)];
  const out: string[] = [];
  for (let i = 1; i < size - 1; i++) out.push(intToIp(net + i));
  return out;
}

export function hostMacs(base = "/sys/class/net"): string[] {
  const macs: string[] = [];
  for (const i of readdirSync(base)) {
    const m = read(`${base}/${i}/address`);
    if (m && m !== "00:00:00:00:00:00") macs.push(m);
  }
  return macs;
}

/** Non-loopback IPv4 addresses from `ip -j -4 addr`. */
export function parseHostIps(json: string): string[] {
  try {
    return (JSON.parse(json || "[]") as Array<{ addr_info?: Array<{ local: string }> }>)
      .flatMap((i) => (i.addr_info ?? []).map((a) => a.local)).filter((ip) => !ip.startsWith("127."));
  } catch {
    return [];
  }
}

export function hostIps(): string[] {
  return parseHostIps(run(["ip", "-j", "-4", "addr"]));
}

// ---------------------------------------------------------------- page cache

/** C0 'cold' runs start with an empty page cache. Root only; returns success. */
export function dropPageCache(): boolean {
  try {
    run(["sync"]);
    writeFileSync("/proc/sys/vm/drop_caches", "3\n");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- live sampling

/** /proc/<pid>/cgroup text -> the cgroup v2 directory, if it exists. */
export function cgroupDirFromProc(text: string, root = "/sys/fs/cgroup"): string | null {
  for (const l of text.split("\n")) {
    if (l.startsWith("0::")) {
      const path = root + l.slice(3);
      try { return statSync(path).isDirectory() ? path : null; } catch { return null; }
    }
  }
  return null;
}

export function cgroupDirForPid(pid: string): string | null {
  return cgroupDirFromProc(read(`/proc/${pid}/cgroup`));
}

/** "key value" lines (cpu.stat) -> {key: int}. */
export function parseKv(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split("\n")) {
    const parts = line.split(/\s+/).filter(Boolean);
    if (parts.length === 2 && /^\d+$/.test(parts[1])) out[parts[0]] = parseInt(parts[1], 10);
  }
  return out;
}

/** io.stat text -> [read bytes, written bytes], summed over devices. */
export function parseIoStat(text: string): [number, number] {
  let rbytes = 0, wbytes = 0;
  for (const line of text.split("\n")) {
    for (const field of line.split(/\s+/).filter(Boolean).slice(1)) {
      const [k, v] = field.split("=");
      if (k === "rbytes") rbytes += parseInt(v, 10);
      else if (k === "wbytes") wbytes += parseInt(v, 10);
    }
  }
  return [rbytes, wbytes];
}

export function throttleCount(base = "/sys/devices/system/cpu"): number {
  let total = 0;
  let entries: string[] = [];
  try { entries = readdirSync(base); } catch { return 0; }
  for (const c of entries) {
    for (const name of ["core_throttle_count", "package_throttle_count"]) {
      const v = read(`${base}/${c}/thermal_throttle/${name}`);
      if (/^\d+$/.test(v)) total += parseInt(v, 10);
    }
  }
  return total;
}

export function maxTempC(base = "/sys/class/thermal"): number | null {
  const temps: number[] = [];
  let zones: string[] = [];
  try { zones = readdirSync(base); } catch { return null; }
  for (const z of zones) {
    const v = read(`${base}/${z}/temp`);
    if (/^-?\d+$/.test(v)) temps.push(parseInt(v, 10) / 1000);
  }
  return temps.length ? Math.max(...temps) : null;
}

export function netBytes(dev: string | null): [number, number] {
  if (!dev) return [0, 0];
  const rx = read(`/sys/class/net/${dev}/statistics/rx_bytes`, "0");
  const tx = read(`/sys/class/net/${dev}/statistics/tx_bytes`, "0");
  return [parseInt(rx || "0", 10) || 0, parseInt(tx || "0", 10) || 0];
}

/**
 * Samples one container's cgroup and host-wide counters once a second, on a
 * timer while the container runs (Python used a thread; Node's event loop
 * does the same while `docker wait` runs as an async child process).
 *
 * Two memory figures are kept on purpose:
 *   - mem_peak_mib: the container cgroup's peak (memory.peak), which for Kata
 *     may miss the VM's own overhead;
 *   - host_mem_delta_peak_mib: the largest drop in the host's MemAvailable
 *     since the run started. It's runtime-agnostic, so it's the fair one to
 *     compare runc, gVisor and Kata (other activity on the host adds noise).
 */
export class Sampler {
  netDev: string | null;
  cgroup: string | null = null;
  memPeak = 0;
  cpu: Record<string, number> = {};
  io: [number, number] = [0, 0];
  maxTemp: number | null = null;
  memAvailStart: number;
  memAvailMin: number;
  throttleStart: number;
  netStart: [number, number];
  timer: NodeJS.Timeout | null = null;

  constructor(netDev: string | null) {
    this.netDev = netDev;
    this.memAvailStart = meminfo().MemAvailable ?? 0;
    this.memAvailMin = this.memAvailStart;
    this.throttleStart = throttleCount();
    this.netStart = netBytes(netDev);
  }

  attach(cgroupDir: string | null): void {
    this.cgroup = cgroupDir;
  }

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), 1000);
  }

  sample(): void {
    const avail = meminfo().MemAvailable ?? 0;
    this.memAvailMin = Math.min(this.memAvailMin, avail);
    const t = maxTempC();
    if (t !== null) this.maxTemp = this.maxTemp === null ? t : Math.max(this.maxTemp, t);
    const cg = this.cgroup;
    if (cg && existsSync(cg)) {
      const peak = read(`${cg}/memory.peak`) || read(`${cg}/memory.current`);
      if (/^\d+$/.test(peak)) this.memPeak = Math.max(this.memPeak, parseInt(peak, 10));
      const cpu = parseKv(read(`${cg}/cpu.stat`));
      if (Object.keys(cpu).length) this.cpu = cpu;
      const io = read(`${cg}/io.stat`);
      if (io) this.io = parseIoStat(io);
    }
  }

  /** Stop sampling and return the metrics (same names as every earlier result). */
  finish(): Record<string, unknown> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const [rx, tx] = netBytes(this.netDev);
    const hasCpu = Object.keys(this.cpu).length > 0;
    return {
      cgroup_found: this.cgroup !== null,
      mem_peak_mib: this.memPeak ? pyRound(this.memPeak / 1024 / 1024, 1) : null,
      host_mem_delta_peak_mib: pyRound((this.memAvailStart - this.memAvailMin) / 1024, 1),
      cpu_user_s: hasCpu ? pyRound((this.cpu.user_usec ?? 0) / 1e6, 2) : null,
      cpu_sys_s: hasCpu ? pyRound((this.cpu.system_usec ?? 0) / 1e6, 2) : null,
      disk_read_mib: pyRound(this.io[0] / 1024 / 1024, 1),
      disk_write_mib: pyRound(this.io[1] / 1024 / 1024, 1),
      net_in_mib: pyRound((rx - this.netStart[0]) / 1024 / 1024, 1),
      net_out_mib: pyRound((tx - this.netStart[1]) / 1024 / 1024, 1),
      throttle_events: throttleCount() - this.throttleStart,
      max_temp_c: this.maxTemp,
    };
  }
}
