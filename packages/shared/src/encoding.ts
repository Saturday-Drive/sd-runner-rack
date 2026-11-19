/**
 * Byte helpers that work the same in Node 22 and Cloudflare Workers.
 * Only Web platform APIs: TextEncoder, btoa/atob, crypto.subtle.
 *
 * Every function returns `Uint8Array<ArrayBuffer>` (never a view over a
 * SharedArrayBuffer): that's what WebCrypto's BufferSource accepts in the
 * Web Worker typings, which is how the broker runs this code.
 */

export type Bytes = Uint8Array<ArrayBuffer>;

const enc = new TextEncoder();

export function utf8(s: string): Bytes {
  // Copy into a fresh ArrayBuffer-backed array: TextEncoder's declared
  // return type differs between the Node and Web Worker typings.
  return new Uint8Array(enc.encode(s));
}

/** base64url without padding (RFC 4648 §5): safe in headers and URLs. */
export function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode base64url (padding optional). Throws on characters outside the alphabet. */
export function fromBase64Url(s: string): Bytes {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error("not base64url");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** SHA-256 of bytes or a UTF-8 string, as lowercase hex. */
export async function sha256Hex(data: Bytes | string): Promise<string> {
  const bytes = typeof data === "string" ? utf8(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Random bytes as base64url (nonces, ids). */
export function randomBase64Url(byteLength: number): string {
  const b = new Uint8Array(byteLength);
  crypto.getRandomValues(b);
  return toBase64Url(b);
}
