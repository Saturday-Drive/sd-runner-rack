/**
 * Files that must never be committed: tool caches that record where a
 * developer is (wrangler's .wrangler/cache/cf.json holds the request's city,
 * ASN and coordinates), local secrets, keys and build output. .gitignore
 * keeps them out of `git add .`; this test catches a forced add in CI.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const FORBIDDEN: Array<[RegExp, string]> = [
  [/(^|\/)\.wrangler\//, "wrangler cache/state (contains the developer's location)"],
  [/(^|\/)\.mf\//, "miniflare local state"],
  [/(^|\/)\.dev\.vars$/, "wrangler local secrets"],
  [/(^|\/)node_modules\//, "installed dependencies"],
  [/(^|\/)\.env(\.(?!example$)[^/]*)?$/, "an env file (only .env.example may be committed)"],
  [/\.(pem|key|p8|p12|pfx)$/, "a key file"],
  [/(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/, "an SSH key"],
  [/\.(sqlite|sqlite3|db)$/, "a local database"],
  [/(^|\/)__pycache__\/|\.pyc$/, "Python bytecode"],
  [/(^|\/)\.claude\/settings\.local\.json$/, "personal Claude settings"],
];

export function forbiddenTracked(paths: string[]): string[] {
  const out: string[] = [];
  for (const p of paths) for (const [re, why] of FORBIDDEN) if (re.test(p)) out.push(`${p}: ${why}`);
  return out;
}

test("no forbidden file is tracked by git", () => {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  assert.ok(files.length > 10, "git ls-files returned the repo");
  assert.deepEqual(forbiddenTracked(files), []);
});

test("the patterns catch what they should and leave ordinary files alone", () => {
  for (const bad of [
    "broker/.wrangler/cache/cf.json", ".wrangler/state/v3/d1/x.sqlite", "broker/.mf/kv", "broker/.dev.vars",
    "node_modules/x/index.js", ".env", "broker/.env.local", "keys/app.pem", "machine.key", "a/id_ed25519",
    "data.sqlite3", "x/__pycache__/a.cpython.pyc", ".claude/settings.local.json",
  ]) assert.equal(forbiddenTracked([bad]).length >= 1, true, bad);
  for (const ok of [
    ".env.example", "broker/wrangler.toml", "images/keys/nodejs-release-keys.asc", "docs/KEYS.md",
    "packages/agent/src/install/keys.ts", "packages/shared/src/keys.ts", ".claude/settings.json", "README.md",
  ]) assert.deepEqual(forbiddenTracked([ok]), [], ok);
});
