/**
 * The local protocol between the agent's two processes (docs/ARCHITECTURE.md
 * "Trust boundaries"):
 *
 *   sdrr-agent      root: nft, the rack engine, job and self-test containers,
 *                   scratch, the mirrors watchdog. Never talks to the broker
 *                   and never parses a broker response.
 *   sdrr-agent-net  the locked system user `sdrr-agent`: the machine key,
 *                   the broker client (/jit, /heartbeat, /logs), the status
 *                   file.
 *
 * Root LISTENS on a unix socket in a root-owned directory that only the
 * `sdrr-agent` group can enter (IPC_SOCKET_DIR, 0750 root:sdrr-agent;
 * socket 0660). Node can't read SO_PEERCRED, so the peer is authenticated
 * twice instead: by those filesystem permissions, and by a challenge the
 * net side must sign with the machine key (root knows only the PUBLIC half,
 * from agent.json). Until that hello verifies, nothing else is accepted.
 *
 * Then root sends requests and the net side answers them, over that one
 * connection. One JSON message per line, at most IPC_MAX_LINE bytes; every
 * message is validated strictly (unknown fields refused) on receipt. A
 * malformed, oversized or unexpected message closes the connection: every
 * request in flight fails, and a slot without an answer gets no job (fail
 * closed).
 *
 *   root asks            net answers
 *   jit {slot}           a RunnerJit: the broker's name, labels and deadline,
 *                        and the runner's three config files as opaque byte
 *                        blobs (the net side decoded and checked the JIT
 *                        config, decodeJitConfig; root checks only this
 *                        shape and writes the bytes unread), or an error
 *   heartbeat {body}     a validated HeartbeatResponse, or an error
 *   logs {entry}         ok once the broker stored that spool entry (the net
 *                        side reads it from the spool, which it can read but
 *                        not write; root deletes it afterwards)
 *   status {body}        ok once the status file is written
 *
 * The runner's credentials from the JIT config cross ONLY this socket (as
 * those three blobs; the encoded config itself never reaches root): never
 * argv, an environment or a log line. Root's only file of them is the job's
 * own `_cfg` scratch.
 *
 * Runtime-neutral (validators only): the socket code is in packages/agent.
 */

import { heartbeatRequest, heartbeatResponse, runnerJit, type HeartbeatRequest, type HeartbeatResponse, type RunnerJit } from "./api.ts";
import { agentStatus, looksLikeSecret, type AgentStatus } from "./agent-status.ts";
import { MACHINE_ID_RE } from "./labels.ts";
import { err, int, literal, nullable, object, str, type Result, type Validator } from "./validate.ts";

/** Root-owned, group sdrr-agent, 0750: the socket's directory. */
export const IPC_SOCKET_DIR = "/run/sdrr-agent";
export const IPC_SOCKET = `${IPC_SOCKET_DIR}/agent.sock`;
/** The locked system user the net side runs as (and its group). */
export const NET_USER = "sdrr-agent";
/** The largest line either side accepts (a JIT config is at most 16 KiB; a status file a few KiB). */
export const IPC_MAX_LINE = 64 * 1024;
/** Protocol version: both sides must speak exactly this. */
export const IPC_VERSION = 1;

/** A spool entry's file name (packages/agent spool.ts writes exactly these). */
export const SPOOL_ENTRY_RE = /^(\d{13})-(sdrr-[a-z2-7]{10}-\d{1,2}-[1-9]\d{0,8})\.tar\.gz$/;

/** The bytes the net side signs to prove it holds the machine key. */
export const ipcChallengeText = (nonce: string) => `sdrr-ipc-v${IPC_VERSION}:${nonce}`;

// ---------------------------------------------------------------- messages

export type IpcOp = "jit" | "heartbeat" | "logs" | "status";

export type RootMessage =
  | { v: 1; type: "challenge"; nonce: string }
  | { v: 1; type: "request"; id: number; op: "jit"; slot: number }
  | { v: 1; type: "request"; id: number; op: "heartbeat"; body: HeartbeatRequest }
  | { v: 1; type: "request"; id: number; op: "logs"; entry: string }
  | { v: 1; type: "request"; id: number; op: "status"; body: AgentStatus };

/** An error the net side reports: the broker's code and HTTP status when there was an answer, else a client-side code. */
export interface IpcError { code: string; status: number | null; message: string }

export type NetMessage =
  | { v: 1; type: "hello"; machine_id: string; signature: string }
  | { v: 1; type: "response"; id: number; ok: true; op: "jit"; jit: RunnerJit }
  | { v: 1; type: "response"; id: number; ok: true; op: "heartbeat"; heartbeat: HeartbeatResponse }
  | { v: 1; type: "response"; id: number; ok: true; op: "logs" | "status" }
  | { v: 1; type: "response"; id: number; ok: false; error: IpcError };

