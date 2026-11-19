/**
 * Machine-key hygiene (moved here from the broker so the CLI, the agent and
 * the broker apply the same rule).
 *
 * `isPublicKey` only checks that a key is 32 bytes. Some 32-byte values are
 * small-order Ed25519 points, for which signatures can be forged without any
 * private key, depending on the verifier. We refuse them, like libsodium's
 * crypto_sign_verify blocklist: the identity (order 1), the order-2 and
 * order-4 points and the order-8 points, in their canonical and
 * non-canonical (y >= p, flipped sign bit) encodings.
 */

import { fromBase64Url, toHex } from "./encoding.ts";
import { isPublicKey } from "./signing.ts";

export const SMALL_ORDER_ED25519_HEX: ReadonlySet<string> = new Set([
  // order 1 (identity, y = 1) and its non-canonical form y = p + 1
  "0100000000000000000000000000000000000000000000000000000000000000",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  // order 2 (y = p - 1)
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  // order 4 (y = 0), both sign bits, and y = p (non-canonical 0)
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  // order 8, both sign bits
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  // order 1 / 2 with the sign bit set (non-canonical)
  "0100000000000000000000000000000000000000000000000000000000000080",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
]);

/** A 32-byte Ed25519 key that isn't a small-order point and that WebCrypto can import. */
export async function isAcceptableMachineKey(publicKey: string): Promise<boolean> {
  if (!isPublicKey(publicKey)) return false;
  const raw = fromBase64Url(publicKey);
  if (SMALL_ORDER_ED25519_HEX.has(toHex(raw))) return false;
  try {
    await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    return true;
  } catch {
    return false;
  }
}
