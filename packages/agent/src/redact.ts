/**
 * Removes token-like strings from runner logs before they leave the machine
 * (docs/ARCHITECTURE.md "Job lifecycle" step 7; CACHING C8 spirit: no
 * tokens stored). The broker re-redacts server-side; this is the first pass.
 *
 * Over-redacting a log line costs nothing; leaking a token costs a lot, so
 * the patterns are broad. Each match becomes `[REDACTED:<kind>]`.
 */

import { looksLikeSecret } from "@sdrr/shared";
import { printable } from "@sdrr/isolation";

const RULES: Array<[RegExp, string]> = [
  // PEM private keys, whole block.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "private-key"],
  // A bare PEM header (or footer): a key cut off, or only its first line in a message.
  [/-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/g, "private-key"],
  // GitHub tokens (classic prefixes and fine-grained).
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "github-token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github-token"],
  // JWTs (ACTIONS_RUNTIME_TOKEN, OIDC tokens, ...): header.payload.signature.
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "jwt"],
  // Authorization headers and "token: ..." style values.
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "auth"],
  // Azure blob SAS signatures (cache/artifact URLs carry `sig=`).
  [/([?&](?:sig|se|sv|sp|skoid|sktid|skt|ske|sks|skv)=)[^&\s"']+/gi, "sas"],
  // Known secret-bearing JSON/env fields.
  [/("(?:AccessToken|accessToken|access_token|token|Token|jitconfig|encoded_jit_config|ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|privateKey|private_key)"\s*:\s*")[^"]+(")/g, "field"],
  // RSA key parameters as JSON fields (the runner's .credentials_rsaparams:
  // modulus, exponent, d, p, q, dp, dq, inverseQ), in case that file or a
  // dump of it ever reaches a log. Only with a long base64/base64url value
  // (20+ characters), so `"p": "page-2"` stays; p, q, dp, dq of a 2048-bit
  // key are ~172 characters, under the 200 of the blob rule below. Also
  // matched with escaped quotes, any depth (JSON inside a JSON log line),
  // with JSON escapes inside the value (`+` for `+`, as
  // System.Text.Json writes it; `\/` for `/`, as PHP's json_encode does),
  // and with the closing quote cut off (a truncated line). Once 20 such
  // characters matched, everything up to the end of the JSON string goes.
  [/(\\*"(?:modulus|exponent|d|p|q|dp|dq|inverseQ)\\*"\s*:\s*\\*")(?:[A-Za-z0-9+/_=-]|\\+u002[bBfF]|\\+\/){20,}(?:[^"\\\s]|\\+(?!\\*"))*(\\*"?)/gi, "field"],
  [/\b((?:ACTIONS_RUNTIME_TOKEN|ACTIONS_ID_TOKEN_REQUEST_TOKEN|GITHUB_TOKEN|SDRR_JIT_CONFIG)\s*[=:]\s*)\S+/g, "env"],
  // Long base64 blobs (an encoded JIT config is several hundred chars).
  [/\b[A-Za-z0-9+/]{200,}={0,2}/g, "blob"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, kind] of RULES) {
    out = out.replace(re, (...m: string[]) => {
      // Keep a prefix group (field name, `?sig=`) when the pattern has one.
      const groups = m.slice(1, -2);
      if (kind === "field") return `${groups[0]}[REDACTED:${kind}]${groups[1]}`;
      if (kind === "sas" || kind === "env") return `${groups[0]}[REDACTED:${kind}]`;
      if (kind === "auth") return `${groups[0]} [REDACTED:${kind}]`;
      return `[REDACTED:${kind}]`;
    });
  }
  return out;
}

/** What a problem line becomes when it still looks like a credential after redaction. */
export const WITHHELD = "problem withheld (looked like a credential)";

/**
 * One problem line, safe for the world-readable status file and the
 * heartbeat detail (which the broker stores): redacted, made printable,
 * one line, at most `max` characters. A line that still looks like a
 * credential (the shared contract's looksLikeSecret, the same check the
 * status file is validated with) becomes WITHHELD instead: it is never
 * sent or written, and the rest still is.
 */
export function safeProblem(p: string, max = 300): string {
  const line = printable(redact(p), max).replace(/[\t\n]+/g, " ");
  return looksLikeSecret(line) ? WITHHELD : line;
}
