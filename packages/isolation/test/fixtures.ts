/**
 * Shared test inputs: the rack's mirror table (docs/CACHING.md "Package
 * mirrors", "DNS cache", "GitHub cache mirror") on example subnets, and
 * helpers to load a ruleset into a throwaway network namespace.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Mirror, RulesetSpec } from "../src/ruleset.ts";

export const MIRRORS: Mirror[] = [
  { name: "verdaccio", ip: "10.214.0.10", ports: [4873], upstreams: ["registry.npmjs.org"] },
  { name: "apt-cacher-ng", ip: "10.214.0.11", ports: [3142], upstreams: ["archive.ubuntu.com", "security.ubuntu.com"] },
  { name: "proxpi", ip: "10.214.0.12", ports: [5000], upstreams: ["pypi.org", "files.pythonhosted.org"] },
  { name: "unbound", ip: "10.214.0.53", ports: [{ proto: "udp", port: 53 }, { proto: "tcp", port: 53 }], upstreams: ["9.9.9.9", "1.1.1.2"] },
  {
    name: "cache-mirror", ip: "10.214.0.20", ports: [8088],
    upstreams: ["results-receiver.actions.githubusercontent.com"], flag: "github_cache_mirror", enabled: false,
  },
];

export function spec(over: Partial<RulesetSpec> = {}): RulesetSpec {
  return {
    jobSubnet: "10.213.0.0/24",
    svcSubnet: "10.214.0.0/24",
    dnsCacheIp: "10.214.0.53",
    mirrors: MIRRORS,
    resolvers: ["9.9.9.9", "1.1.1.2"],
    wan4: ["203.0.113.99"],
    // As on a host where enroll turned ip_forward on (the common case): the foreign-forward drop is in.
    dropForeignForward: true,
    ...over,
  };
}

/**
 * Can this machine load nft rules in an unprivileged user + network
 * namespace? (No root; nothing on the host changes.) GitHub's Ubuntu 24.04
 * runners restrict unprivileged user namespaces, so tests that need this
 * skip there and run on dev machines.
 */
export function canUseNetns(): boolean {
  const r = spawnSync("unshare", ["-rn", "nft", "list", "ruleset"], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0;
}

/**
 * Does this kernel have the nftables bridge family (CONFIG_NF_TABLES_BRIDGE)?
 * Ubuntu's generic kernels do (a module); WSL2's doesn't. Tests that load
 * the bridge table skip without it and use a captured listing instead.
 */
export function canUseBridgeFamily(): boolean {
  if (!canUseNetns()) return false;
  const dir = mkdtempSync(join(tmpdir(), "sdrr-nft-"));
  try {
    writeFileSync(join(dir, "b.nft"), "table bridge sdrr_probe {}\n");
    return spawnSync("unshare", ["-rn", "nft", "-f", join(dir, "b.nft")], { encoding: "utf8", timeout: 10_000 }).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Load ruleset text in a throwaway netns and return `nft list table <family>
 * sdrr` for each family asked for. Throws with nft's error if it won't load.
 */
export function loadAndList(ruleset: string, families: Array<"inet" | "bridge"> = ["inet", "bridge"]): { inet: string; bridge: string } {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-nft-"));
  try {
    writeFileSync(join(dir, "r.nft"), ruleset);
    const lists = families.map((f) => `echo '@@${f}@@'\nnft list table ${f} sdrr`).join("\n");
    writeFileSync(join(dir, "s.sh"), `set -e\nnft -f "$1"\n${lists}\n`);
    const r = spawnSync("unshare", ["-rn", "sh", join(dir, "s.sh"), join(dir, "r.nft")], { encoding: "utf8", timeout: 20_000 });
    if (r.status !== 0) throw new Error(`nft load failed: ${r.stderr}`);
    const out = { inet: "", bridge: "" };
    for (const part of r.stdout.split(/^@@/m).filter(Boolean)) {
      const m = /^(inet|bridge)@@\n([\s\S]*)$/.exec(part);
      if (m) out[m[1] as "inet" | "bridge"] = m[2]!;
    }
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
