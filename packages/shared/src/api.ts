/**
 * The broker API contract (docs/ARCHITECTURE.md "Broker API (draft)").
 *
 * One request/response pair per endpoint, each with a strict validator. The
 * broker validates every request body; the agent and CLI validate every
 * response. Field names are snake_case on the wire.
 *
 * | Method | Path                     | Auth                                  |
 * |--------|--------------------------|---------------------------------------|
 * | POST   | /enroll/start            | none (rate-limited)                   |
 * | POST   | /enroll/finish           | GitHub user token (org member)        |
 * | POST   | /machines/{id}/approve   | GitHub user token (runner-rack-admins)|
 * | POST   | /jit                     | machine signature, approved only      |
 * | POST   | /heartbeat               | machine signature                     |
 * | POST   | /machines/{id}/revoke    | machine signature, owner, or admin    |
 * | GET    | /machines                | GitHub user token (org member)        |
 * | GET    | /capacity?labels=…       | GitHub Actions OIDC token (hosted job)|
 * | POST   | /logs                    | machine signature                     |
 * | GET    | /logs/{runner}           | GitHub user token (runner-rack-admins)|
 * | GET    | /health                  | GitHub user token (org member)        |
 * | GET    | /client-id               | none (rate-limited; public value)     |
 *
 * /heartbeat is an addition to the draft: it's where "unhealthy" and
 * "last seen" come from (THREAT-MODEL "Things to check regularly").
 *
 * Enrollment and GitHub's device flow: /enroll/start returns the GitHub App's
 * client id; the CLI runs the device flow with GitHub itself, then sends the
 * user token to /enroll/finish. The broker uses that token once (org
 * membership check) and never stores it. The machine proves it holds the
 * private key by signing the enrollment id.
 */

import { MACHINE_STATUSES, type MachineStatus } from "./status.ts";
import { FLAVORS, type Flavor } from "./constants.ts";
import { MACHINE_ID_RE, type HardwareFacts } from "./labels.ts";
import { array, bool, int, literal, nullable, num, object, objectWithOptional, str, type Validator } from "./validate.ts";
import { AGENT_VERSION_RE, COMMIT_RE, RACK_HASH_RE } from "./rack-config.ts";
import { decodeJitConfig, runnerConfigWire, runnerConfigWireV, type RunnerConfigWire } from "./jit.ts";

// ---------------------------------------------------------------- shared pieces

const b64url = (min: number, max: number) => str({ min, max, pattern: /^[A-Za-z0-9_-]+$/ });
const isoTime = str({ min: 20, max: 30, pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/ });
const machineId = str({ pattern: MACHINE_ID_RE });
const runnerNameV = str({ min: 5, max: 64, pattern: /^sdrr-[a-z2-7]{10}-\d{1,2}-[1-9]\d{0,8}$/ });
const label = str({ min: 1, max: 64, pattern: /^[a-z0-9][a-z0-9-]*$/ });
const githubLogin = str({ min: 1, max: 39, pattern: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/ });

export const hardwareFacts: Validator<HardwareFacts> = object({
  arch: literal("x64", "arm64"),
  cpus: int({ min: 1, max: 1024 }),
  ram_gib: num({ min: 0.5, max: 16384 }),
  x64_level: nullable(literal("v2", "v3")),
  ssd: bool,
  flavors: array(literal(...FLAVORS), { max: FLAVORS.length, unique: true }) as Validator<Flavor[]>,
});

export const machineStatus: Validator<MachineStatus> = literal(...MACHINE_STATUSES);

/**
 * Every error code the broker sends, with its HTTP status. Callers branch on
 * the code, never on the message. The agent's handling (ARCHITECTURE "Job
 * lifecycle"):
 *   slot_busy (409)      the slot's previous runner is still registered or a
 *                        JIT for it is being created: wait and retry the slot
 *   rack_paused (503)    the watchdog stopped minting (or the group isn't
 *                        configured): back off, keep heartbeating
 *   rack_full (503)      the rack-wide runner ceiling is reached: back off
 *   rate_limited (429)   back off
 *   unauthorized/forbidden (401/403)  this machine isn't approved (or was
 *                        revoked): stop asking for jobs, report
 *   outdated (409)       the machine runs another rack config or an agent
 *                        older than the rack's minimum (rack-config.ts
 *                        rackStanding): no job for this slot; the machine is
 *                        NOT refused. It holds and shows the fix
 *                        (./setup.sh update), and asks again later: the
 *                        broker may be the one behind (deployed after the
 *                        machine updated)
 *   slot_out_of_range (409)  /jit for a slot at or beyond slotsFor(the RAM
 *                        recorded at enrollment): the machine is fine, that
 *                        slot isn't one of its slots (live RAM grew since
 *                        enrollment). Not retryable. Its own code so the
 *                        agent can stop asking for that slot (sticky)
 *                        instead of flapping health (#40 B2: the agent side
 *                        is a separate change; until it lands the agent
 *                        treats this code as a fault)
 */
