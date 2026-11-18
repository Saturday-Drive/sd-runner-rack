/**
 * Runner `_diag` logs (ARCHITECTURE "Job lifecycle" step 7).
 *
 * The agent strips token-like strings before uploading. The broker does it
 * again (defense in depth: an agent bug must not put a token in R2), on the
 * decompressed bytes, replacing each match with the same number of '*' so
 * tar headers and sizes stay valid. Decompression is capped against gzip
 * bombs. Logs are kept 14 days and readable by rack admins only.
 */

import { fromBase64Url, sha256Hex, type Bytes } from "@sdrr/shared";

export const LOG_RETENTION_DAYS = 14;
/** Decompressed cap: a _diag tarball is a few MB; anything this big is refused. */
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

/**
 * Token-like strings. Kept in sync with the agent's list (M4). Patterns, not
 * values: GitHub token prefixes, JWTs (ACTIONS_RUNTIME_TOKEN and OIDC tokens
 * are JWTs), bearer/basic auth headers, and the JIT config blob.
 */
const TOKEN_PATTERNS: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /("?(?:encoded_jit_config|jitconfig|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)"?\s*[:=]\s*"?)[A-Za-z0-9._~+/=-]{16,}/gi,
];

/** Replace token-like strings, same length, on a latin1 view (byte-for-byte). Returns the count. */
export function redact(bytes: Bytes): { bytes: Bytes; redactions: number } {
  let text = "";
  // latin1: one char per byte, so lengths and offsets are preserved exactly.
  // 8 KiB at a time: spreading a much larger array can exceed the engine's argument limit.
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  let n = 0;
  for (const re of TOKEN_PATTERNS) {
    text = text.replace(re, (m, keep?: unknown) => {
      n++;
      const prefix = typeof keep === "string" ? keep : "";
      return prefix + "*".repeat(m.length - prefix.length);
    });
  }
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return { bytes: out, redactions: n };
}

export class LogRejected extends Error {}

async function pipeCapped(input: Bytes, transform: CompressionStream | DecompressionStream, cap: number): Promise<Bytes> {
  const stream = new Blob([input]).stream().pipeThrough(transform);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let r: ReadableStreamReadResult<Uint8Array>;
    try {
      r = await reader.read();
    } catch {
      throw new LogRejected("not valid gzip");
    }
    if (r.done) break;
    total += r.value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new LogRejected("decompressed log is too large");
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/**
 * Check, decompress, redact and recompress one upload. Throws LogRejected on
 * a hash mismatch, bad base64, bad gzip or an oversized log.
 */
export async function processLog(contentBase64: string, sha256: string): Promise<{ gz: Bytes; redactions: number }> {
  let raw: Bytes;
  try {
    raw = fromBase64Url(contentBase64.replace(/\+/g, "-").replace(/\//g, "_"));
  } catch {
    throw new LogRejected("content is not base64");
  }
  if ((await sha256Hex(raw)) !== sha256) throw new LogRejected("sha256 mismatch");
  const plain = await pipeCapped(raw, new DecompressionStream("gzip"), MAX_DECOMPRESSED_BYTES);
  const { bytes, redactions } = redact(plain);
  const gz = await pipeCapped(bytes, new CompressionStream("gzip"), MAX_DECOMPRESSED_BYTES + 1024 * 1024);
  return { gz, redactions };
}
