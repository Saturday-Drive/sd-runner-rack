/**
 * bin/sdrr.mjs (issue #20): a Node that can't run TypeScript gets one clear
 * line and exit 1, never a stack trace; a Node that can runs the CLI.
 * `--no-experimental-strip-types` turns this Node's type stripping off, which
 * is exactly what Ubuntu's nodejs package looks like (process.features.typescript
 * is false).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIM = join(CLI, "bin", "sdrr.mjs");

test("shim: with TypeScript support it runs the CLI", () => {
  const r = spawnSync(process.execPath, [SHIM, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\d+\.\d+\.\d+/);
});

test("shim: without TypeScript support, one line naming the fix, exit 1, no stack trace (negative case)", () => {
  const r = spawnSync(process.execPath, ["--no-experimental-strip-types", SHIM, "doctor"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^sdrr: this Node \(v[\d.]+, .+\) can't run TypeScript \(process\.features\.typescript is false;/);
  assert.match(r.stderr, /\.\/setup\.sh node/);
  assert.equal(r.stderr.trim().split("\n").length, 1, "one line");
  assert.doesNotMatch(r.stderr, /ERR_UNKNOWN_FILE_EXTENSION|at .*\(/);
});

test("shim: it is the package's bin, and it is plain JavaScript (no type syntax)", () => {
  const pkg = JSON.parse(readFileSync(join(CLI, "package.json"), "utf8")) as { bin: Record<string, string> };
  assert.equal(pkg.bin.sdrr, "./bin/sdrr.mjs");
  // Before the check nothing may import a .ts file (a static import would fail first).
  const src = readFileSync(SHIM, "utf8");
  assert.doesNotMatch(src, /^import /m);
  assert.ok(src.indexOf("process.features") < src.indexOf('import("../src/index.ts")'));
});
