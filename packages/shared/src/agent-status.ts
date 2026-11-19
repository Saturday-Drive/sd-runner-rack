/**
 * The agent's status file (docs/INSTALL.md "Day to day"): the contract
 * between the root `sdrr-agent` service, which writes it, and `sdrr status`,
 * which reads it WITHOUT root.
 *
 * It lives in its own world-readable directory (/run/sdrr-status, 0755, file
 * 0644), so it must never hold a secret. This validator is the guard on both
 * sides: the agent validates before every write (and doesn't write a file
 * that fails), the CLI validates what it reads (a file that fails is shown
 * as invalid, never printed raw).
 *
 * How a token can't get in:
 *   - every field except `problems` is a fixed vocabulary (literals) or a
 *     tight pattern (machine id, runner name, ISO time), none of which a
 *     token, a JIT config or a key can match;
 *   - `problems` is free text, so the agent redacts it first (its redact()
 *     turns token-like text into `[REDACTED:<kind>]`), and this validator
 *     refuses any problem that still looks like a token (looksLikeSecret),
 *     or that carries control characters. Redaction is the agent's job; the
 *     validator makes "forgot to redact" fail closed instead of leaking.
 * Strict, like every validator here: unknown fields are refused.
 */

import { FLAVORS, type Flavor } from "./constants.ts";
import { MACHINE_ID_RE, MAX_SLOTS, parseRunnerName } from "./labels.ts";
import { MACHINE_STATUSES, type MachineStatus } from "./status.ts";
import { AGENT_VERSION_RE, COMMIT_RE, RACK_HASH_RE } from "./rack-config.ts";
import { array, bool, err, int, literal, nullable, object, objectWithOptional, ok, parseJson, str, type Result, type Validator } from "./validate.ts";

/** World-readable, secret-free: only status.json lives here (never inside the root-only /run/sdrr). */
export const AGENT_STATUS_DIR = "/run/sdrr-status";
export const AGENT_STATUS_FILE = `${AGENT_STATUS_DIR}/status.json`;

export const SLOT_STATES = ["starting", "checking", "warm", "running", "cleaning", "paused", "unhealthy", "backoff"] as const;
export type SlotState = (typeof SLOT_STATES)[number];

export interface AgentSlotStatus { slot: number; state: SlotState; runner_name: string | null; since: string }

export interface AgentStatus {
  schema: 1;
  updated_at: string;
  machine_id: string;
  health: "healthy" | "unhealthy" | "starting";
  isolation: "ok" | "failed" | "unknown";
  /** Redacted, printable, one line each. */
  problems: string[];
  paused: boolean;
  broker_status: MachineStatus | null;
  runtime: string;
  flavors: Flavor[];
  slots: AgentSlotStatus[];
  /**
   * What this machine runs: the agent version and commit, and the rack
   * config it enforces (config/rack.json version and hash). Optional only so
   * a status file from an older agent still reads.
   */
  versions?: AgentVersions;
}

export interface AgentVersions { agent: string; commit: string | null; rack_config_version: number; rack_config_hash: string }

export const agentVersions: Validator<AgentVersions> = object({
  agent: str({ min: 5, max: 14, pattern: AGENT_VERSION_RE }),
  commit: nullable(str({ min: 40, max: 64, pattern: COMMIT_RE })),
  rack_config_version: int({ min: 1, max: 1_000_000 }),
  rack_config_hash: str({ min: 64, max: 64, pattern: RACK_HASH_RE }),
});

/** Longest problem line accepted (the agent cuts them at 300 printable chars; redaction markers can add a little). */
export const MAX_PROBLEM_CHARS = 1000;
export const MAX_PROBLEMS = 50;

/**
 * Patterns of secrets that must never be in a world-readable file. Kept in
 * step with the agent's redact() rules, which replace every one of these
 * with `[REDACTED:<kind>]` (and that marker never matches any of them).
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:Bearer|Basic|token)\s+(?!\[REDACTED:)[A-Za-z0-9._~+/=-]{12,}/i,
  /\b(?:ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|GITHUB_TOKEN|SDRR_JIT_CONFIG)\s*[=:]\s*(?!\[REDACTED:)\S/,
  /"(?:AccessToken|accessToken|access_token|token|Token|jitconfig|encoded_jit_config|privateKey|private_key)"\s*:\s*"(?!\[REDACTED:)[^"]/,
  // An encoded JIT config or a key: a long unbroken base64 run (redact()'s "blob" rule).
  /[A-Za-z0-9+/]{200,}/,
];

/** Does `s` look like it carries a credential? (Over-matching is fine: the line is then refused.) */
export function looksLikeSecret(s: string): boolean {
  return SECRET_PATTERNS.some((re) => re.test(s));
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

const problem: Validator<string> = (v, path) => {
  const r = str({ max: MAX_PROBLEM_CHARS })(v, path);
  if (!r.ok) return r;
  if (CONTROL.test(r.value)) return err(`${path}: control characters aren't allowed`);
  if (looksLikeSecret(r.value)) return err(`${path}: looks like it carries a credential (redact it first)`);
  return r;
};

const isoTime = str({ min: 20, max: 30, pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/ });

const runnerNameV: Validator<string> = (v, path) => {
  const r = str({ min: 5, max: 64 })(v, path);
  if (!r.ok) return r;
  return parseRunnerName(r.value) ? r : err(`${path}: not a rack runner name`);
};

const slotV: Validator<AgentSlotStatus> = object({
  slot: int({ min: 0, max: MAX_SLOTS - 1 }),
  state: literal(...SLOT_STATES),
  runner_name: nullable(runnerNameV),
  since: isoTime,
});

export const agentStatus: Validator<AgentStatus> = (v, path) => {
  const r = objectWithOptional({
    schema: literal(1),
    updated_at: isoTime,
    machine_id: str({ pattern: MACHINE_ID_RE }),
    health: literal("healthy", "unhealthy", "starting"),
    isolation: literal("ok", "failed", "unknown"),
    problems: array(problem, { max: MAX_PROBLEMS }),
    paused: bool,
    broker_status: nullable(literal(...MACHINE_STATUSES)),
    runtime: str({ min: 1, max: 32, pattern: /^[a-z0-9-]+$/ }),
    flavors: array(literal(...FLAVORS), { max: FLAVORS.length, unique: true }) as Validator<Flavor[]>,
    slots: array(slotV, { max: MAX_SLOTS }),
    versions: agentVersions,
  }, ["versions"])(v, path);
  if (!r.ok) return r;
  // Each slot once, in order (0, 1, ...): what the agent writes.
  if (r.value.slots.some((s, i) => s.slot !== i)) return err(`${path ? `${path}.` : ""}slots: must be numbered 0..n-1 in order`);
  return ok(r.value as AgentStatus);
};

/** Parse the status file's text (never throws). */
export function parseAgentStatus(text: string): Result<AgentStatus> {
  return parseJson(text, agentStatus);
}
