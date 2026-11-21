/**
 * Everything the agent has created that must not outlive its job: live
 * container names and scratch dirs. Ported from the bench's cleanup registry
 * (reviewed): names are registered BEFORE `docker run`, so a run that dies
 * half-way is still removed; SIGINT, SIGTERM and SIGHUP remove everything
 * before exiting; at start-up, leftovers from a crash (power loss, kill -9)
 * are swept: every `sdrr-job-*` container and every scratch dir. Rule 1:
 * nothing outlives its job.
 *
 * A container counts as removed only when `docker ps -a` no longer lists it
 * (Docker.remove verifies). Until then (S2):
 *   - it stays registered and goes into `stuck`;
 *   - its scratch dir is NOT deleted: a container that may still be running
 *     has it mounted, and deleting under a live mount races the job;
 *   - preflight retries the removal and takes no job while anything is stuck.
 */

import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { JOB_CONTAINER_PREFIX } from "@sdrr/isolation";
import type { Docker } from "./docker.ts";
import { TRASH_DIR, removeScratch, scratchTrashIdle, sweepTrash } from "./scratch.ts";

export interface Registry {
  containers: Set<string>;
  scratch: Set<string>;
  /** Containers whose removal couldn't be verified: no job until they're gone. */
  stuck: Set<string>;
  /** Set when the rules broke while jobs ran (S4); preflight clears it after re-applying them. */
  halt: string[] | null;
}
export const newRegistry = (): Registry => ({ containers: new Set(), scratch: new Set(), stuck: new Set(), halt: null });

/** The container that uses a scratch dir (`<root>/<id>` belongs to `sdrr-job-<id>`). */
const ownerOf = (scratch: string) => `${JOB_CONTAINER_PREFIX}${basename(scratch)}`;

/**
 * Remove one container and, only once it's verifiably gone, its scratch.
 * Returns whether it's gone. Never throws.
 */
export async function removeJob(reg: Registry, docker: Docker, name: string, scratch: string | null, log: (m: string) => void,
  alreadyGone = false): Promise<boolean> {
  const gone = alreadyGone || await docker.remove(name);
  if (!gone) {
    reg.stuck.add(name);
    log(`WARNING: couldn't remove container ${name}; keeping its scratch and taking no jobs until it's gone`);
    return false;
  }
  reg.containers.delete(name);
  reg.stuck.delete(name);
  if (scratch) { removeScratch(scratch, log); reg.scratch.delete(scratch); }
  return true;
}

/** Retry every stuck container (and its scratch). Returns the problems left ([] = all gone). */
export async function retryStuck(reg: Registry, docker: Docker, log: (m: string) => void): Promise<string[]> {
  const left: string[] = [];
  for (const name of [...reg.stuck]) {
    const scratch = [...reg.scratch].find((s) => ownerOf(s) === name) ?? null;
    if (!(await removeJob(reg, docker, name, scratch, log))) left.push(`container ${name} couldn't be removed (docker rm -f failed or it's still listed): no job until it's gone`);
  }
  return left;
}

/** Remove everything registered; scratch only for containers that are gone. Never throws. */
export async function cleanupAll(reg: Registry, docker: Docker, log: (m: string) => void): Promise<{ containers: number; scratch: number }> {
  const c = [...reg.containers], s = [...reg.scratch];
  const notGone = new Set<string>();
  for (const name of c) if (!(await docker.remove(name))) notGone.add(name);
  let removed = 0;
  for (const p of s) {
    if (notGone.has(ownerOf(p))) { log(`WARNING: ${ownerOf(p)} may still be running: leaving ${p}`); continue; }
    removeScratch(p, log);
    reg.scratch.delete(p);
    removed++;
  }
  for (const name of c) if (!notGone.has(name)) reg.containers.delete(name);
  for (const name of notGone) reg.stuck.add(name);
  return { containers: c.length - notGone.size, scratch: removed };
}

/**
 * Remove leftovers of an earlier run. Only safe while this is the only agent
 * (systemd unit = one instance). `ok: false` when the engine couldn't be
 * listed or a leftover couldn't be removed: then no scratch of a possibly
 * live container is touched, and the agent must not take jobs (S2).
 */
export async function sweepLeftovers(docker: Docker, scratchRoot: string, log: (m: string) => void): Promise<{ ok: boolean; problems: string[]; containers: string[]; scratch: string[] }> {
  let containers: string[];
  try { containers = await docker.jobContainers(); } catch (e) {
    const why = `couldn't list leftover containers: ${String((e as Error).message)}`;
    log(why);
    return { ok: false, problems: [why], containers: [], scratch: [] };
  }
  const notGone: string[] = [];
  for (const n of containers) if (!(await docker.remove(n))) notGone.push(n);
  const scratch: string[] = [];
  let entries: string[] = [];
  try { entries = readdirSync(scratchRoot); } catch { entries = []; }
  // Scratch an earlier run had moved aside but not finished deleting (B5).
  sweepTrash(scratchRoot, log);
  for (const e of entries) {
    if (e === TRASH_DIR) continue;
    const p = join(scratchRoot, e);
    if (notGone.includes(ownerOf(p))) continue; // may be live: never delete under it
    if (removeScratch(p, log)) scratch.push(p);
  }
  if (containers.length || scratch.length) log(`removed leftovers of an earlier run: ${containers.length - notGone.length} container(s), ${scratch.length} scratch dir(s)`);
  const problems = notGone.map((n) => `leftover container ${n} couldn't be removed`);
  return { ok: problems.length === 0, problems, containers: containers.filter((n) => !notGone.includes(n)), scratch };
}

/** How long a signal exit waits for background scratch deletion (systemd's default stop timeout is 90 s). */
export const SIGNAL_TRASH_WAIT_MS = 60_000;

/** SIGINT / SIGTERM / SIGHUP: remove everything, wait (bounded) for the scratch deletes, then exit (130 / 143 / 129). */
export function installSignalCleanup(reg: Registry, docker: Docker, log: (m: string) => void, exit: (code: number) => void = process.exit, trashWaitMs = SIGNAL_TRASH_WAIT_MS): () => void {
  const handlers: Array<[NodeJS.Signals, number]> = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];
  const fns = handlers.map(([sig, code]) => {
    const fn = () => {
      void cleanupAll(reg, docker, log).then(async (r) => {
        // Scratch is deleted in the background (scratch.ts, #40 B5): wait for
        // it before exiting, bounded, so a job's _work doesn't outlive the agent.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const done = await Promise.race([scratchTrashIdle().then(() => true), new Promise<boolean>((res) => { timer = setTimeout(() => res(false), trashWaitMs); })]);
        clearTimeout(timer);
        log(`${sig}: removed ${r.containers} container(s), ${r.scratch} scratch dir(s)${done ? "" : ` (still deleting after ${Math.round(trashWaitMs / 1000)} s: the next start-up sweep finishes it)`}`);
        exit(code);
      });
    };
    process.on(sig, fn);
    return [sig, fn] as const;
  });
  return () => { for (const [sig, fn] of fns) process.off(sig, fn); };
}
