/**
 * One rack configuration for every runner (docs/ARCHITECTURE.md "One rack
 * configuration").
 *
 * config/rack.json is the ONLY source of the rack-wide settings: broker URL,
 * runtime, runner version, digest-pinned images, networks, resolvers,
 * mirrors, limits. It carries a `rack_config_version` (an integer, bumped by
 * the reviewed PR that changes it) and a `min_agent_version` (x.y.z: agents
 * older than this get no jobs). Its identity is a content hash: SHA-256 of
 * the canonical JSON of the whole file (keys sorted at every level, no
 * whitespace), image digests included.
 *
 * Both sides compute the hash with this one function, from the same file in
 * the same commit:
 *   the agent   from the root-owned copy it runs (/opt/sdrr/agent/<v>/config/rack.json,
 *               copied from a clean commit by enroll or `sdrr update`);
 *   the broker  from the copy wrangler bundles at deploy time (deploys only
 *               from main), like config/runner-group.json.
 * Heartbeats report the agent's hash and version; /jit refuses a machine on
 * another hash or an older agent with `outdated` (rackStanding).
 *
 * `rack_config_version: 0` means "not published yet" (the broker is not
 * deployed or the image digests aren't pinned): such a file holds nothing
 * else but an optional `$comment`. Enroll stops on it, and the broker mints
 * nothing (fail closed), like runner-group.json's `group_id: null`.
 *
 * Runtime-neutral (WebCrypto only): runs in Node 22 and in the Worker.
 */

import { int, literal, objectWithOptional, str, type Result, type Validator } from "./validate.ts";
import { toHex } from "./encoding.ts";

/** An agent version: x.y.z (packages/agent/package.json). */
export const AGENT_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
/** A git commit id (SHA-1 or SHA-256 repositories). */
export const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** A rack config hash: SHA-256, lowercase hex. */
export const RACK_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * Canonical JSON: object keys sorted (by UTF-16 code units, like
 * Array.prototype.sort) at every level, arrays in order, no whitespace.
 * Only JSON values are accepted (what JSON.parse returns); anything else
 * throws, so a hash is never taken over something two sides could
 * serialise differently.
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("canonicalJson: not a finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object") {
    const keys = Object.keys(v as Record<string, unknown>).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  throw new Error(`canonicalJson: ${typeof v} is not a JSON value`);
}

/** The rack config hash: SHA-256 (hex) of canonicalJson(the parsed config/rack.json). */
export async function rackConfigHash(v: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(v));
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Compare two x.y.z versions numerically: <0, 0, >0. Throws on anything that isn't x.y.z. */
export function compareVersions(a: string, b: string): number {
  if (!AGENT_VERSION_RE.test(a) || !AGENT_VERSION_RE.test(b)) throw new Error(`not an x.y.z version: ${JSON.stringify(a)} / ${JSON.stringify(b)}`);
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

/** What the broker (and `sdrr rack`) compares every machine with. */
export interface RackExpectation {
  version: number;
  /** rackConfigHash of config/rack.json. */
  hash: string;
  /** Agents older than this get no jobs. */
  minAgentVersion: string;
}

/** The header every config/rack.json has; the rest is the agent's to validate (packages/agent config.ts). */
const unpublishedV = objectWithOptional({ $comment: str({ max: 2000 }), rack_config_version: literal(0) }, ["$comment"]);
const versionV: Validator<number> = int({ min: 0, max: 1_000_000 });
const minAgentV: Validator<string> = str({ min: 5, max: 14, pattern: AGENT_VERSION_RE });

/**
 * The broker's view of config/rack.json: null when it isn't published yet
 * (version 0), otherwise its version, minimum agent version and hash. A
 * malformed file is an error (the Worker refuses to start on it).
 */
export async function rackExpectation(raw: unknown): Promise<Result<RackExpectation | null>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "config/rack.json must be a JSON object" };
  const rec = raw as Record<string, unknown>;
  const v = versionV(rec.rack_config_version, "rack_config_version");
  if (!v.ok) return v;
  if (v.value === 0) {
    // Not published: nothing else may be in it, so a half-filled file can't look published.
    const u = unpublishedV(raw);
    return u.ok ? { ok: true, value: null } : { ok: false, error: `config/rack.json with rack_config_version 0 (not published) may hold only $comment: ${u.error}` };
  }
  const m = minAgentV(rec.min_agent_version, "min_agent_version");
  if (!m.ok) return m;
  let hash: string;
  try { hash = await rackConfigHash(raw); } catch (e) { return { ok: false, error: `config/rack.json: ${(e as Error).message}` }; }
  return { ok: true, value: { version: v.value, hash, minAgentVersion: m.value } };
}

/** What a machine last reported (null = an older agent that doesn't report it). */
export interface ReportedVersions { agent_version: string | null; rack_config_hash: string | null }

/**
 * Is a machine on the rack's configuration? `outdated` when its rack config
 * hash differs from the expected one, or its agent is older than the
 * minimum, or it never reported either (an agent from before this check).
 * The reason is safe to show (no secrets in it).
 */
export function rackStanding(m: ReportedVersions, e: RackExpectation): { standing: "current" | "outdated"; reason: string } {
  if (m.agent_version === null || m.rack_config_hash === null) {
    return { standing: "outdated", reason: "the agent doesn't report its version and rack config (an agent from before this check)" };
  }
  if (!AGENT_VERSION_RE.test(m.agent_version) || compareVersions(m.agent_version, e.minAgentVersion) < 0) {
    return { standing: "outdated", reason: `agent ${m.agent_version} is older than the rack's minimum ${e.minAgentVersion}` };
  }
  if (m.rack_config_hash !== e.hash) {
    return { standing: "outdated", reason: `rack config ${m.rack_config_hash.slice(0, 12)} isn't the rack's current ${e.hash.slice(0, 12)} (version ${e.version})` };
  }
  return { standing: "current", reason: `rack config version ${e.version}` };
}

/** The fix every `outdated` message carries (agent status, /jit error, sdrr rack). */
export const OUTDATED_FIX = "run ./setup.sh update on that machine";
