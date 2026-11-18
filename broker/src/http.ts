/**
 * HTTP helpers: JSON responses with safe headers, stable error codes, and
 * request bodies read with a hard size cap (a client can't make the broker
 * buffer more than the endpoint allows, whatever Content-Length says).
 */

import type { Bytes } from "@sdrr/shared";

/** Every response: no caching, no MIME sniffing, no framing. */
const SAFE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

export function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...SAFE_HEADERS, ...extra },
  });
}

/**
 * An error response. `message` is for people and must never contain a
 * secret, a token, or upstream error text (callers pass fixed strings).
 */
export function fail(status: number, error: string, message: string, extra: Record<string, string> = {}): Response {
  return json(status, { error, message }, extra);
}

export class BodyTooLarge extends Error {}

/** Read the whole body, refusing anything over `max` bytes. */
export async function readBody(req: Request, max: number): Promise<Bytes> {
  const declared = req.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) throw new BodyTooLarge();
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** `Authorization: Bearer <token>` → the token, or null. Length-capped. */
export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{1,4096})$/.exec(h);
  return m ? m[1]! : null;
}

export const decoder = new TextDecoder("utf-8", { fatal: true });
