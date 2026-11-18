/**
 * GitHub Actions OIDC tokens on /capacity (USING-THE-RACK "Hosted fallback").
 *
 * Claims checked, per GitHub's OIDC reference
 * (https://docs.github.com/en/actions/reference/security/oidc):
 *   iss                  = https://token.actions.githubusercontent.com
 *   aud                  = the configured audience (GitHub's default is the
 *                          owner's URL, https://github.com/Saturday-Drive)
 *   exp / nbf / iat      = within the 60 s leeway (jwt.ts)
 *   repository_owner     = Saturday-Drive
 *   repository           = one of the rack repos in config/runner-group.json
 *   runner_environment   = "github-hosted" (the claim's values are
 *                          "github-hosted" or "self-hosted"): the fallback
 *                          picker must run on a hosted runner, never on the
 *                          rack, since it holds an id-token.
 * The JWKS comes from the issuer, fetched through an injectable fetcher and
 * cached for an hour.
 */

import { ORG } from "@sdrr/shared";
import { verifyRs256, type Jwk } from "./jwt.ts";
import type { Fetch } from "./github.ts";

export const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const OIDC_JWKS_URL = `${OIDC_ISSUER}/.well-known/jwks`;
export const DEFAULT_AUDIENCE = `https://github.com/${ORG}`;

export type OidcResult =
  | { ok: true; repository: string }
  | { ok: false; reason: string };

export class JwksCache {
  private keys: Jwk[] | null = null;
  private fetchedAtS = 0;
  private readonly fetchFn: Fetch;
  constructor(fetchFn: Fetch) { this.fetchFn = fetchFn; }

  async get(nowS: number, forceRefresh = false): Promise<Jwk[]> {
    if (this.keys && !forceRefresh && nowS - this.fetchedAtS < 3600) return this.keys;
    const r = await this.fetchFn(OIDC_JWKS_URL, { headers: { accept: "application/json" }, redirect: "error" });
    if (r.status !== 200) throw new Error(`JWKS fetch: HTTP ${r.status}`);
    const j = (await r.json()) as { keys?: unknown };
    if (!Array.isArray(j.keys)) throw new Error("JWKS: no keys");
    this.keys = j.keys.filter((k): k is Jwk => !!k && typeof k === "object" && typeof (k as Jwk).kty === "string");
    this.fetchedAtS = nowS;
    return this.keys;
  }
}

export async function verifyActionsToken(token: string, opts: {
  jwks: JwksCache; audience: string; allowedRepos: string[]; nowS: number;
}): Promise<OidcResult> {
  let check = await verifyRs256(token, await opts.jwks.get(opts.nowS), opts.nowS);
  // Unknown kid: GitHub may have rotated keys since the cache filled. Refetch once.
  if (!check.ok && check.reason === "kid") check = await verifyRs256(token, await opts.jwks.get(opts.nowS, true), opts.nowS);
  if (!check.ok) return { ok: false, reason: check.reason };
  const c = check.claims;
  if (c["iss"] !== OIDC_ISSUER) return { ok: false, reason: "iss" };
  const aud = c["aud"];
  const auds = Array.isArray(aud) ? aud : [aud];
  if (!auds.includes(opts.audience)) return { ok: false, reason: "aud" };
  if (c["repository_owner"] !== ORG) return { ok: false, reason: "owner" };
  if (c["runner_environment"] !== "github-hosted") return { ok: false, reason: "runner_environment" };
  const repo = c["repository"];
  if (typeof repo !== "string" || !opts.allowedRepos.some((r) => r.toLowerCase() === repo.toLowerCase())) {
    return { ok: false, reason: "repository" };
  }
  return { ok: true, repository: repo };
}
