/**
 * The socket between the agent's two processes (protocol and its
 * validators: @sdrr/shared ipc.ts; docs/ARCHITECTURE.md "Trust boundaries").
 *
 *   NetLink   ROOT side (sdrr-agent). Listens on /run/sdrr-agent/agent.sock
 *             (directory 0750 root:sdrr-agent, socket 0660 root:sdrr-agent:
 *             only root and the sdrr-agent group can connect). Node can't
 *             read SO_PEERCRED, so a connection is also challenged: the peer
 *             must sign a fresh nonce with the machine key, checked against
 *             the PUBLIC key in agent.json. Only then are its answers read;
 *             a newer authenticated connection replaces the older one.
 *             Root asks (jit, heartbeat, logs, status) and validates every
 *             answer with the shared validators: it never sees the broker's
 *             own response, only the net side's re-validated message.
 *   runNetSide  the NET side (sdrr-agent-net, the locked sdrr-agent user).
 *             Connects, proves the key, then answers root's requests with
 *             the signed broker client; reads spool entries root hands it by
 *             name; writes the status file.
 *
 * Fail closed: a malformed, oversized, unexpected or unauthenticated message
 * closes the connection and fails every request in flight; with no
 * authenticated net side, jit() throws, so no slot gets a job.
 *
 * The JIT config crosses only this socket, in memory: it's never written,
 * never put in argv and never logged (errors carry codes and the broker's
 * short message, never a response body).
 */

import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import {
  BAD_JIT_CONFIG, IPC_MAX_LINE, JitConfigError, fromBase64Url, ipcChallengeText, ipcLine, looksLikeSecret, parseNetMessage, parseRootMessage, runnerJitOf, toBase64Url, utf8,
  type AgentStatus, type HeartbeatRequest, type HeartbeatResponse, type IpcError, type JitResponse, type LogsRequest, type NetMessage,
  type RootMessage, type RunnerJit,
} from "@sdrr/shared";
import { printable } from "@sdrr/isolation";
import { BrokerError } from "./broker.ts";

/** How long the peer has to answer the challenge. */
export const HELLO_TIMEOUT_MS = 5_000;

/** How long root waits for one answer (a /jit can wait on GitHub). */
export const REQUEST_TIMEOUT_MS = 90_000;
/** How many timed-out request ids root remembers, so their late answers are discarded instead of dropping the link (#40 B5). */
export const LATE_MAX = 64;

/** Splits a stream into lines, refusing any line over IPC_MAX_LINE bytes (then the connection is dropped). */
export class LineReader {
  private buf: Buffer = Buffer.alloc(0);
  private readonly onLine: (line: string) => void;
  private readonly onOversize: () => void;
  constructor(onLine: (line: string) => void, onOversize: () => void) { this.onLine = onLine; this.onOversize = onOversize; }
  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) break;
      if (nl > IPC_MAX_LINE) { this.buf = Buffer.alloc(0); this.onOversize(); return; }
      const line = this.buf.subarray(0, nl).toString("utf8");
      this.buf = this.buf.subarray(nl + 1);
      this.onLine(line);
    }
    // No newline yet and already over the cap: never buffer more of it.
    if (this.buf.length > IPC_MAX_LINE) { this.buf = Buffer.alloc(0); this.onOversize(); }
  }
}

/** An error message safe to cross the socket and to log: printable, short, never credential-shaped. */
export function safeIpcMessage(s: string): string {
  const p = printable(s, 300);
  return looksLikeSecret(p) ? "(error text withheld: it looked like a credential)" : p;
}

// ---------------------------------------------------------------- root side

export interface NetLinkOptions {
  socketPath: string;
  /** The machine id and the PUBLIC half of its key (agent.json): the peer must prove the private half. */
  machineId: string;
  publicKey: string;
  /** The sdrr-agent group (null in tests: no chown). */
  gid: number | null;
  log: (m: string) => void;
  requestTimeoutMs?: number;
  helloTimeoutMs?: number;
}

interface Pending { resolve: (m: NetMessage) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; op: string }

export class NetLink {
  readonly o: NetLinkOptions;
  private server: Server | null = null;
  /** The authenticated connection (null: the net side is down: no jobs). */
  private active: Socket | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** Requests that timed out on the active connection (id -> op), at most LATE_MAX, oldest dropped first. */
  private readonly late = new Map<number, string>();
  /** Why the last connection was refused or dropped (for status and tests). */
  lastRefusal: string | null = null;

