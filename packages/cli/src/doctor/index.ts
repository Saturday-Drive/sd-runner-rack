/**
 * `sdrr doctor`: can this machine host a runner? (docs/HARDWARE.md, INSTALL
 * "2. Check the machine").
 *
 * It only reads. Hard requirements fail (exit 1): a 64-bit CPU, a supported
 * OS that still gets security updates (v1: Ubuntu 24.04 / 26.04), 60 GB free,
 * 4 GB RAM. Recommendations warn: an SSD, 8 GB+, wired Ethernet, hardware
 * virtualization (needed if M2 picks the micro-VM runtime), sleep off,
 * unattended upgrades on. A short CPU + disk benchmark (and network with
 * --net) shows the owner what to expect. On macOS and Windows it still
 * reports the hardware, and explains the options (install Ubuntu, or v1.1).
 *
 * The facts it gathers are exactly the HardwareFacts the broker records at
 * enrollment, validated by the shared contract, and the labels shown are the
 * ones the broker would derive from them.
 */

import { FLAVOR_MIN_RAM_CLASS_GB, MIN_RAM_GIB, RACK_LABEL, RACK_LABEL_SMALL, deriveLabels, flavorRamProblem, hardwareFacts, memoryTier, ramTierGb, type Arch, type HardwareFacts } from "@sdrr/shared";
import { benchDir, type Sys } from "../sys.ts";
import { macosVerdict, otherLinuxVerdict, ubuntuVerdict, windowsVerdict, wslVerdict, type OsVerdict, type Status } from "./os-support.ts";
import {
  isWslKernel, macosMajor, parseCpuinfo, parseDefaultDev, parseFindmntSource, parseMeminfoGib, parseOsRelease, sleepDisabled,
  sourceIsRotational, unattendedUpgradesOn, windowsBuild, x86Level,
} from "./parse.ts";

/** The disk the rack uses: the rack Docker data dir, images, mirrors and job scratch live under it. */
export const WORK_PATH = "/var/lib";
export const MIN_FREE_GB = 60;
/** A pinned public download from GitHub, for the --net benchmark (same as the M2 bench speed test). */
export const NET_BENCH_URL = "https://codeload.github.com/actions/runner/tar.gz/refs/tags/v2.338.2";

export interface Check {
  id: string;
  status: Status;
  title: string;
  detail: string;
  fix?: string;
}

export interface Bench {
  cpu_sha256_mbps: number | null;
  disk_write_mbps: number | null;
  net_download_mbitps: number | null;
}

export interface DoctorReport {
  schema: 1;
  ready: boolean;
  os: { platform: string; name: string; kernel: string; wsl: boolean };
  cpu: { model: string; threads: number; x86_level: string | null; virtualization: boolean | null };
  disk: { path: string; free_gb: number | null; ssd: boolean | null };
  network: { iface: string | null; wired: boolean | null };
  facts: HardwareFacts;
  labels: string[];
  checks: Check[];
  bench: Bench | null;
}

export interface DoctorOptions {
  bench?: boolean;
  net?: boolean;
}

const GB = 1e9;

function archOf(nodeArch: string): Arch | null {
  return nodeArch === "x64" ? "x64" : nodeArch === "arm64" ? "arm64" : null;
}

