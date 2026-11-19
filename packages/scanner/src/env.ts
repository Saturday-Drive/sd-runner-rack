/**
 * Host environment detection, ported from deviceRack's scanner/src/env.ts.
 *
 * The same scan behaves very differently on a native Ubuntu box and in WSL2
 * NAT mode (where the Linux side can't see the real LAN at all), so this is
 * worked out once, up front.
 */

import type { ScanDeps } from "./deps.ts";
import type { HostEnv } from "./types.ts";

export function isWsl(d: Pick<ScanDeps, "env" | "readFile">): boolean {
  if (d.env.WSL_DISTRO_NAME) return true;
  return /microsoft/i.test(d.readFile("/proc/version") ?? "");
}

/** Windows tools are usually on PATH via WSL interop; fall back to System32. */
function findWindowsTool(d: ScanDeps, name: string): string | null {
  const sys32 = `/mnt/c/Windows/System32/${name.toUpperCase()}`;
  return d.which(name) ?? d.which(name.toUpperCase()) ?? (d.exists(sys32) ? sys32 : null);
}

export function parseWslNetworkingMode(out: string): HostEnv["wslNetworking"] {
  const mode = out.trim().toLowerCase();
  return mode === "nat" || mode === "mirrored" || mode === "virtioproxy" ? mode : "unknown";
}

/** `ip -j route show default` -> gateway IPs. Bad JSON -> []. */
export function parseDefaultGateways(json: string): string[] {
  try {
    const routes = JSON.parse(json) as Array<{ gateway?: unknown }>;
    if (!Array.isArray(routes)) return [];
    return routes.map((r) => r.gateway).filter((g): g is string => typeof g === "string");
  } catch {
    return [];
  }
}

export async function detectEnv(d: ScanDeps): Promise<HostEnv> {
  const wsl = isWsl(d);
  const hasIp = d.which("ip") !== null;
  // A failing interface listing must not sink the scan: discovery reports it
  // as a warning (it calls interfaces() again inside its own error guard).
  let ifaces: ReturnType<ScanDeps["interfaces"]> = {};
  try {
    ifaces = d.interfaces();
  } catch {
    ifaces = {};
  }
  const selfIps = Object.values(ifaces)
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => a!.address);
  let wslNetworking: HostEnv["wslNetworking"];
  if (wsl) {
    // `wslinfo` ships with WSL 2.x. Older installs: we can't tell, say so.
    const res = await d.run("wslinfo", ["--networking-mode"], { timeoutMs: 3000 });
    wslNetworking = res.ok ? parseWslNetworkingMode(res.stdout) : "unknown";
  }
  const gw = hasIp ? await d.run("ip", ["-j", "route", "show", "default"], { timeoutMs: 3000 }) : null;
  return {
    hostname: d.hostname(),
    wsl,
    wslNetworking,
    selfIps,
    gateways: gw?.ok ? parseDefaultGateways(gw.stdout) : [],
    tools: {
      ip: hasIp,
      arpExe: wsl ? findWindowsTool(d, "arp.exe") : null,
      ipconfigExe: wsl ? findWindowsTool(d, "ipconfig.exe") : null,
    },
  };
}