  constructor(o: NetLinkOptions) { this.o = o; }

  get connected(): boolean { return this.active !== null && !this.active.destroyed; }

  /**
   * Create the socket directory (0750, root:sdrr-agent) and listen. A stale
   * socket from an earlier run is removed first; anything else at that path
   * (a symlink, a directory) is refused, never followed.
   */
  async listen(): Promise<void> {
    // sun_path holds 108 bytes: a longer path would be cut short by the kernel, silently, somewhere else.
    if (Buffer.byteLength(this.o.socketPath) > 107) throw new Error(`the agent socket path is over 107 bytes (${this.o.socketPath}): refusing it`);
    const dir = dirname(this.o.socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} isn't a plain directory: refusing to put the agent socket there`);
    chmodSync(dir, 0o750);
    if (this.o.gid !== null) chownSync(dir, 0, this.o.gid);
    const old = lstatSync(this.o.socketPath, { throwIfNoEntry: false });
    if (old && !old.isSocket()) throw new Error(`${this.o.socketPath} exists and isn't a socket: refusing to replace it`);
    if (old) rmSync(this.o.socketPath);
    this.server = createServer((s) => this.accept(s));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.socketPath, () => { this.server!.off("error", reject); resolve(); });
    });
    chmodSync(this.o.socketPath, 0o660);
    if (this.o.gid !== null) chownSync(this.o.socketPath, 0, this.o.gid);
  }

  async close(): Promise<void> {
    this.drop(this.active, "the agent is stopping");
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  /** Refuse a connection: say why in the log, never what it sent. */
  private refuse(s: Socket, why: string): void {
    this.lastRefusal = why;
    this.o.log(`agent socket: connection refused: ${why}`);
    s.destroy();
  }

  private drop(s: Socket | null, why: string): void {
    if (!s) return;
    if (s === this.active) {
      this.active = null;
      this.o.log(`agent socket: dropped the net side: ${why}`);
      for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`the net side (sdrr-agent-net) disconnected: ${why}`)); this.pending.delete(id); }
      this.late.clear(); // asked on this connection: no other may answer them
    }
    s.destroy();
  }

  private accept(s: Socket): void {
    const nonce = toBase64Url(randomBytes(32));
    let authed = false;
    const timer = setTimeout(() => { if (!authed) this.refuse(s, "no valid hello in time"); }, this.o.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    s.on("close", () => { clearTimeout(timer); if (s === this.active) this.drop(s, "connection closed"); });
    s.on("error", () => { /* close follows */ });
    const reader = new LineReader((line) => {
      const m = parseNetMessage(line);
      if (!m.ok) {
        if (authed) this.drop(s, `malformed message (${m.error.slice(0, 100)})`); else this.refuse(s, `malformed hello (${m.error.slice(0, 100)})`);
        return;
      }
      if (!authed) {
        if (m.value.type !== "hello") { this.refuse(s, "spoke before proving the machine key"); return; }
        const hello = m.value;
        void this.verifyHello(hello.machine_id, hello.signature, nonce).then((ok) => {
          if (!ok) { this.refuse(s, "the hello isn't signed with this machine's key"); return; }
          authed = true;
          clearTimeout(timer);
          if (this.active && this.active !== s) this.drop(this.active, "replaced by a newer connection");
          this.active = s;
          this.lastRefusal = null;
          this.o.log("agent socket: the net side (sdrr-agent-net) is connected");
        });
        return;
      }
      this.answer(s, m.value);
    }, () => (authed ? this.drop(s, `message over ${IPC_MAX_LINE} bytes`) : this.refuse(s, `message over ${IPC_MAX_LINE} bytes`)));
    s.on("data", (c: Buffer) => reader.push(c));
    s.write(ipcLine({ v: 1, type: "challenge", nonce }));
  }

  private async verifyHello(machineId: string, signature: string, nonce: string): Promise<boolean> {
    if (machineId !== this.o.machineId) return false;
    try {
      const key = await crypto.subtle.importKey("raw", fromBase64Url(this.o.publicKey), { name: "Ed25519" }, false, ["verify"]);
      return await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64Url(signature), utf8(ipcChallengeText(nonce)));
    } catch { return false; }
  }

  /** An answer from the authenticated peer: it must match a request in flight, same op. */
  private answer(s: Socket, m: NetMessage): void {
    if (s !== this.active) { s.destroy(); return; }
    if (m.type !== "response") { this.drop(s, `unexpected ${m.type}`); return; }
    const p = this.pending.get(m.id);
    if (!p) {
      // #40 B5: the answer to a request that already timed out (a slow
      // broker) is expected, not a protocol fault: discard it (a late JIT
      // config is simply dropped from memory) and keep the link. Still
      // checked: the op must be the one asked, and each id answers once.
      const lateOp = this.late.get(m.id);
      if (lateOp !== undefined && (!m.ok || m.op === lateOp)) {
        this.late.delete(m.id);
        this.o.log(`agent socket: a late answer to ${lateOp} request ${m.id} (it had timed out): discarded`);
        return;
      }
      this.drop(s, lateOp !== undefined ? `answered ${m.ok ? m.op : "?"} to a timed-out ${lateOp} request` : "an answer to no request");
      return;
    }
    if (m.ok && m.op !== p.op) { this.drop(s, `answered ${m.op} to a ${p.op} request`); return; }
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    p.resolve(m);
  }

  private request(body: (id: number) => RootMessage, op: string): Promise<NetMessage> {
    const s = this.active;
    if (!s || s.destroyed) return Promise.reject(new Error("the net side (sdrr-agent-net) isn't connected: no broker calls, so no jobs, until it is"));
    const id = this.nextId++;
    if (this.nextId > 2 ** 31 - 1) this.nextId = 1;
    this.late.delete(id); // an id reused after wrap-around is a new request
    return new Promise<NetMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Remembered (bounded) so its late answer is discarded, not taken as a protocol fault.
        this.late.set(id, op);
        if (this.late.size > LATE_MAX) this.late.delete(this.late.keys().next().value!);
        reject(new Error(`the net side didn't answer ${op} in time`));
      }, this.o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, op });
      try { s.write(ipcLine(body(id))); } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e as Error); }
    });
  }

  /** A net-side error as the agent's broker error (same code/status), or a plain error when the broker never answered. */
  private static fail(e: IpcError): never {
    // The net side refused the JIT config: a fault (unhealthy), not "unreachable".
    if (e.code === BAD_JIT_CONFIG) throw new JitConfigError(e.message);
    if (e.status === null) throw new Error(e.message);
    const be = new BrokerError(e.status, e.code, "");
    be.message = e.message;
    throw be;
  }

  async jit(slot: number): Promise<RunnerJit> {
    const m = await this.request((id) => ({ v: 1, type: "request", id, op: "jit", slot }), "jit");
    if (m.type === "response" && m.ok && m.op === "jit") return m.jit;
    return m.type === "response" && !m.ok ? NetLink.fail(m.error) : NetLink.fail({ code: "bad_response", status: null, message: "unexpected answer" });
  }

  async heartbeat(body: HeartbeatRequest): Promise<HeartbeatResponse> {
    const m = await this.request((id) => ({ v: 1, type: "request", id, op: "heartbeat", body }), "heartbeat");
    if (m.type === "response" && m.ok && m.op === "heartbeat") return m.heartbeat;
    return m.type === "response" && !m.ok ? NetLink.fail(m.error) : NetLink.fail({ code: "bad_response", status: null, message: "unexpected answer" });
  }

  /** Ask the net side to upload one spool entry (by file name; it reads the spool itself). Resolves once the broker stored it. */
  async logs(entry: string): Promise<void> {
    const m = await this.request((id) => ({ v: 1, type: "request", id, op: "logs", entry }), "logs");
    if (m.type === "response" && !m.ok) NetLink.fail(m.error);
  }

  async status(body: AgentStatus): Promise<void> {
    const m = await this.request((id) => ({ v: 1, type: "request", id, op: "status", body }), "status");
    if (m.type === "response" && !m.ok) NetLink.fail(m.error);
  }
}

