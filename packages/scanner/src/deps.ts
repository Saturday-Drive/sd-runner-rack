/**
 * Everything scan touches on the host, behind one interface.
 *
 * The real implementation (realDeps) is used only when a person runs
 * `sdrr scan`. Tests pass fakes, so no test ever sends a packet to a real
 * network (THREAT-MODEL rule 6: only a person running scan looks at the LAN).
 */

import { promises as dns } from "node:dns";
import { existsSync, readFileSync } from "node:fs";
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { run, which, type Run } from "./exec.ts";
import { mdnsReverse } from "./mdns.ts";
import { probeTcp, type ProbeTcp } from "./net.ts";

export interface ScanDeps {
  run: Run;
  probe: ProbeTcp;
  which: (cmd: string) => string | null;
  interfaces: () => Record<string, NetworkInterfaceInfo[] | undefined>;
  /** Reverse DNS for one IPv4; undefined when there's no name. */
  reverseDns: (ip: string, timeoutMs: number) => Promise<string | undefined>;
  /** mDNS (.local) reverse lookup for one IPv4; undefined when nobody answers. */
  mdnsName: (ip: string, timeoutMs: number) => Promise<string | undefined>;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  hostname: () => string;
  env: Record<string, string | undefined>;
  now: () => number;
  /** stdin is an interactive terminal (a person is typing). */
  isTTY: () => boolean;
  /** Effective uid; null where the platform has none (Windows). */
  uid: () => number | null;
}

/** Reverse DNS with a hard timeout: home routers can be slow or silent. */
async function reverseDns(ip: string, timeoutMs: number): Promise<string | undefined> {
  const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), timeoutMs).unref());
  const lookup = dns.reverse(ip).then((names) => names[0]?.replace(/\.$/, "")).catch(() => undefined);
  return Promise.race([lookup, timeout]);
}

export const realDeps: ScanDeps = {
  run,
  probe: probeTcp,
  which: (cmd) => which(cmd),
  interfaces: () => networkInterfaces(),
  reverseDns,
  mdnsName: mdnsReverse,
  readFile: (p) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  },
  exists: existsSync,
  hostname: () => hostname(),
  env: process.env,
  now: () => performance.now(),
  isTTY: () => Boolean(process.stdin.isTTY),
  uid: () => (typeof process.geteuid === "function" ? process.geteuid() : null),
};
