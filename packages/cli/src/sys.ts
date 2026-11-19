/**
 * Everything `sdrr` reads from the host, behind one interface, so every
 * command is tested against recorded real outputs (test/fixtures) instead of
 * whatever machine the tests run on.
 *
 * doctor only reads: files, a few read-only commands, filesystem stats, and
 * (for the benchmark) a temporary file it deletes again.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, statfsSync, writeSync } from "node:fs";
import { arch, cpus, hostname, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { realDeps, run, type Run, type ScanDeps } from "@sdrr/scanner";
import { realMachine, type Machine } from "./machine.ts";

export interface Sys {
  platform: NodeJS.Platform;
  /** node's os.arch(): "x64", "arm64", "ia32", ... */
  arch: string;
  /** os.release(): kernel version on Linux, Darwin version on macOS, "10.0.<build>" on Windows. */
  release: string;
  totalmemBytes: number;
  cpuCount: number;
  hostname: string;
  env: Record<string, string | undefined>;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  run: Run;
  /** Free and total bytes of the filesystem holding `path`; null if it can't be read. */
  statfs: (path: string) => { free: number; total: number } | null;
  /** CPU benchmark: SHA-256 throughput, MB/s, single thread, for about `ms`. */
  benchCpu: (ms: number) => number;
  /** Disk benchmark: sequential write + fsync of `mb` MiB in `dir`, MB/s; null if it can't write there. */
  benchDisk: (dir: string, mb: number) => number | null;
  /** Network benchmark: download up to `maxBytes` from `url`, Mbit/s; null on failure. */
  benchNet: (url: string, maxBytes: number) => Promise<number | null>;
  now: () => Date;
  /** The scanner's view of the host, for `sdrr scan`. */
  scan: ScanDeps;
  /** The agent-side doors for enroll, status, pause, resume, remove, isolate --test, cache purge. */
  machine: Machine;
}

export function benchCpu(ms: number): number {
  const buf = randomBytes(1024 * 1024);
  const start = performance.now();
  let bytes = 0;
  while (performance.now() - start < ms) {
    createHash("sha256").update(buf).digest();
    bytes += buf.length;
  }
  const s = (performance.now() - start) / 1000;
  return Math.round(bytes / 1e6 / s);
}

export function benchDisk(dir: string, mb: number): number | null {
  let tmp: string | null = null;
  try {
    tmp = mkdtempSync(join(dir, "sdrr-doctor-"));
    const file = join(tmp, "bench.bin");
    const chunk = randomBytes(1024 * 1024);
    const fd = openSync(file, "w", 0o600);
    const start = performance.now();
    try {
      for (let i = 0; i < mb; i++) writeSync(fd, chunk);
      fsyncSync(fd); // measure the disk, not the page cache
    } finally {
      closeSync(fd);
    }
    const s = (performance.now() - start) / 1000;
    return Math.round((mb * 1.048576) / s);
  } catch {
    return null;
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

export async function benchNet(url: string, maxBytes: number): Promise<number | null> {
  try {
    const start = performance.now();
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
    if (!res.ok || !res.body) return null;
    let bytes = 0;
    const reader = res.body.getReader();
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
    }
    await reader.cancel();
    const s = (performance.now() - start) / 1000;
    return Math.round(((bytes * 8) / 1e6 / s) * 10) / 10;
  } catch {
    return null;
  }
}

export const realSys: Sys = {
  platform: process.platform,
  arch: arch(),
  release: release(),
  totalmemBytes: totalmem(),
  cpuCount: cpus().length,
  hostname: hostname(),
  env: process.env,
  readFile: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  exists: existsSync,
  run,
  statfs: (p) => {
    try {
      const s = statfsSync(p);
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
    } catch {
      return null;
    }
  },
  benchCpu,
  benchDisk,
  benchNet,
  now: () => new Date(),
  scan: realDeps,
  machine: realMachine(),
};

/** Where doctor writes its disk-benchmark file: /var/tmp lives on the work disk, unlike a tmpfs /tmp. */
export function benchDir(sys: Pick<Sys, "exists">): string {
  return sys.exists("/var/tmp") ? "/var/tmp" : tmpdir();
}