const v1 = literal(IPC_VERSION as 1);
const reqId = int({ min: 1, max: 2 ** 31 - 1 });
const nonceV = str({ min: 32, max: 64, pattern: /^[A-Za-z0-9_-]+$/ });

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
/** A short error text: printable, and never anything that looks like a credential. */
const errorText: Validator<string> = (v, path) => {
  const r = str({ max: 300 })(v, path);
  if (!r.ok) return r;
  if (CONTROL.test(r.value)) return err(`${path}: control characters aren't allowed`);
  if (looksLikeSecret(r.value)) return err(`${path}: looks like it carries a credential`);
  return r;
};

const ipcError: Validator<IpcError> = object({
  code: str({ min: 1, max: 40, pattern: /^[a-z_]+$/ }),
  status: nullable(int({ min: 100, max: 599 })),
  message: errorText,
});

const ROOT_SHAPES: Record<string, Validator<unknown>> = {
  challenge: object({ v: v1, type: literal("challenge"), nonce: nonceV }),
  jit: object({ v: v1, type: literal("request"), id: reqId, op: literal("jit"), slot: int({ min: 0, max: 15 }) }),
  heartbeat: object({ v: v1, type: literal("request"), id: reqId, op: literal("heartbeat"), body: heartbeatRequest }),
  logs: object({ v: v1, type: literal("request"), id: reqId, op: literal("logs"), entry: str({ min: 20, max: 80, pattern: SPOOL_ENTRY_RE }) }),
  status: object({ v: v1, type: literal("request"), id: reqId, op: literal("status"), body: agentStatus }),
};

const NET_SHAPES: Record<string, Validator<unknown>> = {
  hello: object({ v: v1, type: literal("hello"), machine_id: str({ pattern: MACHINE_ID_RE }), signature: str({ min: 86, max: 86, pattern: /^[A-Za-z0-9_-]+$/ }) }),
  jit: object({ v: v1, type: literal("response"), id: reqId, ok: literal(true), op: literal("jit"), jit: runnerJit }),
  heartbeat: object({ v: v1, type: literal("response"), id: reqId, ok: literal(true), op: literal("heartbeat"), heartbeat: heartbeatResponse }),
  done: object({ v: v1, type: literal("response"), id: reqId, ok: literal(true), op: literal("logs", "status") }),
  error: object({ v: v1, type: literal("response"), id: reqId, ok: literal(false), error: ipcError }),
};

/** Which shape a message must have: picked from its discriminating fields, never guessed. */
function pick(shapes: Record<string, Validator<unknown>>, rec: Record<string, unknown>, side: "root" | "net"): Validator<unknown> | null {
  if (side === "root") {
    if (rec.type === "challenge") return shapes.challenge!;
    if (rec.type === "request" && typeof rec.op === "string" && Object.hasOwn(shapes, rec.op) && rec.op !== "challenge") return shapes[rec.op]!;
    return null;
  }
  if (rec.type === "hello") return shapes.hello!;
  if (rec.type !== "response") return null;
  if (rec.ok === false) return shapes.error!;
  if (rec.op === "jit" || rec.op === "heartbeat") return shapes[rec.op]!;
  if (rec.op === "logs" || rec.op === "status") return shapes.done!;
  return null;
}

function parseLine<T>(line: string, shapes: Record<string, Validator<unknown>>, side: "root" | "net"): Result<T> {
  // Byte length, not characters: the cap is what the socket reader buffers.
  if (new TextEncoder().encode(line).byteLength > IPC_MAX_LINE) return err(`message over ${IPC_MAX_LINE} bytes`);
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return err("not JSON"); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return err("not a JSON object");
  const shape = pick(shapes, raw as Record<string, unknown>, side);
  if (!shape) return err("unknown message type");
  return shape(raw) as Result<T>;
}

/** A line from root, as the net side reads it. */
export const parseRootMessage = (line: string): Result<RootMessage> => parseLine<RootMessage>(line, ROOT_SHAPES, "root");
/** A line from the net side, as root reads it. */
export const parseNetMessage = (line: string): Result<NetMessage> => parseLine<NetMessage>(line, NET_SHAPES, "net");

/** One message as a line (validated by the receiver; the sender checks the size too). */
export function ipcLine(m: RootMessage | NetMessage): string {
  const line = JSON.stringify(m);
  if (new TextEncoder().encode(line).byteLength > IPC_MAX_LINE) throw new Error(`message over ${IPC_MAX_LINE} bytes`);
  return `${line}\n`;
}
