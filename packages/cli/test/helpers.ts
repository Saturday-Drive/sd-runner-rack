/**
 * A fake host for CLI tests. Commands, files and stats answer from tables;
 * anything unscripted fails, so a test can't silently depend on the machine
 * running it.
 *
 * Two hosts are provided:
 *   wslDev()  - outputs RECORDED on the WSL2 dev box (test/fixtures/wsl-dev),
 *               read-only commands only.
 *   s5Like()  - a native Ubuntu 26.04 laptop like s5 (i7-7500U, 7.1 GiB,
 *               Wi-Fi, SATA SSD). HAND-WRITTEN in the exact shape of those
 *               commands' output, since tests can't log in to s5.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecResult } from "@sdrr/scanner";
import type { Sys } from "../src/sys.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "wsl-dev");
const fx = (name: string) => readFileSync(join(FIX, name), "utf8");

export const ok = (stdout: string): ExecResult => ({ ok: true, stdout, stderr: "", code: 0, missing: false, timedOut: false });
export const fail = (stderr = "failed"): ExecResult => ({ ok: false, stdout: "", stderr, code: 1, missing: false, timedOut: false });

export interface Fake {
  platform?: NodeJS.Platform;
  arch?: string;
  release?: string;
  totalmemBytes?: number;
  cpuCount?: number;
  env?: Record<string, string>;
  files?: Record<string, string>;
  exists?: string[];
  commands?: Record<string, ExecResult>;
  freeBytes?: number | null;
  now?: string;
}

export function fakeSys(f: Fake): Sys & { ran: string[] } {
  const ran: string[] = [];
  const sys: Sys & { ran: string[] } = {
    ran,
    platform: f.platform ?? "linux",
    arch: f.arch ?? "x64",
    release: f.release ?? "6.8.0-48-generic",
    totalmemBytes: f.totalmemBytes ?? 8 * 2 ** 30,
    cpuCount: f.cpuCount ?? 4,
    hostname: "testbox",
    env: f.env ?? {},
    readFile: (p) => f.files?.[p] ?? null,
    exists: (p) => (f.exists ?? []).includes(p) || f.files?.[p] !== undefined,
    run: async (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      ran.push(key);
      return f.commands?.[key] ?? fail(`unscripted: ${key}`);
    },
    statfs: () => (f.freeBytes === null ? null : { free: f.freeBytes ?? 400e9, total: 500e9 }),
    benchCpu: () => 512,
    benchDisk: () => 300,
    benchNet: async () => 88.5,
    now: () => new Date(f.now ?? "2026-11-19T12:00:00Z"),
    scan: undefined as never, // scan tests use the scanner's own fake host
    machine: undefined as never, // machine-command tests use test/machine.ts
  };
  return sys;
}

const SLEEP_CMD = "systemctl is-enabled sleep.target suspend.target hibernate.target hybrid-sleep.target";
const LSBLK_CMD = "lsblk -J -b -o NAME,ROTA,TYPE,SIZE,MODEL,MOUNTPOINTS";

/** The WSL2 dev box, from recorded outputs. */
export function wslDev(over: Fake = {}): Sys & { ran: string[] } {
  return fakeSys({
    files: {
      "/proc/cpuinfo": fx("proc-cpuinfo.txt"),
      "/proc/meminfo": fx("proc-meminfo.txt"),
      "/etc/os-release": fx("os-release.txt"),
      "/proc/version": fx("proc-version.txt"),
      "/etc/apt/apt.conf.d/20auto-upgrades": fx("20auto-upgrades.txt"),
    },
    exists: ["/dev/kvm"],
    commands: {
      "findmnt -J -T /var/lib": ok(fx("findmnt-varlib.json")),
      [LSBLK_CMD]: ok(fx("lsblk.json")),
      "ip -j route show default": ok(fx("ip-route-default.json")),
      [SLEEP_CMD]: ok(fx("systemctl-sleep.txt").replace(/exit=\d+\n?/, "")),
    },
    freeBytes: 940518887424,
    ...over,
  });
}

// ---- s5-like native Ubuntu: hand-written, real command shapes.

const S5_CPUINFO = Array.from({ length: 4 }, (_, i) => [
  `processor\t: ${i}`,
  "vendor_id\t: GenuineIntel",
  "model name\t: Intel(R) Core(TM) i7-7500U CPU @ 2.70GHz",
  "flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush dts acpi mmx fxsr sse sse2 ss ht tm pbe syscall nx pdpe1gb rdtscp lm constant_tsc art arch_perfmon pebs bts rep_good nopl xtopology nonstop_tsc cpuid aperfmperf pni pclmulqdq dtes64 monitor ds_cpl vmx est tm2 ssse3 sdbg fma cx16 xtpr pdcm pcid sse4_1 sse4_2 x2apic movbe popcnt tsc_deadline_timer aes xsave avx f16c rdrand lahf_lm abm 3dnowprefetch cpuid_fault epb invpcid_single pti ssbd ibrs ibpb stibp tpr_shadow flexpriority ept vpid ept_ad fsgsbase tsc_adjust bmi1 avx2 smep bmi2 erms invpcid mpx rdseed adx smap clflushopt intel_pt xsaveopt xsavec xgetbv1 xsaves dtherm ida arat pln pts hwp hwp_notify hwp_act_window hwp_epp md_clear flush_l1d arch_capabilities",
  "",
].join("\n")).join("\n");

const S5_LSBLK = JSON.stringify({
  blockdevices: [{
    name: "sda", rota: false, type: "disk", size: 256060514304, model: "SanDisk SD8SN8U256G1002",
    mountpoints: [null],
    children: [
      { name: "sda1", rota: false, type: "part", size: 1127219200, model: null, mountpoints: ["/boot/efi"] },
      { name: "sda2", rota: false, type: "part", size: 254931648512, model: null, mountpoints: ["/"] },
    ],
  }],
});

export const S5_FILES: Record<string, string> = {
  "/proc/cpuinfo": S5_CPUINFO,
  "/proc/meminfo": "MemTotal:        7445232 kB\nMemFree:          512000 kB\n",
  "/etc/os-release": 'PRETTY_NAME="Ubuntu 26.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="26.04"\nID=ubuntu\nID_LIKE=debian\n',
  "/proc/version": "Linux version 6.17.0-9-generic (buildd@lcy02-amd64-001) (gcc 15.2.0) #9-Ubuntu SMP PREEMPT_DYNAMIC\n",
  "/etc/apt/apt.conf.d/20auto-upgrades": 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n',
};

export const S5_COMMANDS: Record<string, ExecResult> = {
  "findmnt -J -T /var/lib": ok(JSON.stringify({ filesystems: [{ target: "/", source: "/dev/sda2", fstype: "ext4", options: "rw,relatime" }] })),
  [LSBLK_CMD]: ok(S5_LSBLK),
  "ip -j route show default": ok(JSON.stringify([{ dst: "default", gateway: "192.168.77.1", dev: "wlp2s0", protocol: "dhcp", metric: 600, flags: [] }])),
  [SLEEP_CMD]: ok("enabled\nenabled\nenabled\nenabled\n"),
};

/** `files` and `commands` overrides are MERGED into s5's; everything else replaces. */
export function s5Like(over: Fake = {}): Sys & { ran: string[] } {
  return fakeSys({
    exists: ["/dev/kvm", "/sys/class/net/wlp2s0/wireless"],
    freeBytes: 180e9,
    ...over,
    files: { ...S5_FILES, ...over.files },
    commands: { ...S5_COMMANDS, ...over.commands },
  });
}
