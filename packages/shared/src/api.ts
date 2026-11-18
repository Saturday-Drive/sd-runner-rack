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
import { array, bool, int, literal, nullable, num, object, str, type Validator } from "./validate.ts";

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

/** Every error response: a stable code plus a human message. */
export interface ErrorResponse { error: string; message: string }
export const errorResponse: Validator<ErrorResponse> = object({
  error: str({ min: 1, max: 64, pattern: /^[a-z][a-z0-9_]*$/ }),
  message: str({ max: 500 }),
});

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

export interface JitRequest { slot: number }
export const jitRequest: Validator<JitRequest> = object({ slot: int({ min: 0, max: 15 }) });

export interface JitResponse {
  runner_name: string;
  labels: string[];
  /** GitHub's encoded_jit_config: single use, passed to the container as an env var only. */
  encoded_jit_config: string;
  expires_at: string;
}
export const jitResponse: Validator<JitResponse> = object({
  runner_name: runnerNameV,
  labels: array(label, { min: 1, max: 32, unique: true }),
  encoded_jit_config: str({ min: 1, max: 16384, pattern: /^[A-Za-z0-9+/=_-]+$/ }),
  expires_at: isoTime,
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
}
export const heartbeatRequest: Validator<HeartbeatRequest> = object({
  healthy: bool,
  isolation: literal("ok", "failed"),
  detail: str({ max: 500 }),
  runner_version: str({ min: 1, max: 32, pattern: /^\d+\.\d+\.\d+$/ }),
  flavors: array(literal(...FLAVORS), { max: FLAVORS.length, unique: true }) as Validator<Flavor[]>,
});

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

export interface MachineSummary {
  machine_id: string;
  owner: string;
  status: MachineStatus;
  labels: string[];
  runtime: string;
  last_seen: string | null;
  enrolled_at: string;
}
export const machineSummary: Validator<MachineSummary> = object({
  machine_id: machineId,
  owner: githubLogin,
  status: machineStatus,
  labels: array(label, { max: 32 }),
  runtime: str({ min: 1, max: 32 }),
  last_seen: nullable(isoTime),
  enrolled_at: isoTime,
});

export interface MachinesResponse { machines: MachineSummary[] }
export const machinesResponse: Validator<MachinesResponse> = object({
  machines: array(machineSummary, { max: 10000 }),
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
