/**
 * The broker client (docs/ARCHITECTURE.md "Broker API").
 *
 * Machine calls are signed with the per-machine Ed25519 key through the
 * shared contract (signRequest); every response is validated with the
 * shared validators before use: the agent never trusts the network. The
 * agent never sends a runner group, labels or a name: the broker decides
 * those (the request types don't even have fields for them).
 *
 * HTTPS only. `fetch` is injected for tests.
 */

import {
  type EnrollFinishRequest, type EnrollFinishResponse, type EnrollStartRequest, type EnrollStartResponse,
  type HeartbeatRequest, type HeartbeatResponse, type JitResponse, type LogsRequest, type LogsResponse,
  type RevokeResponse, type Validator, type ClientIdResponse, type MachinesResponse,
  clientIdResponse, machinesResponse, enrollFinishResponse, enrollStartResponse, errorResponse, fromBase64Url, heartbeatResponse, jitResponse,
  logsResponse, revokeResponse, signRequest, toBase64Url, utf8,
} from "@sdrr/shared";

/**
 * Every outbound request of the agent goes through this shape, and it says
 * `redirect: "manual"` (required by the type): a 3xx is an answer we treat
 * as an error, never a hop to wherever the Location points (another host
 * would get the signed request or the GitHub user token).
 */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: "manual" }) =>
  Promise<{ status: number; text(): Promise<string>; body?: ReadableStream<Uint8Array> | null }>;

/** The largest response body the agent reads (broker and GitHub device flow). */
export const MAX_RESPONSE = 1024 * 1024;

export class ResponseTooLarge extends Error {}

/**
 * A response body as text, read through a cap: past `max` bytes the stream
 * is cancelled (the connection is dropped) and ResponseTooLarge is thrown,
 * so a huge or endless body never sits in memory. A real fetch Response
 * always has `body`; only a minimal stand-in without one (tests) is read
 * with text(), and its length checked after.
 */
export async function readCapped(res: { text(): Promise<string>; body?: ReadableStream<Uint8Array> | null }, max = MAX_RESPONSE): Promise<string> {
  if (!res.body) {
    const t = await res.text();
    if (Buffer.byteLength(t) > max) throw new ResponseTooLarge(`response over ${max} bytes`);
    return t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLarge(`response over ${max} bytes: stopped reading`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** True for a redirect status: never followed, always an error. */
export const isRedirect = (status: number) => status >= 300 && status <= 399;

export class BrokerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(`broker ${status} ${code}: ${message}`);
    this.status = status;
    this.code = code;
  }
}

export interface MachineIdentity { machineId: string; privateKey: string }


export class BrokerClient {
  readonly baseUrl: string;
  private readonly fetch: FetchLike;
  private readonly id: MachineIdentity | null;
  private readonly timeoutMs: number;

  constructor(o: { baseUrl: string; fetch?: FetchLike; identity?: MachineIdentity | null; timeoutMs?: number }) {
    const u = new URL(o.baseUrl);
    if (u.protocol !== "https:") throw new Error(`broker URL must be https, got ${u.protocol}`);
    if (u.pathname !== "/" || u.search || u.hash || u.username || u.password) throw new Error("broker URL must be a bare https origin");
    this.baseUrl = u.origin;
    this.fetch = o.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.id = o.identity ?? null;
    this.timeoutMs = o.timeoutMs ?? 30_000;
  }

  private async call<T>(method: string, path: string, body: unknown, validate: Validator<T>, auth: "machine" | { bearer: string } | "none"): Promise<T> {
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = { "accept": "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (auth === "machine") {
      if (!this.id) throw new Error("this broker client has no machine identity");
      Object.assign(headers, await signRequest({ machineId: this.id.machineId, privateKey: this.id.privateKey, method, path, body: text }));
    } else if (auth !== "none") {
      headers["authorization"] = `Bearer ${auth.bearer}`;
    }
    const res = await this.fetch(this.baseUrl + path, {
      method, headers, body: body === undefined ? undefined : text, signal: AbortSignal.timeout(this.timeoutMs), redirect: "manual",
    });
    if (isRedirect(res.status)) throw new BrokerError(res.status, "http_error", `the broker answered with a redirect (HTTP ${res.status}): not followed`);
    let raw: string;
    try { raw = await readCapped(res); } catch (e) {
      if (e instanceof ResponseTooLarge) throw new BrokerError(res.status, "response_too_large", e.message);
      throw e;
    }
    let json: unknown;
    try { json = raw ? JSON.parse(raw) : null; } catch { throw new BrokerError(res.status, "bad_json", "the broker didn't return JSON"); }
    if (res.status < 200 || res.status > 299) {
      const e = errorResponse(json);
      throw e.ok ? new BrokerError(res.status, e.value.error, e.value.message) : new BrokerError(res.status, "http_error", `HTTP ${res.status}`);
    }
    const v = validate(json);
    if (!v.ok) throw new BrokerError(res.status, "bad_response", v.error);
    return v.value;
  }

  /** One JIT config for this machine's slot. */
  jit(slot: number): Promise<JitResponse> { return this.call("POST", "/jit", { slot }, jitResponse, "machine"); }
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse> { return this.call("POST", "/heartbeat", req, heartbeatResponse, "machine"); }
  logs(req: LogsRequest): Promise<LogsResponse> { return this.call("POST", "/logs", req, logsResponse, "machine"); }
  /** Revoke THIS machine (sdrr remove). */
  revokeSelf(reason: string): Promise<RevokeResponse> {
    if (!this.id) throw new Error("this broker client has no machine identity");
    return this.call("POST", `/machines/${this.id.machineId}/revoke`, { reason }, revokeResponse, "machine");
  }
  enrollStart(req: EnrollStartRequest): Promise<EnrollStartResponse> { return this.call("POST", "/enroll/start", req, enrollStartResponse, "none"); }
  enrollFinish(req: EnrollFinishRequest, userToken: string): Promise<EnrollFinishResponse> {
    return this.call("POST", "/enroll/finish", req, enrollFinishResponse, { bearer: userToken });
  }
  /** The GitHub App's public client id (for `sdrr rack`'s device flow). */
  clientId(): Promise<ClientIdResponse> { return this.call("GET", "/client-id", undefined, clientIdResponse, "none"); }
  /** Every machine with its versions and rack-config standing (org members; `sdrr rack`). */
  machines(userToken: string): Promise<MachinesResponse> { return this.call("GET", "/machines", undefined, machinesResponse, { bearer: userToken }); }
}

/** Proof of possession for /enroll/finish: Ed25519 signature of the UTF-8 enrollment id. */
export async function enrollmentProof(privateKey: string, enrollmentId: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", fromBase64Url(privateKey), { name: "Ed25519" }, false, ["sign"]);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, utf8(enrollmentId))));
}