// ---------------------------------------------------------------- net side

export interface NetSideDeps {
  socketPath: string;
  key: { machine_id: string; private_key: string };
  broker: {
    jit(slot: number): Promise<JitResponse>;
    heartbeat(r: HeartbeatRequest): Promise<HeartbeatResponse>;
    logs(r: LogsRequest): Promise<unknown>;
  };
  /** Read one spool entry root handed over by name (spool.ts readSpoolEntry). */
  readEntry(name: string): LogsRequest;
  writeStatus(s: AgentStatus): void;
  log: (m: string) => void;
}

/** A thrown error as an IPC error: the broker's code and status when it answered, else a client-side code and no status. */
export function ipcErrorOf(e: unknown): IpcError {
  // A JIT config the net side refused (decodeJitConfig: names and counts only, never content).
  if (e instanceof JitConfigError) return { code: BAD_JIT_CONFIG, status: null, message: safeIpcMessage(e.message) };
  if (e instanceof BrokerError) return { code: /^[a-z_]{1,40}$/.test(e.code) ? e.code : "http_error", status: e.status >= 100 && e.status <= 599 ? e.status : null, message: safeIpcMessage(e.message) };
  return { code: "unreachable", status: null, message: safeIpcMessage(String((e as Error)?.message ?? e)) };
}

