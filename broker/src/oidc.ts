/**
 * GitHub Actions OIDC tokens on /capacity (USING-THE-RACK "Hosted fallback").
 *
 * Claims checked, per GitHub's OIDC reference
 * (https://docs.github.com/en/actions/reference/security/oidc):
 *   iss                  = https://token.actions.githubusercontent.com
 *   aud                  = "sdrr-broker": a dedicated audience, so a token
 *                          minted for anything else (a cloud role, another
 *                          service) is never accepted here. The pick-runner
 *                          step requests it with `audience: sdrr-broker`
 *                          (core.getIDToken('sdrr-broker')).
 *   exp / nbf / iat      = within the 60 s leeway (jwt.ts)
 *   repository_owner     = Saturday-Drive
 *   repository_owner_id  = the org's numeric id (configured): names can be
 *                          re-registered, ids can't
 *   repository           = one of the rack repos in config/runner-group.json
 *   runner_environment   = "github-hosted" (values: "github-hosted" or
 *                          "self-hosted"): the picker must run on a hosted
 *                          runner, never on the rack, since it holds an id-token.
 *
 * JWKS: fetched from the issuer through an injectable fetcher, cached for an
 * hour. An unknown `kid` may force one refresh, at most once per 60 s, so a
 * stream of junk tokens can't make the broker hammer GitHub.
 */

import { ORG } from "@sdrr/shared";
import { verifyRs256, type Jwk } from "./jwt.ts";
import type { Fetch } from "./github.ts";

export const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const OIDC_JWKS_URL = `${OIDC_ISSUER}/.well-known/jwks`;
export const DEFAULT_AUDIENCE = "sdrr-broker";
const CACHE_S = 3600;
const FORCED_REFRESH_MIN_S = 60;

export type OidcResult =
  | { ok: true; repository: string }
  | { ok: false; reason: string };

export class JwksCache {
  private keys: Jwk[] | null = null;
  private fetchedAtS = 0;
  private lastForcedS = Number.NEGATIVE_INFINITY;
  private readonly fetchFn: Fetch;
  constructor(fetchFn: Fetch) { this.fetchFn = fetchFn; }

  /** The cached keys; refetched when older than an hour, or when forced (≤ once a minute). */
  async get(nowS: number, forceRefresh = false): Promise<Jwk[]> {
    const fresh = this.keys !== null && nowS - this.fetchedAtS < CACHE_S;
    if (fresh && !forceRefresh) return this.keys!;
    if (fresh && forceRefresh) {
      if (nowS - this.lastForcedS < FORCED_REFRESH_MIN_S) return this.keys!;
      this.lastForcedS = nowS;
    }
    const r = await this.fetchFn(OIDC_JWKS_URL, { headers: { accept: "application/json" }, redirect: "manual" });
    if (r.status !== 200) throw new Error(`JWKS fetch: HTTP ${r.status}`); // includes any 3xx: never followed
    const j = (await r.json()) as { keys?: unknown };
    if (!Array.isArray(j.keys)) throw new Error("JWKS: no keys");
    this.keys = j.keys.filter((k): k is Jwk => !!k && typeof k === "object" && typeof (k as Jwk).kty === "string");
    this.fetchedAtS = nowS;
    return this.keys;
  }
}

export async function verifyActionsToken(token: string, opts: {
  jwks: JwksCache; audience: string; orgId: number; allowedRepos: string[]; nowS: number;
}): Promise<OidcResult> {
  let check = await verifyRs256(token, await opts.jwks.get(opts.nowS), opts.nowS);
  // Unknown kid: GitHub may have rotated keys since the cache filled. Refetch (rate-limited).
  if (!check.ok && check.reason === "kid") check = await verifyRs256(token, await opts.jwks.get(opts.nowS, true), opts.nowS);
  if (!check.ok) return { ok: false, reason: check.reason };
  const c = check.claims;
  if (c["iss"] !== OIDC_ISSUER) return { ok: false, reason: "iss" };
  const aud = c["aud"];
  const auds = Array.isArray(aud) ? aud : [aud];
  if (!auds.includes(opts.audience)) return { ok: false, reason: "aud" };
  if (c["repository_owner"] !== ORG) return { ok: false, reason: "owner" };
  // GitHub sends ids as strings in OIDC claims; compare as text.
  if (String(c["repository_owner_id"] ?? "") !== String(opts.orgId)) return { ok: false, reason: "owner_id" };
  if (c["runner_environment"] !== "github-hosted") return { ok: false, reason: "runner_environment" };
  const repo = c["repository"];
  if (typeof repo !== "string" || !opts.allowedRepos.some((r) => r.toLowerCase() === repo.toLowerCase())) {
    return { ok: false, reason: "repository" };
  }
  return { ok: true, repository: repo };
}