export async function runDoctor(sys: Sys, opts: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const linux = sys.platform === "linux";

  // ---- CPU and architecture
  const arch = archOf(sys.arch);
  add(arch
    ? { id: "arch", status: "ok", title: "64-bit CPU", detail: `${arch === "x64" ? "x86-64" : "arm64"}` }
    : { id: "arch", status: "fail", title: "64-bit CPU", detail: `${sys.arch}: GitHub's runner and Docker have no 32-bit builds.`, fix: "This machine can't join the rack." });

  const cpuinfo = linux ? parseCpuinfo(sys.readFile("/proc/cpuinfo") ?? "") : null;
  const level = cpuinfo && arch === "x64" ? x86Level(cpuinfo.flags) : null;
  const virt = cpuinfo ? cpuinfo.flags.has("vmx") || cpuinfo.flags.has("svm") : null;
  const kvm = linux ? sys.exists("/dev/kvm") : null;
  if (linux) {
    add(virt && kvm
      ? { id: "virtualization", status: "ok", title: "Hardware virtualization", detail: "VT-x/AMD-V on, /dev/kvm present (micro-VM runtime possible)" }
      : {
        id: "virtualization", status: "warn", title: "Hardware virtualization",
        detail: virt ? "the CPU has VT-x/AMD-V but /dev/kvm is missing" : "no VT-x/AMD-V reported",
        fix: "Needed only if M2 picks the micro-VM runtime: enable virtualization in the BIOS/UEFI.",
      });
  }

  // ---- OS
  const procVersion = linux ? sys.readFile("/proc/version") : null;
  const wsl = linux && isWslKernel(procVersion, sys.env);
  let os: OsVerdict;
  if (linux) {
    const osr = parseOsRelease(sys.readFile("/etc/os-release") ?? "");
    os = wsl ? wslVerdict(osr.pretty) : osr.id === "ubuntu" ? ubuntuVerdict(osr.versionId, osr.pretty, sys.now()) : otherLinuxVerdict(osr.pretty);
  } else if (sys.platform === "darwin") {
    const v = await sys.run("sw_vers", ["-productVersion"], { timeoutMs: 5000 });
    os = macosVerdict(v.ok ? macosMajor(v.stdout) : null);
  } else if (sys.platform === "win32") {
    os = windowsVerdict(windowsBuild(sys.release));
  } else {
    os = { status: "fail", name: sys.platform, detail: "Not a supported host OS.", fix: "Install Ubuntu 24.04 LTS." };
  }
  add({ id: "os", status: os.status, title: "Host OS with security updates", detail: `${os.name}: ${os.detail}`, fix: os.fix });

  const isUbuntuHost = linux && !wsl && os.status === "ok";
  if (isUbuntuHost) {
    add(unattendedUpgradesOn(sys.readFile("/etc/apt/apt.conf.d/20auto-upgrades"))
      ? { id: "updates", status: "ok", title: "Unattended upgrades", detail: "on" }
      : { id: "updates", status: "warn", title: "Unattended upgrades", detail: "off", fix: "`sdrr enroll` turns them on." });
  }

  // ---- Memory
  const ramGib = (linux ? parseMeminfoGib(sys.readFile("/proc/meminfo") ?? "") : null) ?? Math.round((sys.totalmemBytes / 2 ** 30) * 10) / 10;
  const tier = ramTierGb(ramGib);
  // The same tier the broker and agent use (shared labels.ts memoryTier).
  const memTier = memoryTier(ramGib);
  add(memTier === "too-small"
    ? { id: "ram", status: "fail", title: "RAM", detail: `${ramGib} GiB: below the ${MIN_RAM_GIB} GiB minimum.`, fix: "Add memory (4 GB for a standard rack machine, 8 GB recommended)." }
    : memTier === "small"
    ? {
      id: "ram", status: "warn", title: "RAM",
      detail: `${ramGib} GiB: a low-memory machine. One small job slot, labelled ${RACK_LABEL_SMALL} instead of ${RACK_LABEL} (only jobs that ask for it land here), no package mirrors.`,
      fix: "4 GB makes it a standard rack machine; 8 GB is recommended.",
    }
    : tier < 8
      ? { id: "ram", status: "warn", title: "RAM", detail: `${ramGib} GiB: one job slot, tight.`, fix: "8 GB+ is recommended." }
      : { id: "ram", status: "ok", title: "RAM", detail: `${ramGib} GiB: ${tier >= 16 ? "room for two job slots" : "one job slot"}` });

  // ---- Browser E2E (the wp-e2e flavor): the same RAM floor the broker and
  // agent enforce (shared labels.ts flavorRamProblem). Information, never a
  // failure: the machine still takes every other job.
  const e2eProblem = flavorRamProblem("wp-e2e", ramGib);
  add(e2eProblem === null
    ? { id: "e2e", status: "ok", title: "Browser E2E jobs (img-wp-e2e)", detail: `${ramGib} GiB is in the ${tier} GB class: this machine can take E2E jobs` }
    : {
      id: "e2e", status: "warn", title: "Browser E2E jobs (img-wp-e2e)",
      detail: `no E2E jobs here: ${e2eProblem}. The wp-e2e image is never pulled and img-wp-e2e never advertised; every other job still runs.`,
      fix: `E2E needs the ${FLAVOR_MIN_RAM_CLASS_GB.get("wp-e2e")} GB RAM class (an 8 GB machine).`,
    });

  // ---- Disk
  const fsStat = sys.statfs(linux ? WORK_PATH : "/");
  const freeGb = fsStat ? Math.round(fsStat.free / GB) : null;
  add(freeGb === null
    ? { id: "disk", status: "fail", title: `Free disk (${MIN_FREE_GB} GB)`, detail: `can't read free space on ${WORK_PATH}` }
    : freeGb < MIN_FREE_GB
      ? { id: "disk", status: "fail", title: `Free disk (${MIN_FREE_GB} GB)`, detail: `${freeGb} GB free on ${WORK_PATH}.`, fix: "Images (~10 GB), cache mirrors (10–30 GB) and job workspaces need 60 GB." }
      : { id: "disk", status: "ok", title: `Free disk (${MIN_FREE_GB} GB)`, detail: `${freeGb} GB free on ${WORK_PATH}` });

  let ssd: boolean | null = null;
  if (linux) {
    const mnt = await sys.run("findmnt", ["-J", "-T", WORK_PATH], { timeoutMs: 5000 });
    const source = mnt.ok ? parseFindmntSource(mnt.stdout) : null;
    const blk = source ? await sys.run("lsblk", ["-J", "-b", "-o", "NAME,ROTA,TYPE,SIZE,MODEL,MOUNTPOINTS"], { timeoutMs: 5000 }) : null;
    const rota = source && blk?.ok ? sourceIsRotational(blk.stdout, source) : null;
    ssd = rota === null ? null : !rota;
    add(ssd === true
      ? { id: "ssd", status: "ok", title: "SSD", detail: `${source} is solid-state` }
      : {
        id: "ssd", status: "warn", title: "SSD",
        detail: ssd === false ? `${source} is a spinning disk` : "can't tell what disk holds /var/lib",
        fix: "An SSD makes npm ci and git checkout much faster; a cheap SATA SSD is the best upgrade for an old machine.",
      });
  }

  // ---- Network
  let netIface: string | null = null;
  let wired: boolean | null = null;
  if (linux) {
    const route = await sys.run("ip", ["-j", "route", "show", "default"], { timeoutMs: 5000 });
    netIface = route.ok ? parseDefaultDev(route.stdout) : null;
    if (netIface) wired = !(sys.exists(`/sys/class/net/${netIface}/wireless`) || /^wl/.test(netIface));
    add(wired === true
      ? { id: "network", status: "ok", title: "Wired network", detail: `${netIface} (wired)` }
      : {
        id: "network", status: "warn", title: "Wired network",
        detail: wired === false ? `${netIface} is Wi-Fi` : "no default route found",
        fix: "Wi-Fi drops fail jobs with \"runner lost communication\": use Ethernet.",
      });

    // ---- Sleep
    const sleep = await sys.run("systemctl", ["is-enabled", "sleep.target", "suspend.target", "hibernate.target", "hybrid-sleep.target"], { timeoutMs: 5000 });
    add(sleepDisabled(sleep.stdout)
      ? { id: "sleep", status: "ok", title: "Sleep and suspend off", detail: "all sleep targets masked" }
      : { id: "sleep", status: "warn", title: "Sleep and suspend off", detail: "the machine may sleep", fix: "`sdrr enroll` masks the sleep targets." });
  }

  // ---- Facts, validated by the shared contract exactly as the broker will
  const facts: HardwareFacts = {
    arch: arch ?? "x64",
    cpus: Math.max(1, cpuinfo?.threads || sys.cpuCount),
    ram_gib: Math.max(0.5, ramGib),
    x64_level: level === "v3" || level === "v4" ? "v3" : level === "v2" ? "v2" : null,
    ssd: ssd === true,
    flavors: [],
  };
  const valid = hardwareFacts(facts);
  if (!valid.ok) throw new Error(`doctor built invalid hardware facts: ${valid.error}`);

  // ---- Benchmark (information only)
  let bench: Bench | null = null;
  if (opts.bench ?? true) {
    bench = {
      cpu_sha256_mbps: sys.benchCpu(500),
      disk_write_mbps: sys.benchDisk(benchDir(sys), 64),
      net_download_mbitps: opts.net ? await sys.benchNet(NET_BENCH_URL, 20 * 1024 * 1024) : null,
    };
  }

  return {
    schema: 1,
    ready: !checks.some((c) => c.status === "fail"),
    os: { platform: sys.platform, name: os.name, kernel: sys.release, wsl },
    cpu: { model: cpuinfo?.model ?? "unknown", threads: facts.cpus, x86_level: level, virtualization: virt },
    disk: { path: linux ? WORK_PATH : "/", free_gb: freeGb, ssd },
    network: { iface: netIface, wired },
    facts,
    labels: arch ? deriveLabels(facts) : [],
    checks,
    bench,
  };
}

