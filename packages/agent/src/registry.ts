/**
 * Everything the agent has created that must not outlive its job: live
 * container names and scratch dirs. Ported from the bench's cleanup registry
 * (reviewed): names are registered BEFORE `docker run`, so a run that dies
 * half-way is still removed; SIGINT, SIGTERM and SIGHUP remove everything
 * before exiting; at start-up, leftovers from a crash (power loss, kill -9)
 * are swept: every `sdrr-job-*` container and every scratch dir. Rule 1:
 * nothing outlives its job.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { Docker } from "./docker.ts";
import { removeScratch } from "./scratch.ts";

export interface Registry { containers: Set<string>; scratch: Set<string> }
export const newRegistry = (): Registry => ({ containers: new Set(), scratch: new Set() });

/** Remove everything registered. Never throws. */
export async function cleanupAll(reg: Registry, docker: Docker, log: (m: string) => void): Promise<{ containers: number; scratch: number }> {
  const c = [...reg.containers], s = [...reg.scratch];
  for (const name of c) await docker.remove(name);
  for (const p of s) removeScratch(p, log);
  reg.containers.clear();
  reg.scratch.clear();
  return { containers: c.length, scratch: s.length };
}

/** Remove leftovers of an earlier run. Only safe while this is the only agent (systemd unit = one instance). */
export async function sweepLeftovers(docker: Docker, scratchRoot: string, log: (m: string) => void): Promise<{ containers: string[]; scratch: string[] }> {
  let containers: string[] = [];
  try { containers = await docker.jobContainers(); } catch (e) { log(`couldn't list leftover containers: ${String((e as Error).message)}`); }
  for (const n of containers) await docker.remove(n);
  const scratch: string[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(scratchRoot); } catch { entries = []; }
  for (const e of entries) {
    const p = join(scratchRoot, e);
    if (removeScratch(p, log)) scratch.push(p);
  }
  if (containers.length || scratch.length) log(`removed leftovers of an earlier run: ${containers.length} container(s), ${scratch.length} scratch dir(s)`);
  return { containers, scratch };
}

/** SIGINT / SIGTERM / SIGHUP: remove everything, then exit (130 / 143 / 129). */
export function installSignalCleanup(reg: Registry, docker: Docker, log: (m: string) => void, exit: (code: number) => void = process.exit): () => void {
  const handlers: Array<[NodeJS.Signals, number]> = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];
  const fns = handlers.map(([sig, code]) => {
    const fn = () => { void cleanupAll(reg, docker, log).then((r) => { log(`${sig}: removed ${r.containers} container(s), ${r.scratch} scratch dir(s)`); exit(code); }); };
    process.on(sig, fn);
    return [sig, fn] as const;
  });
  return () => { for (const [sig, fn] of fns) process.off(sig, fn); };
}