/**
 * One connection to root: answer the challenge, then serve requests until
 * the connection ends. Resolves when it closes. Anything root sends that
 * the shared validator refuses closes the connection (the caller reconnects).
 */
export function serveRoot(d: NetSideDeps): Promise<void> {
  return new Promise<void>((resolve) => {
    const s = createConnection(d.socketPath);
    let challenged = false;
    const done = () => resolve();
    s.on("close", done);
    s.on("error", (e) => { d.log(`agent socket: ${printable(String(e.message), 200)}`); });
    const send = (m: NetMessage) => { if (!s.destroyed) s.write(ipcLine(m)); };
    const reader = new LineReader((line) => {
      const r = parseRootMessage(line);
      if (!r.ok) { d.log(`agent socket: root sent a message the protocol refuses (${r.error.slice(0, 100)}): closing`); s.destroy(); return; }
      const m = r.value;
      if (m.type === "challenge") {
        if (challenged) { s.destroy(); return; }
        challenged = true;
        void sign(d.key.private_key, ipcChallengeText(m.nonce)).then((signature) => send({ v: 1, type: "hello", machine_id: d.key.machine_id, signature }), () => s.destroy());
        return;
      }
      if (!challenged) { s.destroy(); return; }
      void handle(d, m).then((reply) => send(reply));
    }, () => { d.log("agent socket: root sent an oversized message: closing"); s.destroy(); });
    s.on("data", (c: Buffer) => reader.push(c));
  });
}

async function sign(privateKey: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", fromBase64Url(privateKey), { name: "Ed25519" }, false, ["sign"]);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, utf8(text))));
}

async function handle(d: NetSideDeps, m: Extract<RootMessage, { type: "request" }>): Promise<NetMessage> {
  try {
    switch (m.op) {
      // The net side decodes and checks the JIT config (runnerJitOf ->
      // decodeJitConfig); root gets only the three files as opaque blobs. A
      // config it refuses is answered bad_jit_config: nothing of it is sent.
      case "jit": return { v: 1, type: "response", id: m.id, ok: true, op: "jit", jit: runnerJitOf(await d.broker.jit(m.slot)) };
      case "heartbeat": return { v: 1, type: "response", id: m.id, ok: true, op: "heartbeat", heartbeat: await d.broker.heartbeat(m.body) };
      case "logs": await d.broker.logs(d.readEntry(m.entry)); return { v: 1, type: "response", id: m.id, ok: true, op: "logs" };
      case "status": d.writeStatus(m.body); return { v: 1, type: "response", id: m.id, ok: true, op: "status" };
    }
  } catch (e) {
    const err = ipcErrorOf(e);
    if (m.op !== "status") d.log(`${m.op} failed: ${err.code}${err.status ? ` (HTTP ${err.status})` : ""}: ${err.message}`);
    return { v: 1, type: "response", id: m.id, ok: false, error: err };
  }
}

/** The net process's loop: connect, serve, reconnect after `retryMs` when root isn't there or the connection ends. */
export async function runNetSide(d: NetSideDeps, o: { stopped: () => boolean; sleep: (ms: number) => Promise<void>; retryMs?: number }): Promise<void> {
  while (!o.stopped()) {
    await serveRoot(d);
    if (!o.stopped()) await o.sleep(o.retryMs ?? 5_000);
  }
}
