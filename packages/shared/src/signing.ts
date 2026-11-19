/**
 * Machine request signing (THREAT-MODEL rule 5, ARCHITECTURE "Trust boundaries").
 *
 * Each enrolled machine holds an Ed25519 key; the broker stores only the
 * public half. Every machine call (/jit, /logs, /heartbeat, machine revoke)
 * is signed over a canonical string:
 *
 *   SDRR-SIG-V1\n<METHOD>\n<path?query>\n<timestamp>\n<nonce>\n<sha256 hex of body>
 *
 * and sent with four headers (HEADERS below). The broker accepts it only if:
 *   1. the timestamp is within ±SIGNATURE_WINDOW_S of its own clock,
 *   2. the signature verifies with that machine's public key,
 *   3. the nonce hasn't been seen for that machine within the window
 *      (checked AFTER the signature, so unauthenticated junk can't fill the
 *      nonce store).
 * Signing the path and body hash means a captured request can't be replayed
 * against another endpoint or with another body; the nonce stops replay of
 * the exact same request.
 *
 * WebCrypto only (Ed25519 is supported by Node 22 and Cloudflare Workers).
 */

import { SIGNATURE_WINDOW_S } from "./constants.ts";
import { fromBase64Url, randomBase64Url, sha256Hex, toBase64Url, utf8, type Bytes } from "./encoding.ts";
import { MACHINE_ID_RE } from "./labels.ts";

export const HEADERS = {
  machine: "x-sdrr-machine",
  timestamp: "x-sdrr-timestamp",
  nonce: "x-sdrr-nonce",
  signature: "x-sdrr-signature",
} as const;

const SCHEME = "SDRR-SIG-V1";
const NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/;
// Strict ISO 8601 UTC with milliseconds, exactly what Date#toISOString produces.
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export interface MachineKeyPair {
  /** Raw 32-byte public key, base64url: what the broker stores. */
  publicKey: string;
  /** PKCS#8 private key, base64url: root-only on the machine, never sent anywhere. */
  privateKey: string;
}

export async function generateMachineKey(): Promise<MachineKeyPair> {
  // Typed via exportKey's own parameter so it works with both Node's and the
  // Web Worker lib's WebCrypto declarations (CryptoKeyPair isn't global in both).
  type Key = Parameters<typeof crypto.subtle.exportKey>[1];
  const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as { publicKey: Key; privateKey: Key };
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const priv = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  return { publicKey: toBase64Url(pub), privateKey: toBase64Url(priv) };
}

/** A raw Ed25519 public key must decode to exactly 32 bytes. */
export function isPublicKey(s: string): boolean {
  try {
    return fromBase64Url(s).length === 32;
  } catch {
    return false;
  }
}

export async function canonicalString(method: string, pathAndQuery: string, timestamp: string, nonce: string, body: Bytes | string): Promise<string> {
  return [SCHEME, method.toUpperCase(), pathAndQuery, timestamp, nonce, await sha256Hex(body)].join("\n");
}

export interface SignInput {
  machineId: string;
  privateKey: string;
  method: string;
  /** Path plus query string exactly as sent, e.g. "/jit" or "/capacity?labels=x". */
  path: string;
  body: Bytes | string;
  /** Injected for tests; defaults to the current time. */
  now?: Date;
  nonce?: string;
}

/** The headers to attach to a signed machine request. */
export async function signRequest(i: SignInput): Promise<Record<string, string>> {
  const timestamp = (i.now ?? new Date()).toISOString();
  const nonce = i.nonce ?? randomBase64Url(18);
  const key = await crypto.subtle.importKey("pkcs8", fromBase64Url(i.privateKey), { name: "Ed25519" }, false, ["sign"]);
  const msg = await canonicalString(i.method, i.path, timestamp, nonce, i.body);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, utf8(msg)));
  return {
    [HEADERS.machine]: i.machineId,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.nonce]: nonce,
    [HEADERS.signature]: toBase64Url(sig),
  };
}

/**
 * Remembers nonces. `checkAndStore` returns true if the nonce was ALREADY
 * seen for this machine (a replay), and records it otherwise. Entries may be
 * dropped once `expiresAtMs` is before `nowMs`; the timestamp window rejects
 * anything older. `nowMs` is the verifier's clock: a store must never sweep
 * by a different clock, or a nonce could be dropped the moment it's stored
 * and the replay accepted. The broker backs this with D1 (swept by its cron);
 * tests and local tools use the in-memory one below.
 */
export interface NonceStore {
  checkAndStore(machineId: string, nonce: string, expiresAtMs: number, nowMs: number): Promise<boolean>;
}

export class MemoryNonceStore implements NonceStore {
  private seen = new Map<string, number>();
  async checkAndStore(machineId: string, nonce: string, expiresAtMs: number, nowMs: number): Promise<boolean> {
    const k = `${machineId}\n${nonce}`;
    for (const [key, exp] of this.seen) if (exp < nowMs) this.seen.delete(key);
    if (this.seen.has(k)) return true;
    this.seen.set(k, expiresAtMs);
    return false;
  }
}

export type VerifyResult =
  | { ok: true; machineId: string }
  | { ok: false; reason: "missing-headers" | "bad-machine-id" | "bad-timestamp" | "clock-skew" | "bad-nonce" | "unknown-machine" | "bad-signature" | "replay" };

export interface VerifyInput {
  method: string;
  path: string;
  body: Bytes | string;
  /** Header lookup (case-insensitive is the caller's job; Headers#get already is). */
  header: (name: string) => string | null | undefined;
  /** The stored public key for a machine id, or null if unknown. */
  publicKeyFor: (machineId: string) => Promise<string | null>;
  nonces: NonceStore;
  now?: Date;
}

/** Verify a signed machine request. Never throws on bad input; returns a reason. */
export async function verifyRequest(v: VerifyInput): Promise<VerifyResult> {
  const machineId = v.header(HEADERS.machine);
  const timestamp = v.header(HEADERS.timestamp);
  const nonce = v.header(HEADERS.nonce);
  const signature = v.header(HEADERS.signature);
  if (!machineId || !timestamp || !nonce || !signature) return { ok: false, reason: "missing-headers" };
  if (!MACHINE_ID_RE.test(machineId)) return { ok: false, reason: "bad-machine-id" };
  if (!TS_RE.test(timestamp) || Number.isNaN(Date.parse(timestamp))) return { ok: false, reason: "bad-timestamp" };
  const nowMs = (v.now ?? new Date()).getTime();
  const tsMs = Date.parse(timestamp);
  if (Math.abs(nowMs - tsMs) > SIGNATURE_WINDOW_S * 1000) return { ok: false, reason: "clock-skew" };
  if (!NONCE_RE.test(nonce)) return { ok: false, reason: "bad-nonce" };

  const pub = await v.publicKeyFor(machineId);
  if (!pub || !isPublicKey(pub)) return { ok: false, reason: "unknown-machine" };

  let valid = false;
  try {
    const key = await crypto.subtle.importKey("raw", fromBase64Url(pub), { name: "Ed25519" }, false, ["verify"]);
    const msg = await canonicalString(v.method, v.path, timestamp, nonce, v.body);
    valid = await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64Url(signature), utf8(msg));
  } catch {
    valid = false; // malformed signature or key: same answer as a wrong one
  }
  if (!valid) return { ok: false, reason: "bad-signature" };

  // Keep the nonce until the window has passed for this timestamp.
  const replay = await v.nonces.checkAndStore(machineId, nonce, tsMs + SIGNATURE_WINDOW_S * 1000, nowMs);
  if (replay) return { ok: false, reason: "replay" };
  return { ok: true, machineId };
}
