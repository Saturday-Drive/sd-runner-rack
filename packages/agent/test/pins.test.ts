/**
 * The agent's runtime pins (src/install/pins.ts) and the bench's
 * (bench/setup/install-runtimes.sh) must be the same release and hash: the
 * M2 numbers are only evidence for the runtime the agent actually installs.
 * A pin bump that touches one file and not the other fails here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GVISOR, KATA } from "../src/install/pins.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const BENCH_SCRIPT = readFileSync(join(REPO, "bench/setup/install-runtimes.sh"), "utf8");

/** Top-level `NAME="value"` assignments in a bash script (exactly one per name, or it throws). */
export function shellVars(text: string, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const hits = [...text.matchAll(new RegExp(`^${n}="([^"\\n]*)"$`, "gm"))];
    if (hits.length !== 1) throw new Error(`${n}: expected one assignment, found ${hits.length}`);
    out[n] = hits[0]![1]!;
  }
  return out;
}

/** Expand ${NAME} references using already-read variables (the script builds URLs this way). */
const expand = (s: string, vars: Record<string, string>) => s.replace(/\$\{(\w+)\}/g, (_, k: string) => vars[k] ?? `\${${k}}`);

/** Every way the bench script and pins.ts disagree ([] = they agree). */
export function pinDrift(script: string, gvisor: { release: string; url: string; sha512: string }, kata: { version: string; url: string; sha256: string }): string[] {
  const v = shellVars(script, ["GVISOR_RELEASE", "GVISOR_URL", "GVISOR_SHA512", "KATA_VERSION", "KATA_URL", "KATA_SHA256"]);
  const p: string[] = [];
  if (v.GVISOR_RELEASE !== gvisor.release) p.push(`gVisor release: bench ${v.GVISOR_RELEASE}, agent ${gvisor.release}`);
  if (expand(v.GVISOR_URL!, v) !== gvisor.url) p.push("gVisor URL differs");
  if (v.GVISOR_SHA512 !== gvisor.sha512) p.push("gVisor sha512 differs");
  if (v.KATA_VERSION !== kata.version) p.push(`Kata version: bench ${v.KATA_VERSION}, agent ${kata.version}`);
  if (expand(v.KATA_URL!, v) !== kata.url) p.push("Kata URL differs");
  if (v.KATA_SHA256 !== kata.sha256) p.push("Kata sha256 differs");
  return p;
}

test("runtime pins: the agent installs exactly what the bench measured (gVisor and Kata)", () => {
  assert.deepEqual(pinDrift(BENCH_SCRIPT, GVISOR, KATA), []);
});

test("runtime pins: well-formed, and each URL names its own release", () => {
  assert.match(GVISOR.release, /^\d{8}$/);
  assert.match(GVISOR.sha512, /^[0-9a-f]{128}$/);
  assert.ok(GVISOR.url.startsWith("https://storage.googleapis.com/gvisor/releases/release/"));
  assert.ok(GVISOR.url.includes(`/${GVISOR.release}/`), "gVisor URL names the pinned release");
  assert.match(KATA.sha256, /^[0-9a-f]{64}$/);
  assert.ok(KATA.url.includes(`/${KATA.version}/kata-static-${KATA.version}-`), "Kata URL names the pinned version");
});

test("runtime pin drift: each kind of disagreement is caught (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    [BENCH_SCRIPT.replace(`GVISOR_RELEASE="${GVISOR.release}"`, 'GVISOR_RELEASE="20990101"'), /gVisor release/],
    [BENCH_SCRIPT.replace(`GVISOR_SHA512="${GVISOR.sha512}"`, `GVISOR_SHA512="${"0".repeat(128)}"`), /gVisor sha512/],
    [BENCH_SCRIPT.replace(/^(GVISOR_URL=".*)\/x86_64\/gvisor\.tar\.bz2"$/m, '$1/aarch64/gvisor.tar.bz2"'), /gVisor URL/],
    [BENCH_SCRIPT.replace(`KATA_VERSION="${KATA.version}"`, 'KATA_VERSION="4.3.1"'), /Kata version/],
    [BENCH_SCRIPT.replace(`KATA_SHA256="${KATA.sha256}"`, `KATA_SHA256="${"0".repeat(64)}"`), /Kata sha256/],
  ];
  for (const [script, want] of cases) {
    assert.notEqual(script, BENCH_SCRIPT, `mutation applied for ${want}`);
    assert.ok(pinDrift(script, GVISOR, KATA).some((p) => want.test(p)), String(want));
  }
  // A missing or doubled assignment is refused, not read as "no drift".
  assert.throws(() => pinDrift(BENCH_SCRIPT.replace(/^GVISOR_SHA512=.*$/m, ""), GVISOR, KATA), /GVISOR_SHA512: expected one/);
  assert.throws(() => pinDrift(`${BENCH_SCRIPT}\nKATA_VERSION="3.32.0"\n`, GVISOR, KATA), /KATA_VERSION: expected one/);
});
