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

/** Expand an IPv6 address to its 8 hextets, or null if it isn't one. */
function ipv6Hextets(ip: string): string[] | null {
  if (!/^[0-9a-fA-F:.]{2,45}$/.test(ip) || !ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const part = (s: string) => (s === "" ? [] : s.split(":"));
  let head = part(halves[0]!);
  let tail = halves.length === 2 ? part(halves[1]!) : [];
  // An embedded IPv4 tail (::ffff:1.2.3.4) counts as two hextets.
  const fix = (arr: string[]) => {
    const last = arr.at(-1);
    if (last && last.includes(".")) {
      const o = last.split(".").map(Number);
      if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
      return [...arr.slice(0, -1), ((o[0]! << 8) | o[1]!).toString(16), ((o[2]! << 8) | o[3]!).toString(16)];
    }
    return arr;
  };
  const h = fix(head), t = fix(tail);
  if (!h || !t) return null;
  head = h; tail = t;
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const all = [...head, ...Array(Math.max(0, fill)).fill("0"), ...tail];
  if (all.length !== 8 || all.some((x) => !/^[0-9a-fA-F]{1,4}$/.test(x))) return null;
  return all.map((x) => x.toLowerCase().padStart(4, "0"));
}

/**
 * The rate-limit key for a client address: IPv4 as is, IPv6 by its /64
 * (one home or VM gets a whole /64, and could otherwise rotate addresses to
 * get a fresh limit each time). Anything unparsable shares one bucket.
 */
export function clientKey(req: Request): string {
  const ip = (req.headers.get("cf-connecting-ip") ?? "").trim();
  if (/^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(ip)) return ip;
  const h = ipv6Hextets(ip);
  return h ? `${h.slice(0, 4).join(":")}::/64` : "unknown";
}
