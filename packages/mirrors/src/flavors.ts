/**
 * The image flavor contract (images/flavors.json), validated. The agent (M4)
 * reads this to start a job container from a flavor:
 *   - run as `user` with a read-only root and a fresh scratch volume mounted
 *     on each of `writablePaths`;
 *   - decode the broker's JIT config and write EVERY file it holds into
 *     `configDir` (it must hold exactly `jitConfigFiles`; anything else, or a
 *     missing one, means don't start: fail closed), then start
 *     `runnerCommand` with no --jitconfig argument, so the one-time config
 *     never appears on a command line (images/flavors.Dockerfile explains why);
 *   - advertise `label` only when the image is present locally (CACHING.md).
 * Digests stay null until images.yml publishes a build and a reviewed PR pins
 * them; the agent refuses a flavor without one (`flavorImage`).
 *
 * Two runner versions, on purpose (docs/ARCHITECTURE.md "Runner version
 * lifecycle"): `runnerVersion` is what images/flavors.Dockerfile builds now
 * (moved by the watch-runner PR); `pinnedRunnerVersion` is the runner inside
 * the images at the pinned `digest`s, and moves only with them (the
 * digest-pins PR, config/bump-pins.ts). Between those two PRs they differ;
 * the rack keeps running, and reporting, the pinned one.
 */

import { FLAVORS, JOB_USER, type Flavor } from "@sdrr/shared";
import { DIGEST } from "./catalog.ts";

export interface FlavorEntry { name: Flavor; target: string; image: string; label: string | null; digest: string | null }
export interface FlavorContract {
  schema: 1;
  dockerfile: string;
  registry: string;
  runnerVersion: string;
  pinnedRunnerVersion: string;
  user: string;
  writablePaths: string[];
  configDir: string;
  jitConfigFiles: string[];
  runnerCommand: string[];
  flavors: FlavorEntry[];
}

/** Compare two x.y.z versions numerically (-1, 0, 1). */
export function versionCmp(a: string, b: string): number {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Every problem with a parsed contract ([] = valid). */
export function flavorContractProblems(c: unknown): string[] {
  const p: string[] = [];
  if (!isObj(c)) return ["not an object"];
  const known = ["schema", "dockerfile", "registry", "runnerVersion", "pinnedRunnerVersion", "user", "writablePaths", "configDir", "jitConfigFiles", "runnerCommand", "flavors"];
  for (const k of Object.keys(c)) if (!known.includes(k)) p.push(`unknown key ${k}`);
  if (c.schema !== 1) p.push("schema must be 1");
  if (c.user !== JOB_USER) p.push(`user must be ${JOB_USER} (never a possible host account)`);
  if (typeof c.runnerVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(c.runnerVersion)) p.push("runnerVersion must be x.y.z");
  if (typeof c.pinnedRunnerVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(c.pinnedRunnerVersion)) p.push("pinnedRunnerVersion must be x.y.z");
  else if (typeof c.runnerVersion === "string" && /^\d+\.\d+\.\d+$/.test(c.runnerVersion) && versionCmp(c.pinnedRunnerVersion, c.runnerVersion) > 0) {
    p.push("pinnedRunnerVersion can't be newer than runnerVersion (the pinned images came from an older Dockerfile, never a newer one)");
  }
  if (!strs(c.writablePaths) || !(c.writablePaths as string[]).every((x) => x.startsWith("/"))) p.push("writablePaths must be absolute paths");
  if (typeof c.configDir !== "string" || !strs(c.writablePaths) || !(c.writablePaths as string[]).includes(c.configDir)) p.push("configDir must be one of writablePaths");
  if (!strs(c.jitConfigFiles) || !(c.jitConfigFiles as string[]).every((f) => /^\.[a-z_]+$/.test(f))) p.push("jitConfigFiles must be plain dot-file names");
  if (!strs(c.runnerCommand) || (c.runnerCommand as string[]).some((a) => /jitconfig/i.test(a))) p.push("runnerCommand must not pass --jitconfig");
  if (!Array.isArray(c.flavors)) return [...p, "flavors must be a list"];
  const names = c.flavors.map((f) => (isObj(f) ? f.name : undefined));
  if (JSON.stringify([...names].sort()) !== JSON.stringify([...FLAVORS].sort())) p.push(`flavors must be exactly ${FLAVORS.join(", ")}`);
  for (const f of c.flavors) {
    if (!isObj(f)) { p.push("flavor entry not an object"); continue; }
    const want = f.name === "base" ? null : `img-${String(f.name)}`;
    if (f.label !== want) p.push(`${String(f.name)}: label must be ${want === null ? "null (base carries no label)" : want}`);
    if (f.digest !== null && !(typeof f.digest === "string" && DIGEST.test(f.digest))) p.push(`${String(f.name)}: digest must be null or sha256:<64 hex>`);
    if (typeof f.image !== "string" || f.image !== `sdrr-${String(f.name)}`) p.push(`${String(f.name)}: image must be sdrr-<name>`);
  }
  return p;
}

export function parseFlavorContract(text: string): FlavorContract {
  const c: unknown = JSON.parse(text);
  const problems = flavorContractProblems(c);
  if (problems.length) throw new Error(`images/flavors.json is invalid: ${problems.join("; ")}`);
  return c as FlavorContract;
}

/** The pinned image reference for a flavor. Throws (fail closed) while it has no digest. */
export function flavorImage(c: FlavorContract, name: Flavor): string {
  const f = c.flavors.find((x) => x.name === name);
  if (!f) throw new Error(`unknown flavor ${name}`);
  if (!f.digest) throw new Error(`flavor ${name} has no pinned digest yet (publish with images.yml, then pin by reviewed PR)`);
  return `${c.registry}/${f.image}@${f.digest}`;
}

/**
 * Check a decoded JIT config before writing it (fail closed): exactly the
 * expected file names, each a non-empty base64 value. Returns the files to
 * write as [name, bytes].
 */
export function jitConfigFiles(c: FlavorContract, decoded: unknown): Array<[string, Uint8Array]> {
  if (!isObj(decoded)) throw new Error("JIT config is not an object");
  const keys = Object.keys(decoded).sort();
  const want = [...c.jitConfigFiles].sort();
  if (JSON.stringify(keys) !== JSON.stringify(want)) {
    throw new Error(`JIT config holds ${JSON.stringify(keys)}, expected exactly ${JSON.stringify(want)}`);
  }
  return keys.map((k) => {
    const v = decoded[k];
    if (typeof v !== "string" || v.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) throw new Error(`JIT config file ${k} is not base64`);
    return [k, Uint8Array.from(atob(v), (ch) => ch.charCodeAt(0))] as [string, Uint8Array];
  });
}
