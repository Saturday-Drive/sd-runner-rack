/** jwt.ts (App JWT, RS256 verification) and oidc.ts (/capacity tokens). */

import { test } from "node:test";
import assert from "node:assert/strict";
import { fromBase64Url, toBase64Url, utf8 } from "@sdrr/shared";
import { KeyFormatError, importAppKey, signAppJwt, verifyRs256, type Jwk } from "../src/jwt.ts";
import { JwksCache, OIDC_ISSUER, verifyActionsToken } from "../src/oidc.ts";
import { mintJwt, oidcSigningKey, pemWithLabel, pkcs8Pem, rsaKeyPair } from "./helpers/world.ts";

const NOW = 1_800_000_000;

test("App JWT: RS256, iss = App id, iat 60 s back, exp ≤ 10 min, verifies with the public key", async () => {
  const kp = await rsaKeyPair();
  const jwt = await signAppJwt(await importAppKey(await pkcs8Pem(kp.privateKey)), "42", NOW);
  const [h, c, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(fromBase64Url(h!))), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(fromBase64Url(c!))), { iat: NOW - 60, exp: NOW + 540, iss: "42" });
  assert.ok(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", kp.publicKey, fromBase64Url(s!), utf8(`${h}.${c}`)));
});

test("App key import refuses PKCS#1, non-PEM and garbage, without echoing the key", async () => {
  const kp = await rsaKeyPair();
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pkcs1Like = pemWithLabel(der, "RSA " + "PRIVATE KEY");
  await assert.rejects(importAppKey(pkcs1Like), (e: Error) => e instanceof KeyFormatError && /PKCS#1/.test(e.message) && !e.message.includes(pkcs1Like.slice(40, 80)));
  await assert.rejects(importAppKey("not a key"), KeyFormatError);
  await assert.rejects(importAppKey(pemWithLabel(new Uint8Array([1, 2, 3, 4]), "PRIVATE KEY")), KeyFormatError);
});

async function jwks(): Promise<Jwk[]> {
  return [{ ...((await oidcSigningKey()).jwk as Jwk), kid: "k1", alg: "RS256" }];
}
const good = (over: Record<string, unknown> = {}) => ({
  iss: OIDC_ISSUER, aud: "https://github.com/Saturday-Drive", exp: NOW + 300, iat: NOW - 10, nbf: NOW - 10,
  repository_owner: "Saturday-Drive", repository: "Saturday-Drive/nf-four", runner_environment: "github-hosted", ...over,
});

test("verifyRs256: accepts a good token; refuses alg none/HS256, unknown kid, tampering, expiry, future nbf", async () => {
  const keys = await jwks();
  assert.equal((await verifyRs256(await mintJwt({ alg: "RS256", kid: "k1" }, good()), keys, NOW)).ok, true);

  const none = `${toBase64Url(utf8(JSON.stringify({ alg: "none", kid: "k1" })))}.${toBase64Url(utf8(JSON.stringify(good())))}.AAAA`;
  assert.deepEqual(await verifyRs256(none, keys, NOW), { ok: false, reason: "alg" });
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "HS256", kid: "k1" }, good()), keys, NOW), { ok: false, reason: "alg" });
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "RS256", kid: "other" }, good()), keys, NOW), { ok: false, reason: "kid" });

  const t = await mintJwt({ alg: "RS256", kid: "k1" }, good());
  const [h, , s] = t.split(".");
  const forged = `${h}.${toBase64Url(utf8(JSON.stringify(good({ repository: "evil/x" }))))}.${s}`;
  assert.deepEqual(await verifyRs256(forged, keys, NOW), { ok: false, reason: "signature" });

  const otherKey = (await rsaKeyPair()).privateKey;
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "RS256", kid: "k1" }, good(), otherKey), keys, NOW), { ok: false, reason: "signature" });
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "RS256", kid: "k1" }, good({ exp: NOW - 61 })), keys, NOW), { ok: false, reason: "expired" });
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "RS256", kid: "k1" }, good({ exp: undefined })), keys, NOW), { ok: false, reason: "expired" });
  assert.deepEqual(await verifyRs256(await mintJwt({ alg: "RS256", kid: "k1" }, good({ nbf: NOW + 120 })), keys, NOW), { ok: false, reason: "not-yet-valid" });
  for (const junk of ["", "a.b", "a.b.c.d", "x".repeat(9000), "a$.b.c"]) assert.deepEqual(await verifyRs256(junk, keys, NOW), { ok: false, reason: "malformed" });
});

function fixedJwks(keys: Jwk[]): { cache: JwksCache; fetches: () => number } {
  let n = 0;
  const cache = new JwksCache(async () => { n++; return new Response(JSON.stringify({ keys }), { status: 200 }); });
  return { cache, fetches: () => n };
}

const opts = (cache: JwksCache) => ({ jwks: cache, audience: "https://github.com/Saturday-Drive", allowedRepos: ["Saturday-Drive/nf-four"], nowS: NOW });

test("OIDC: only a hosted job in a rack repo of Saturday-Drive, for our audience", async () => {
  const { cache } = fixedJwks(await jwks());
  const mint = (over: Record<string, unknown>) => mintJwt({ alg: "RS256", kid: "k1" }, good(over));
  assert.deepEqual(await verifyActionsToken(await mint({}), opts(cache)), { ok: true, repository: "Saturday-Drive/nf-four" });
  assert.deepEqual(await verifyActionsToken(await mint({ repository: "saturday-drive/NF-FOUR" }), opts(cache)), { ok: true, repository: "saturday-drive/NF-FOUR" });
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ runner_environment: "self-hosted" }, "runner_environment"],
    [{ runner_environment: undefined }, "runner_environment"],
    [{ repository_owner: "Evil-Org" }, "owner"],
    [{ iss: "https://evil.example" }, "iss"],
    [{ aud: "sts.amazonaws.com" }, "aud"],
    [{ repository: "Saturday-Drive/public-site" }, "repository"],
  ];
  for (const [over, reason] of cases) assert.deepEqual(await verifyActionsToken(await mint(over), opts(cache)), { ok: false, reason }, JSON.stringify(over));
  assert.deepEqual(await verifyActionsToken(await mint({ aud: ["x", "https://github.com/Saturday-Drive"] }), opts(cache)), { ok: true, repository: "Saturday-Drive/nf-four" });
});

test("OIDC: the JWKS is cached, and refetched once when a kid is unknown (key rotation)", async () => {
  const keys = await jwks();
  let served: Jwk[] = [];
  let n = 0;
  const cache = new JwksCache(async () => { n++; return new Response(JSON.stringify({ keys: served }), { status: 200 }); });
  const token = await mintJwt({ alg: "RS256", kid: "k1" }, good());
  served = [];
  await cache.get(NOW); // cache filled before rotation, without k1
  served = keys;
  assert.equal((await verifyActionsToken(token, opts(cache))).ok, true);
  assert.equal(n, 2);
  assert.equal((await verifyActionsToken(token, opts(cache))).ok, true);
  assert.equal(n, 2, "cached");
  const bad = new JwksCache(async () => new Response("nope", { status: 500 }));
  await assert.rejects(verifyActionsToken(token, opts(bad)));
});