export const ERROR_HTTP_STATUS = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  method_not_allowed: 405,
  conflict: 409,
  slot_busy: 409,
  outdated: 409,
  slot_out_of_range: 409,
  too_large: 413,
  rate_limited: 429,
  github_error: 502,
  storage_error: 502,
  not_configured: 503,
  rack_paused: 503,
  rack_full: 503,
  internal: 500,
} as const;
export type BrokerErrorCode = keyof typeof ERROR_HTTP_STATUS;
export const BROKER_ERROR_CODES = Object.keys(ERROR_HTTP_STATUS) as BrokerErrorCode[];

/** Every error response: a stable code plus a human message. */
export interface ErrorResponse { error: BrokerErrorCode; message: string }
export const errorResponse: Validator<ErrorResponse> = object({
  error: literal(...BROKER_ERROR_CODES),
  message: str({ max: 500 }),
});

/** Codes after which the agent retries later (the machine itself is fine). */
export function isRetryableBrokerError(code: BrokerErrorCode): boolean {
  return code === "slot_busy" || code === "rack_paused" || code === "rack_full" || code === "rate_limited"
    || code === "github_error" || code === "storage_error" || code === "internal";
}

// ---------------------------------------------------------------- POST /enroll/start

export interface EnrollStartRequest {
  /** Raw Ed25519 public key, base64url (43 chars). */
  public_key: string;
  facts: HardwareFacts;
  /** The agent's sandbox runtime ("gvisor" | "kata-qemu" | ...), recorded for labels/ops. */
  runtime: string;
}
export const enrollStartRequest: Validator<EnrollStartRequest> = object({
  public_key: b64url(43, 43),
  facts: hardwareFacts,
  runtime: str({ min: 1, max: 32, pattern: /^[a-z0-9-]+$/ }),
});

export interface EnrollStartResponse {
  enrollment_id: string;
  machine_id: string;
  /** GitHub App client id for the device flow (public, not a secret). */
  github_client_id: string;
  expires_at: string;
}
export const enrollStartResponse: Validator<EnrollStartResponse> = object({
  enrollment_id: b64url(16, 64),
  machine_id: machineId,
  github_client_id: str({ min: 1, max: 64, pattern: /^[A-Za-z0-9.]+$/ }),
  expires_at: isoTime,
});

// ---------------------------------------------------------------- POST /enroll/finish

export interface EnrollFinishRequest {
  enrollment_id: string;
  /** Ed25519 signature of the UTF-8 enrollment id with the machine key: proof of possession. */
  proof: string;
}
export const enrollFinishRequest: Validator<EnrollFinishRequest> = object({
  enrollment_id: b64url(16, 64),
  proof: b64url(86, 86),
});

export interface EnrollFinishResponse { machine_id: string; owner: string; status: "pending" }
export const enrollFinishResponse: Validator<EnrollFinishResponse> = object({
  machine_id: machineId,
  owner: githubLogin,
  status: literal("pending"),
});

// ---------------------------------------------------------------- POST /machines/{id}/approve

export interface ApproveResponse { machine_id: string; status: "approved"; approved_by: string }
export const approveResponse: Validator<ApproveResponse> = object({
  machine_id: machineId,
  status: literal("approved"),
  approved_by: githubLogin,
});

// ---------------------------------------------------------------- POST /jit

/** How long after minting a JIT config must be used (the /jit expires_at). */
export const JIT_USE_WITHIN_S = 600;

export interface JitRequest { slot: number }
export const jitRequest: Validator<JitRequest> = object({ slot: int({ min: 0, max: 15 }) });

