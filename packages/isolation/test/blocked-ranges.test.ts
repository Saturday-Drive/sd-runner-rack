/**
 * BLOCKED_IPV4 (packages/shared) is what the rules drop for jobs; the
 * policy itself is the "The policy: lan-deny" table in
 * docs/NETWORK-ISOLATION.md. This ties the two together exactly, so neither
 * can change without the other: every range the doc lists is blocked, and
 * every blocked range is in the doc.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BLOCKED_IPV4 } from "@sdrr/shared";
import { cidrRange } from "../src/ruleset.ts";

const DOC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "docs", "NETWORK-ISOLATION.md");

// The doc's table, by hand (docs/NETWORK-ISOLATION.md "The policy: lan-deny").
// 255.255.255.255/32 is inside 240.0.0.0/4, so the code doesn't list it on its own.
const EXPECTED = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
];

/** Every CIDR in backticks in the lan-deny table rows of the doc. */
function docRanges(): string[] {
  const text = readFileSync(DOC, "utf8");
  const start = text.indexOf("| Range");
  assert.ok(start >= 0, "the lan-deny table (a '| Range' header) is in NETWORK-ISOLATION.md");
  const table = text.slice(start).split("\n\n")[0]!;
  return [...table.matchAll(/`(\d+\.\d+\.\d+\.\d+\/\d+)`/g)].map((m) => m[1]!);
}

const covered = (cidr: string, by: readonly string[]) => {
  const r = cidrRange(cidr)!;
  return by.some((b) => { const br = cidrRange(b)!; return r[0] >= br[0] && r[1] <= br[1]; });
};

test("BLOCKED_IPV4 is exactly the documented lan-deny list", () => {
  assert.deepEqual([...BLOCKED_IPV4].sort(), [...EXPECTED].sort());
});

test("every range in the NETWORK-ISOLATION.md table is blocked, and every blocked range is in the table", () => {
  const doc = docRanges();
  assert.ok(doc.length >= EXPECTED.length, `parsed ${doc.length} ranges from the doc`);
  for (const d of doc) assert.ok(covered(d, BLOCKED_IPV4), `${d} (in the doc) isn't covered by BLOCKED_IPV4`);
  for (const b of BLOCKED_IPV4) assert.ok(doc.includes(b), `${b} (blocked) isn't listed in the doc's table`);
});
