/**
 * A fake host for scanner tests. Nothing here touches a real network: every
 * command, probe and lookup answers from the tables you pass in, and any
 * command you didn't script fails loudly so a test can't silently depend on
 * the machine it runs on.
 */

import type { NetworkInterfaceInfo } from "node:os";
import type { ExecResult, PortState, ScanDeps } from "../src/index.ts";

export const ok = (stdout: string): ExecResult => ({ ok: true, stdout, stderr: "", code: 0, missing: false, timedOut: false });
export const fail = (stderr = "failed"): ExecResult => ({ ok: false, stdout: "", stderr, code: 1, missing: false, timedOut: false });

export function iface(address: string, prefix: number): NetworkInterfaceInfo {
  return { address, netmask: "", family: "IPv4", mac: "02:00:00:00:00:01", internal: false, cidr: `${address}/${prefix}` };
}

export interface FakeOptions {
  commands?: Record<string, ExecResult>; // key: "cmd arg1 arg2"
  ports?: Record<string, PortState>; // key: "ip:port"; default "timeout"
  ifaces?: Record<string, NetworkInterfaceInfo[]>;
  rdns?: Record<string, string>;
  mdns?: Record<string, string>;
  files?: Record<string, string>;
  tools?: string[]; // commands `which` finds
  env?: Record<string, string>;
  tty?: boolean;
  uid?: number | null;
  hostname?: string;
}

export function fakeDeps(o: FakeOptions = {}): ScanDeps & { probed: string[]; ran: string[] } {
  const probed: string[] = [];
  const ran: string[] = [];
  return {
    probed,
    ran,
    run: async (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      ran.push(key);
      return o.commands?.[key] ?? fail(`unscripted command: ${key}`);
    },
    probe: async (host, port) => {
      probed.push(`${host}:${port}`);
      return o.ports?.[`${host}:${port}`] ?? "timeout";
    },
    which: (cmd) => (o.tools?.includes(cmd) ? `/usr/bin/${cmd}` : null),
    interfaces: () => o.ifaces ?? {},
    reverseDns: async (ip) => o.rdns?.[ip],
    mdnsName: async (ip) => o.mdns?.[ip],
    readFile: (p) => o.files?.[p] ?? null,
    exists: (p) => o.files?.[p] !== undefined,
    hostname: () => o.hostname ?? "scanbox",
    env: o.env ?? {},
    now: () => 0,
    isTTY: () => o.tty ?? true,
    uid: () => (o.uid === undefined ? 1000 : o.uid),
  };
}