const MARK: Record<Status, string> = { ok: "ok  ", warn: "warn", fail: "FAIL", info: "info" };

export function formatDoctor(r: DoctorReport): string {
  const out: string[] = [];
  out.push(`sdrr doctor: ${r.os.name}, ${r.cpu.model}, ${r.facts.cpus} threads, ${r.facts.ram_gib} GiB`);
  out.push("");
  for (const c of r.checks) {
    out.push(`[${MARK[c.status]}] ${c.title}: ${c.detail}`);
    if (c.fix && c.status !== "ok") out.push(`       ${c.fix}`);
  }
  if (r.bench) {
    out.push("");
    const b = r.bench;
    out.push(`benchmark: CPU ${b.cpu_sha256_mbps ?? "?"} MB/s (SHA-256, one thread), disk ${b.disk_write_mbps ?? "?"} MB/s (write + fsync)` +
      (b.net_download_mbitps !== null ? `, GitHub download ${b.net_download_mbitps} Mbit/s` : ""));
  }
  if (r.labels.length) {
    out.push("");
    out.push(`labels it would get: ${r.labels.join(", ")}`);
  }
  out.push("");
  out.push(r.ready
    ? "Ready: this machine can host a runner. Next, on this machine: ./setup.sh"
    : "Not ready: fix the FAIL lines above first (see docs/HARDWARE.md).");
  return out.join("\n");
}

/**
 * `doctor --profile`: the hardware profile only, as JSON (what M2 bench
 * results are tied to, and what enroll records). The bench keeps its own
 * profile id for result grouping; this is the product's view.
 */
export function profileOf(r: DoctorReport): Record<string, unknown> {
  return { schema: 1, os: r.os, cpu: r.cpu, disk: r.disk, network: r.network, facts: r.facts, labels: r.labels, bench: r.bench };
}
