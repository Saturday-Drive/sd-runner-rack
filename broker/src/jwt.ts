/**
 * RS256 JWTs with WebCrypto only (Workers and Node 22 alike).
 *
 *   - signAppJwt: the GitHub App's own JWT (iss = App id, ≤ 10 minutes),
 *     exchanged for an installation token. The private key is the App key:
 *     it never leaves this module's arguments, and errors never echo it.
 *   - verifyRs256: GitHub Actions OIDC tokens on /capacity. The algorithm is
 *     pinned to RS256 (no "none", no HMAC with a public key as the secret),
 *     the key comes only from the issuer's JWKS by `kid`.
 */

import { fromBase64Url, toBase64Url, utf8, type Bytes } from "@sdrr/shared";

// Built at runtime: the PEM markers themselves look like key material to scanners.
const PEM = (label: string) => ["-----BEGIN " + label + "-----", "-----END " + label + "-----"] as const;
const [PKCS8_BEGIN, PKCS8_END] = PEM("PRIVATE KEY");
const PKCS1_BEGIN = PEM("RSA PRIVATE KEY")[0];

export class KeyFormatError extends Error {}

/** Import a PKCS#8 PEM RSA key for RS256 signing. */
export async function importAppKey(pem: string): Promise<CryptoKey> {
  const text = pem.trim();
  if (text.startsWith(PKCS1_BEGIN)) {
    // GitHub downloads App keys as PKCS#1; WebCrypto only imports PKCS#8.
    throw new KeyFormatError("App key is PKCS#1: convert it to PKCS#8 once (see docs/manual-checklist/m3.md)");
  }
  if (!text.startsWith(PKCS8_BEGIN) || !text.endsWith(PKCS8_END)) throw new KeyFormatError("App key is not a PKCS#8 PEM");
  const b64 = text.slice(PKCS8_BEGIN.length, text.length - PKCS8_END.length).replace(/\s+/g, "");
  let der: Bytes;
  try {
    der = fromBase64Url(b64.replace(/\+/g, "-").replace(/\//g, "_"));
  } catch {
    throw new KeyFormatError("App key PEM body is not base64");
  }
  try {
    return await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    throw new KeyFormatError("App key could not be imported as an RSA PKCS#8 key");
  }
}

const b64json = (o: unknown) => toBase64Url(utf8(JSON.stringify(o)));

/**
 * The App JWT (GitHub: "Generating a JSON Web Token for a GitHub App"):
 * iat 60 s in the past against clock drift, exp at most 10 minutes later.
 */
export async function signAppJwt(key: CryptoKey, appId: string, nowS: number): Promise<string> {
  const head = b64json({ alg: "RS256", typ: "JWT" });
  const body = b64json({ iat: nowS - 60, exp: nowS + 540, iss: appId });
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8(`${head}.${body}`)));
  return `${head}.${body}.${toBase64Url(sig)}`;
}

export interface Jwk { kty: string; kid?: string; n?: string; e?: string; alg?: string; use?: string }

export type JwtCheck =
  | { ok: true; claims: Record<string, unknown> }
  | { ok: false; reason: "malformed" | "alg" | "kid" | "signature" | "expired" | "not-yet-valid" | "claims" };

const MAX_JWT = 8192;

/** Split and decode a compact JWS. */
function parse(token: string): { head: Record<string, unknown>; claims: Record<string, unknown>; signed: string; sig: Bytes } | null {
  if (token.length > MAX_JWT) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const dec = new TextDecoder("utf-8", { fatal: true });
    const head = JSON.parse(dec.decode(fromBase64Url(parts[0]!))) as unknown;
    const claims = JSON.parse(dec.decode(fromBase64Url(parts[1]!))) as unknown;
    if (!head || typeof head !== "object" || Array.isArray(head) || !claims || typeof claims !== "object" || Array.isArray(claims)) return null;
    return { head: head as Record<string, unknown>, claims: claims as Record<string, unknown>, signed: `${parts[0]}.${parts[1]}`, sig: fromBase64Url(parts[2]!) };
  } catch {
    return null;
  }
}

/**
 * Verify an RS256 JWT against a JWKS and the time claims (60 s leeway).
 * Issuer/audience/business claims are the caller's job (see oidc.ts).
 */
export async function verifyRs256(token: string, jwks: Jwk[], nowS: number): Promise<JwtCheck> {
  const p = parse(token);
  if (!p) return { ok: false, reason: "malformed" };
  if (p.head["alg"] !== "RS256") return { ok: false, reason: "alg" };
  const kid = p.head["kid"];
  const jwk = jwks.find((k) => k.kty === "RSA" && typeof kid === "string" && k.kid === kid && (k.alg === undefined || k.alg === "RS256"));
  if (!jwk || !jwk.n || !jwk.e) return { ok: false, reason: "kid" };
  let valid = false;
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, p.sig, utf8(p.signed));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "signature" };
  const exp = p.claims["exp"], nbf = p.claims["nbf"], iat = p.claims["iat"];
  if (typeof exp !== "number" || exp + 60 < nowS) return { ok: false, reason: "expired" };
  if ((typeof nbf === "number" && nbf - 60 > nowS) || (typeof iat === "number" && iat - 60 > nowS)) return { ok: false, reason: "not-yet-valid" };
  return { ok: true, claims: p.claims };
}