export interface JitResponse {
  runner_name: string;
  labels: string[];
  /**
   * GitHub's encoded_jit_config: single use. It must never appear in any
   * process's argv on the host (readable by every local user via /proc):
   * the agent decodes it (decodeJitConfig) and writes the runner's config
   * files into the job's own `_cfg` scratch; no argv, no environment.
   */
  encoded_jit_config: string;
  /**
   * When the broker stops considering this runner "being created": the agent
   * must start the runner before then (JIT_USE_WITHIN_S after minting). A
   * runner that never comes online is deleted by the broker afterwards.
   */
  expires_at: string;
}
export const jitResponse: Validator<JitResponse> = object({
  runner_name: runnerNameV,
  labels: array(label, { min: 1, max: 32, unique: true }),
  encoded_jit_config: str({ min: 1, max: 16384, pattern: /^[A-Za-z0-9+/=_-]+$/ }),
  expires_at: isoTime,
});

/**
 * What root gets for a /jit (over the agent socket, ipc.ts): the broker's
 * runner name, labels and deadline as validated, and instead of the encoded
 * JIT config the runner's three config files as opaque bytes. The NET side
 * decodes the config (decodeJitConfig) and refuses a bad one; root only
 * checks this shape and writes the bytes unread (#40).
 */
export interface RunnerJit {
  runner_name: string;
  labels: string[];
  expires_at: string;
  runner_config: RunnerConfigWire;
}
export const runnerJit: Validator<RunnerJit> = object({
  runner_name: runnerNameV,
  labels: array(label, { min: 1, max: 32, unique: true }),
  expires_at: isoTime,
  runner_config: runnerConfigWireV,
});

/** Net side: a validated /jit answer as what root gets. Throws JitConfigError (nothing is sent to root) on a config decodeJitConfig refuses. */
export function runnerJitOf(j: JitResponse): RunnerJit {
  return { runner_name: j.runner_name, labels: [...j.labels], expires_at: j.expires_at, runner_config: runnerConfigWire(decodeJitConfig(j.encoded_jit_config)) };
}

// ---------------------------------------------------------------- GET /health

/** The watchdog's last comparison of the real runner group with config/runner-group.json. */
export interface WatchdogVerdict { ok: boolean; problems: string[]; checked_at: string }
export const watchdogVerdict: Validator<WatchdogVerdict> = object({
  ok: bool,
  problems: array(str({ max: 500 }), { max: 200 }),
  checked_at: isoTime,
});

export interface HealthResponse {
  /** null until the watchdog has run once. */
  watchdog: WatchdogVerdict | null;
  minting: { allowed: boolean; reason: string };
  /** Alert deliveries that failed (they are audited, never silent). */
  alerts: { last_failure_at: string | null; failures: number };
  pending_machines: number;
  open_runners: number;
}
export const healthResponse: Validator<HealthResponse> = object({
  watchdog: nullable(watchdogVerdict),
  minting: object({ allowed: bool, reason: str({ max: 500 }) }),
  alerts: object({ last_failure_at: nullable(isoTime), failures: int({ min: 0 }) }),
  pending_machines: int({ min: 0 }),
  open_runners: int({ min: 0 }),
});

// ---------------------------------------------------------------- POST /heartbeat

export interface HeartbeatRequest {
  healthy: boolean;
  isolation: "ok" | "failed";
  /** Free text for admins (failed check names); never job output. */
  detail: string;
  runner_version: string;
  /** Image flavors present now (may change after a background pull). */
  flavors: Flavor[];
  /**
   * The agent's version (packages/agent/package.json), its commit (null when
   * it runs from a checkout without a COMMIT file: development only) and the
   * hash of the config/rack.json it enforces (rack-config.ts). Optional on
   * the wire ONLY so an agent from before this check is still understood:
   * the broker records such a machine as outdated and mints nothing for it.
   */
  agent_version?: string;
  agent_commit?: string | null;
  rack_config_hash?: string;
}
export const heartbeatRequest: Validator<HeartbeatRequest> = objectWithOptional({
  healthy: bool,
  isolation: literal("ok", "failed"),
  detail: str({ max: 500 }),
  runner_version: str({ min: 1, max: 32, pattern: /^\d+\.\d+\.\d+$/ }),
  flavors: array(literal(...FLAVORS), { max: FLAVORS.length, unique: true }) as Validator<Flavor[]>,
  agent_version: str({ min: 5, max: 14, pattern: AGENT_VERSION_RE }),
  agent_commit: nullable(str({ min: 40, max: 64, pattern: COMMIT_RE })),
  rack_config_hash: str({ min: 64, max: 64, pattern: RACK_HASH_RE }),
}, ["agent_version", "agent_commit", "rack_config_hash"]);

export interface HeartbeatResponse { status: MachineStatus; paused_by_watchdog: boolean }
export const heartbeatResponse: Validator<HeartbeatResponse> = object({
  status: machineStatus,
  paused_by_watchdog: bool,
});

