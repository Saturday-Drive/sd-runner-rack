/**
 * Parsers for what doctor reads. Pure functions over text, tested against
 * outputs recorded on real machines (test/fixtures). Every parser treats its
 * input as untrusted: bad input gives "unknown", never an exception.
 */

export interface CpuInfo {
  model: string;
  threads: number;
  flags: Set<string>;
}

/** /proc/cpuinfo (x86 "model name" / arm "Model" or "CPU part"). */
export function parseCpuinfo(text: string): CpuInfo {
  let model = "";
  let threads = 0;
  let flags = new Set<string>();
  for (const line of text.split("\n")) {
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, key, value] = m as unknown as [string, string, string];
    if (key === "processor") threads++;
    else if (!model && (key === "model name" || key === "Model")) model = value.trim();
    else if (flags.size === 0 && (key === "flags" || key === "Features")) flags = new Set(value.trim().split(/\s+/));
  }
  return { model: model || "unknown", threads, flags };
}

// x86-64 micro-architecture levels, from the CPU flags the kernel reports.
// The same table as bench/lib/host.ts, so doctor and the M2 bench agree.
const X86_LEVELS: Array<["v2" | "v3" | "v4", string[]]> = [
  ["v2", ["cx16", "lahf_lm", "popcnt", "sse4_1", "sse4_2", "ssse3"]],
  ["v3", ["avx", "avx2", "bmi1", "bmi2", "f16c", "fma", "abm", "movbe", "xsave"]],
  ["v4", ["avx512f", "avx512bw", "avx512cd", "avx512dq", "avx512vl"]],
];

/** Highest level whose flags are all present; levels are cumulative. "v1" is the floor. */
export function x86Level(flags: Set<string>): "v1" | "v2" | "v3" | "v4" {
  let level: "v1" | "v2" | "v3" | "v4" = "v1";
  for (const [name, need] of X86_LEVELS) {
    if (need.every((f) => flags.has(f))) level = name;
    else break;
  }
  return level;
}

/** /proc/meminfo MemTotal, in GiB (1 decimal), or null. */
export function parseMeminfoGib(text: string): number | null {
  const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(text);
  return m ? Math.round((Number(m[1]) / 1024 / 1024) * 10) / 10 : null;
}

export interface OsRelease {
  id: string;
  versionId: string;
  pretty: string;
}

/** /etc/os-release, KEY=value with optional quotes. */
export function parseOsRelease(text: string): OsRelease {
  const kv: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) kv[m[1]!] = m[2]!.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return { id: kv.ID ?? "unknown", versionId: kv.VERSION_ID ?? "", pretty: kv.PRETTY_NAME ?? kv.NAME ?? "unknown Linux" };
}

export function isWslKernel(procVersion: string | null, env: Record<string, string | undefined>): boolean {
  return Boolean(env.WSL_DISTRO_NAME) || /microsoft/i.test(procVersion ?? "");
}

interface LsblkNode {
  name?: unknown;
  rota?: unknown;
  type?: unknown;
  children?: unknown;
}

/**
 * Is the device behind `source` (e.g. "/dev/sda2", "/dev/mapper/vg-root",
 * "/dev/nvme0n1p2") on a spinning disk? Looks the name up anywhere in
 * `lsblk -J -o NAME,ROTA,TYPE,...` and answers for its top-level disk, so a
 * partition or an LVM volume inherits its disk's ROTA. null when unknown.
 */
export function sourceIsRotational(lsblkJson: string, source: string): boolean | null {
  let tree: { blockdevices?: unknown };
  try {
    tree = JSON.parse(lsblkJson);
  } catch {
    return null;
  }
  const want = source.replace(/^\/dev\/(mapper\/)?/, "");
  const rota = (v: unknown): boolean | null => (v === true || v === "1" || v === 1 ? true : v === false || v === "0" || v === 0 ? false : null);
  const find = (nodes: unknown, top: LsblkNode | null): boolean | null => {
    if (!Array.isArray(nodes)) return null;
    for (const n of nodes as LsblkNode[]) {
      const disk = top ?? n;
      if (n.name === want) return rota(disk.rota) ?? rota(n.rota);
      const hit = find(n.children, disk);
      if (hit !== null) return hit;
    }
    return null;
  };
  return find(tree.blockdevices, null);
}

/** `findmnt -J -T <path>` -> the source device, or null. */
export function parseFindmntSource(json: string): string | null {
  try {
    const fs = (JSON.parse(json) as { filesystems?: Array<{ source?: unknown }> }).filesystems?.[0];
    return typeof fs?.source === "string" ? fs.source.replace(/\[.*\]$/, "") : null;
  } catch {
    return null;
  }
}

/** `ip -j route show default` -> the default route's device, or null. */
export function parseDefaultDev(json: string): string | null {
  try {
    const r = (JSON.parse(json) as Array<{ dev?: unknown }>)[0];
    return typeof r?.dev === "string" ? r.dev : null;
  } catch {
    return null;
  }
}

/**
 * `systemctl is-enabled sleep.target suspend.target hibernate.target
 * hybrid-sleep.target`: one state per line. Sleep is off only when every
 * target is masked (what `sdrr enroll` sets).
 */
export function sleepDisabled(out: string): boolean {
  const states = out.split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("exit="));
  return states.length >= 4 && states.slice(0, 4).every((s) => s === "masked" || s === "masked-runtime");
}

/** /etc/apt/apt.conf.d/20auto-upgrades turns unattended upgrades on. */
export function unattendedUpgradesOn(text: string | null): boolean {
  return /^\s*APT::Periodic::Unattended-Upgrade\s+"1"\s*;/m.test(text ?? "");
}

/** macOS `sw_vers -productVersion` -> major version, or null. */
export function macosMajor(out: string): number | null {
  const m = /^(\d+)\./.exec(out.trim() + ".");
  return m ? Number(m[1]) : null;
}

/** Windows os.release() "10.0.<build>" -> build number; Windows 11 is build >= 22000. */
export function windowsBuild(release: string): number | null {
  const m = /^10\.0\.(\d+)/.exec(release);
  return m ? Number(m[1]) : null;
}
