/**
 * "Only a person, on purpose" (THREAT-MODEL rule 6; ARCHITECTURE "Scanning").
 *
 * `sdrr scan` (and `sdrr enroll`) refuse to run unless a person is typing
 * the command in a terminal on a real host:
 *   - stdin must be a TTY;
 *   - CI or GITHUB_ACTIONS must not be set (a workflow is not a person);
 *   - it must not be running as a sandbox identity: the job or runner uid,
 *     the job hostname, or inside a container.
 *
 * These guards are a courtesy to people using the CLI, not the security
 * boundary: the firewall is what actually stops a job from scanning the
 * network (NETWORK-ISOLATION). They exist so the tool never does it by
 * accident, e.g. from a script or a misconfigured workflow.
 */

import { JOB_USER, RUNNER_USER } from "@sdrr/shared";
import type { ScanDeps } from "./deps.ts";

/** Thrown when a guard refuses. The CLI turns it into exit code 3. */
export class RefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedError";
  }
}

/** uids that only ever belong to rack sandboxes (61000 jobs, 61001 the W5/runner user). */
export const SANDBOX_UIDS: ReadonlySet<number> = new Set([JOB_USER, RUNNER_USER].map((u) => Number(u.split(":")[0])));
/** The hostname every job container gets (SANDBOX.md "Each job's container"). */
export const SANDBOX_HOSTNAME = "sdrr-job";
/** Files container runtimes create inside a container. */
const CONTAINER_MARKERS = ["/.dockerenv", "/run/.containerenv"];

/** Why this process must not scan/enroll, or null when a person may. */
export function personOnlyRefusal(d: Pick<ScanDeps, "isTTY" | "env" | "uid" | "hostname" | "exists">, what: string): string | null {
  for (const v of ["CI", "GITHUB_ACTIONS"]) {
    const val = d.env[v];
    if (val !== undefined && val !== "") {
      return `${what} refuses to run in CI (${v} is set): only a person on their own network may run it (THREAT-MODEL rule 6).`;
    }
  }
  const uid = d.uid();
  if (uid !== null && SANDBOX_UIDS.has(uid)) {
    return `${what} refuses to run as a rack sandbox identity (uid ${uid}).`;
  }
  if (d.hostname() === SANDBOX_HOSTNAME) {
    return `${what} refuses to run inside a rack job (hostname ${SANDBOX_HOSTNAME}).`;
  }
  const marker = CONTAINER_MARKERS.find((m) => d.exists(m));
  if (marker) {
    return `${what} refuses to run inside a container (${marker} exists): run it on the machine itself.`;
  }
  if (!d.isTTY()) {
    return `${what} refuses to run without a terminal (stdin isn't a TTY): a person has to type it.`;
  }
  return null;
}

export function requirePerson(d: Pick<ScanDeps, "isTTY" | "env" | "uid" | "hostname" | "exists">, what: string): void {
  const why = personOnlyRefusal(d, what);
  if (why) throw new RefusedError(why);
}