// ---------------------------------------------------------------- POST /machines/{id}/revoke

export interface RevokeRequest { reason: string }
export const revokeRequest: Validator<RevokeRequest> = object({ reason: str({ max: 500 }) });

export interface RevokeResponse { machine_id: string; status: "revoked"; runners_deleted: number }
export const revokeResponse: Validator<RevokeResponse> = object({
  machine_id: machineId,
  status: literal("revoked"),
  runners_deleted: int({ min: 0, max: 1000 }),
});

// ---------------------------------------------------------------- GET /machines

/**
 * Is the machine on the rack's configuration (rack-config.ts rackStanding)?
 * "no_rack_config" when the broker has no published config/rack.json to
 * compare with (then no machine gets jobs).
 */
export const RACK_CONFIG_STANDINGS = ["current", "outdated", "no_rack_config"] as const;
export type RackConfigStanding = (typeof RACK_CONFIG_STANDINGS)[number];

export interface MachineSummary {
  machine_id: string;
  owner: string;
  status: MachineStatus;
  labels: string[];
  runtime: string;
  last_seen: string | null;
  enrolled_at: string;
  /** From the last heartbeat (null: never reported). */
  agent_version: string | null;
  agent_commit: string | null;
  rack_config_hash: string | null;
  runner_version: string | null;
  rack_config: RackConfigStanding;
}
export const machineSummary: Validator<MachineSummary> = object({
  machine_id: machineId,
  owner: githubLogin,
  status: machineStatus,
  labels: array(label, { max: 32 }),
  runtime: str({ min: 1, max: 32 }),
  last_seen: nullable(isoTime),
  enrolled_at: isoTime,
  agent_version: nullable(str({ min: 5, max: 14, pattern: AGENT_VERSION_RE })),
  agent_commit: nullable(str({ min: 40, max: 64, pattern: COMMIT_RE })),
  rack_config_hash: nullable(str({ min: 64, max: 64, pattern: RACK_HASH_RE })),
  runner_version: nullable(str({ min: 1, max: 32, pattern: /^\d+\.\d+\.\d+$/ })),
  rack_config: literal(...RACK_CONFIG_STANDINGS),
});

export interface MachinesResponse { machines: MachineSummary[] }
export const machinesResponse: Validator<MachinesResponse> = object({
  machines: array(machineSummary, { max: 10000 }),
});

// ---------------------------------------------------------------- GET /client-id

/**
 * The GitHub App's client id, for the device flow of `sdrr rack` (an
 * admin view that needs a user token, not an enrollment). Public, not a
 * secret: GitHub shows it on the App page.
 */
export interface ClientIdResponse { github_client_id: string }
export const clientIdResponse: Validator<ClientIdResponse> = object({
  github_client_id: str({ min: 1, max: 64, pattern: /^[A-Za-z0-9.]+$/ }),
});

// ---------------------------------------------------------------- GET /capacity

/** `labels` query value: comma-separated labels. */
export function parseCapacityLabels(q: string | null): string[] | null {
  if (!q) return null;
  const parts = q.split(",");
  if (parts.length > 32) return null;
  const v = array(label, { min: 1, max: 32, unique: true })(parts);
  return v.ok ? v.value : null;
}

export interface CapacityResponse { labels: string[]; idle: number }
export const capacityResponse: Validator<CapacityResponse> = object({
  labels: array(label, { min: 1, max: 32 }),
  idle: int({ min: 0, max: 100000 }),
});

// ---------------------------------------------------------------- POST /logs

/** Max decoded size of one log upload (a runner's _diag, gzipped). */
export const MAX_LOG_BYTES = 8 * 1024 * 1024;

export interface LogsRequest {
  runner_name: string;
  /** gzip of a tar of `_diag`, token-like strings already removed by the agent. */
  content_base64: string;
  sha256: string;
}
export const logsRequest: Validator<LogsRequest> = object({
  runner_name: runnerNameV,
  // base64 of MAX_LOG_BYTES is 4/3 larger.
  content_base64: str({ min: 4, max: Math.ceil((MAX_LOG_BYTES * 4) / 3) + 4, pattern: /^[A-Za-z0-9+/]+={0,2}$/ }),
  sha256: str({ pattern: /^[0-9a-f]{64}$/ }),
});

export interface LogsResponse { stored: true; expires_at: string }
export const logsResponse: Validator<LogsResponse> = object({ stored: literal(true), expires_at: isoTime });
