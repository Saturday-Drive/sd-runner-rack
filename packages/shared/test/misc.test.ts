/** Status transitions, runner-group config, encoding, validators, and the "runtime-neutral" rule. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BLOCKED_IPV4, JOB_USER, MACHINE_STATUSES, RUNNER_USER, array, canTransition, fromBase64Url, int, mayRequestJit,
  object, objectWithOptional, runnerGroupConfigured, sha256Hex, str, toBase64Url, validateRunnerGroupConfig,
} from "../src/index.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

test("status transitions: revoked is terminal, pending can't go unhealthy, only approved gets JIT", () => {
  assert.equal(canTransition("pending", "approved"), true);
  assert.equal(canTransition("pending", "unhealthy"), false);
  assert.equal(canTransition("unhealthy", "approved"), true);
  for (const s of MACHINE_STATUSES) assert.equal(canTransition("revoked", s), false);
  for (const s of MACHINE_STATUSES) assert.equal(canTransition(s, "revoked"), s !== "revoked");
  assert.deepEqual(MACHINE_STATUSES.filter(mayRequestJit), ["approved"]);
});

const groupGood = { name: "sd-runner-rack", group_id: null, visibility: "selected", allows_public_repositories: false,
  repositories: ["Saturday-Drive/nf-four"] };

test("runner group config: good, and every unsafe variant refused", () => {
  assert.ok(validateRunnerGroupConfig(groupGood).ok);
  assert.ok(validateRunnerGroupConfig({ ...groupGood, $comment: "x" }).ok);
  for (const bad of [
    { ...groupGood, visibility: "all" },
    { ...groupGood, allows_public_repositories: true },
    { ...groupGood, name: "other-group" },
    { ...groupGood, repositories: ["SomeoneElse/repo"] },            // outside the org
    { ...groupGood, repositories: ["Saturday-Drive/x", "saturday-drive/X"] }, // case-insensitive duplicate
    { ...groupGood, group_id: 0 },
    { ...groupGood, restricted_to_workflows: true },                 // unknown field
  ]) assert.equal(validateRunnerGroupConfig(bad).ok, false, JSON.stringify(bad));
});

test("runnerGroupConfigured is false until the id is recorded", () => {
  const a = validateRunnerGroupConfig(groupGood);
  const b = validateRunnerGroupConfig({ ...groupGood, group_id: 7, restricted_workflows: ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"] });
  assert.ok(a.ok && b.ok);
  assert.equal(runnerGroupConfigured(a.value), false);
  assert.equal(runnerGroupConfigured(b.value), true);
});

test("base64url round-trips all byte values and refuses other alphabets", () => {
  const bytes = new Uint8Array(256).map((_, i) => i);
  assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
  assert.doesNotMatch(toBase64Url(bytes), /[+/=]/);
  assert.throws(() => fromBase64Url("a+b/"));
});

test("sha256Hex matches a known vector", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("validators: strict objects, bounds, optional fields", () => {
  const v = objectWithOptional({ a: int({ min: 1 }), b: str({ max: 2 }) }, ["b"]);
  assert.deepEqual(v({ a: 1 }), { ok: true, value: { a: 1 } });
  assert.equal(object({ a: int() })({}).ok, false); // plain object: every key required
  assert.equal(v({ a: 0 }).ok, false);
  assert.equal(v({ a: 1, b: "abc" }).ok, false);
  assert.equal(v({ a: 1, c: 1 }).ok, false);
  assert.equal(v({ b: "x" }).ok, false);
  assert.equal(array(int(), { max: 1 })([1, 2]).ok, false);
  assert.equal(int()(Number.NaN).ok, false);
});

test("shared constants agree with the rest of the project", () => {
  assert.equal(JOB_USER, "61000:61000");
  assert.equal(RUNNER_USER, "61001:61001");
  assert.equal(BLOCKED_IPV4.length, 11);
});

test("the contract is runtime-neutral: no node: imports and no Node globals in src/", () => {
  for (const f of readdirSync(SRC).filter((x) => x.endsWith(".ts"))) {
    const text = readFileSync(join(SRC, f), "utf8");
    assert.doesNotMatch(text, /from\s+["']node:|require\(|\bBuffer\b|\bprocess\./, f);
  }
});
