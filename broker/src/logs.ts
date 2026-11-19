/**
 * Runner `_diag` logs (ARCHITECTURE "Job lifecycle" step 7).
 *
 * The agent strips token-like strings before uploading. The broker does it
 * again (defense in depth: an agent bug must not put a token in R2), on the
 * decompressed bytes, replacing each match with the same number of '*' so
 * tar headers and sizes stay valid.
 *
 * Memory is bounded: the upload is decompressed as a stream, redacted in
 * chunks and recompressed as a stream. At no point is the decompressed log
 * held whole. Only a carry-over window (CARRY bytes) is kept between chunks,
 * larger than the longest string any pattern can match, so a token split
 * across two chunks is still matched whole. Decompression stops at
 * MAX_DECOMPRESSED_BYTES (gzip bombs → 413).
 */

import { fromBase64Url, sha256Hex, type Bytes } from "@sdrr/shared";

export const LOG_RETENTION_DAYS = 14;
/** Decompressed cap. A _diag tarball is a few MB; anything this big is refused. */
export const MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
/** The longest token-like string a pattern matches (bounded quantifiers below). */
export const MAX_TOKEN_CHARS = 32 * 1024;
/** Kept between chunks: longer than any match, including its key prefix. */
export const CARRY = MAX_TOKEN_CHARS + 1024;

const T = MAX_TOKEN_CHARS;
/**
 * Token-like strings, every quantifier bounded (see CARRY). Kept in sync
 * with the agent's list (M4): GitHub token prefixes, JWTs
 * (ACTIONS_RUNTIME_TOKEN and OIDC tokens are JWTs), bearer/basic/token auth,
 * and named secrets whose value follows `name=` or `"name": "`.
 * A pattern with a capture group keeps group 1 (the name) and stars the rest.
 */
const TOKEN_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,${T}}`, "g"),
  new RegExp(`\\bgithub_pat_[A-Za-z0-9_]{40,${T}}`, "g"),
  new RegExp(`\\beyJ[A-Za-z0-9_-]{8,${T}}\\.eyJ[A-Za-z0-9_-]{8,${T}}\\.[A-Za-z0-9_-]{8,${T}}`, "g"),
  new RegExp(`\\b(?:Bearer|Basic|token)\\s{1,8}[A-Za-z0-9._~+/=-]{16,${T}}`, "gi"),
  new RegExp(`("?(?:encoded_jit_config|jitconfig|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN)"?\\s{0,8}[:=]\\s{0,8}"?)[A-Za-z0-9._~+/=-]{16,${T}}`, "gi"),
];

const toLatin1 = (b: Uint8Array) => {
  let s = "";
  // 8 KiB at a time: spreading a much larger array can exceed the engine's argument limit.
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
};
const fromLatin1 = (s: string): Bytes => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

/**
 * Star every match that STARTS before `limit`. Matches starting later are
 * left for the next pass, when more of the stream is visible: starring a
 * cut-off token now would leave its continuation unmatched.
 */
function redactUpTo(text: string, limit: number): { text: string; n: number } {
  let n = 0;
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    let out = "";
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index >= limit) break;
      const keep = m[1] ?? "";
      out += text.slice(last, m.index) + keep + "*".repeat(m[0].length - keep.length);
      last = m.index + m[0].length;
      n++;
    }
    text = out + text.slice(last);
  }
  return { text, n };
}

/** Streaming redactor: push chunks, get back the bytes that are safe to emit. */
export class Redactor {
  private carry = "";
  redactions = 0;
  /** The most characters held at once (for the bounded-memory test). */
  peak = 0;

  push(chunk: Uint8Array): Bytes {
    const buf = this.carry + toLatin1(chunk);
    this.peak = Math.max(this.peak, buf.length);
    if (buf.length <= CARRY) {
      this.carry = buf;
      return new Uint8Array(0);
    }
    const emitEnd = buf.length - CARRY;
    const r = redactUpTo(buf, emitEnd);
    this.redactions += r.n;
    this.carry = r.text.slice(emitEnd);
    return fromLatin1(r.text.slice(0, emitEnd));
  }

  end(): Bytes {
    const r = redactUpTo(this.carry, this.carry.length);
    this.redactions += r.n;
    this.carry = "";
    return fromLatin1(r.text);
  }
}

/** Whole-buffer convenience (small inputs, tests). */
export function redact(bytes: Uint8Array): { bytes: Bytes; redactions: number } {
  const r = new Redactor();
  const a = r.push(bytes);
  const b = r.end();
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return { bytes: out, redactions: r.redactions };
}

/** 400: not a valid upload. */
export class LogRejected extends Error {}
/** 413: decompresses past the cap. */
export class LogTooLarge extends LogRejected {}

async function collect(stream: ReadableStream<Uint8Array>, cap: number): Promise<Bytes> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    total += r.value.byteLength;
    if (total > cap) {
      await reader.cancel();
      throw new LogTooLarge("compressed output too large");
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

/**
 * Check, decompress, redact and recompress one upload, streaming. Throws
 * LogRejected (bad base64, hash mismatch, bad gzip) or LogTooLarge.
 */
export async function processLog(contentBase64: string, sha256: string): Promise<{ gz: Bytes; redactions: number; peak: number }> {
  let raw: Bytes;
  try {
    raw = fromBase64Url(contentBase64.replace(/\+/g, "-").replace(/\//g, "_"));
  } catch {
    throw new LogRejected("content is not base64");
  }
  if ((await sha256Hex(raw)) !== sha256) throw new LogRejected("sha256 mismatch");

  // Decompress by feeding the input in small pieces. Past the cap we stop
  // FEEDING (instead of cancelling mid-transform, which some runtimes turn
  // into an uncatchable error) and drain only what the last piece produced:
  // the extra work is bounded by one INPUT_STEP of expansion.
  const INPUT_STEP = 4096;
  const ds = new DecompressionStream("gzip");
  const dsWriter = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  let stopFeeding = false;
  const feeder = (async () => {
    try {
      for (let off = 0; off < raw.length && !stopFeeding; off += INPUT_STEP) await dsWriter.write(raw.subarray(off, off + INPUT_STEP));
      await dsWriter.close();
    } catch {
      // A gzip error also surfaces on the reader, where it's reported.
    }
  })();

  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  // Read the compressed output while writing, so backpressure can't deadlock.
  const out = collect(cs.readable, MAX_DECOMPRESSED_BYTES + 1024 * 1024);
  out.catch(() => {}); // awaited below; avoid an unhandled rejection if we bail out first
  const redactor = new Redactor();
  let total = 0;
  let failure: LogRejected | null = null;
  for (;;) {
    let r: Awaited<ReturnType<typeof reader.read>>;
    try {
      r = await reader.read();
    } catch {
      failure ??= new LogRejected("not valid gzip");
      break;
    }
    if (r.done) break;
    if (failure) continue; // draining after the cap: discard
    total += r.value.byteLength;
    if (total > MAX_DECOMPRESSED_BYTES) {
      failure = new LogTooLarge("decompressed log is too large");
      stopFeeding = true;
      continue;
    }
    const safe = redactor.push(r.value);
    if (safe.length) await writer.write(safe);
  }
  await feeder;
  if (failure) {
    await writer.close().catch(() => {});
    await out.catch(() => {});
    throw failure;
  }
  const tail = redactor.end();
  if (tail.length) await writer.write(tail);
  await writer.close();
  return { gz: await out, redactions: redactor.redactions, peak: redactor.peak };
}
