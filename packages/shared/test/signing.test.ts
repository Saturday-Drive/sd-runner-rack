import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HEADERS, MemoryNonceStore, canonicalString, generateMachineKey, isPublicKey, signRequest, verifyRequest,
  type VerifyInput,
} from "../src/index.ts";

const MACHINE = "abcdefgh23";
const NOW = new Date("2026-11-19T12:00:00.000Z");

async function setup() {
  const keys = await generateMachineKey();
  const body = JSON.stringify({ slot: 0 });
  const headers = await signRequest({ machineId: MACHINE, privateKey: keys.privateKey, method: "POST", path: "/jit", body, now: NOW });
  const nonces = new MemoryNonceStore();
  const input = (over: Partial<VerifyInput> = {}, hdrs: Record<string, string> = headers): VerifyInput => ({
    method: "POST", path: "/jit", body, now: NOW, nonces,
    header: (n) => hdrs[n] ?? null,
    publicKeyFor: async (id) => (id === MACHINE ? keys.publicKey : null),
    ...over,
  });
  return { keys, body, headers, input };
}

test("a correctly signed request verifies", async () => {
  const { input } = await setup();
  assert.deepEqual(await verifyRequest(input()), { ok: true, machineId: MACHINE });
});

test("generated keys have the documented sizes", async () => {
  const { keys } = await setup();
  assert.ok(isPublicKey(keys.publicKey));
  assert.equal(keys.publicKey.length, 43);
  assert.equal(isPublicKey("too-short"), false);
  assert.equal(isPublicKey("!!!"), false);
});

test("a tampered body is rejected", async () => {
  const { input } = await setup();
  assert.equal((await verifyRequest(input({ body: JSON.stringify({ slot: 1 }) }))).ok, false);
});

test("the same signature on another path is rejected", async () => {
  const { input } = await setup();
  const r = await verifyRequest(input({ path: "/logs" }));
  assert.deepEqual(r, { ok: false, reason: "bad-signature" });
});

test("another method is rejected", async () => {
  const { input } = await setup();
  assert.deepEqual(await verifyRequest(input({ method: "GET" })), { ok: false, reason: "bad-signature" });
});

test("a tampered timestamp is rejected even inside the window", async () => {
  const { input, headers } = await setup();
  const shifted = { ...headers, [HEADERS.timestamp]: "2026-11-19T12:00:01.000Z" };
  assert.deepEqual(await verifyRequest(input({}, shifted)), { ok: false, reason: "bad-signature" });
});

test("clock skew beyond ±300 s is rejected, at the edge it's accepted", async () => {
  const { input } = await setup();
  assert.deepEqual(await verifyRequest(input({ now: new Date(NOW.getTime() + 301_000) })), { ok: false, reason: "clock-skew" });
  assert.deepEqual(await verifyRequest(input({ now: new Date(NOW.getTime() - 301_000) })), { ok: false, reason: "clock-skew" });
  assert.equal((await verifyRequest(input({ now: new Date(NOW.getTime() + 300_000) }))).ok, true);
});

test("a replayed request is rejected", async () => {
  const { input } = await setup();
  assert.equal((await verifyRequest(input())).ok, true);
  assert.deepEqual(await verifyRequest(input()), { ok: false, reason: "replay" });
});

test("a bad signature does not consume the nonce", async () => {
  const { input, headers } = await setup();
  const forged = { ...headers, [HEADERS.signature]: headers[HEADERS.signature]!.replace(/^./, (c) => (c === "A" ? "B" : "A")) };
  assert.deepEqual(await verifyRequest(input({}, forged)), { ok: false, reason: "bad-signature" });
  // The genuine request still goes through afterwards.
  assert.equal((await verifyRequest(input())).ok, true);
});

test("a signature from another key is rejected", async () => {
  const { input } = await setup();
  const other = await generateMachineKey();
  assert.deepEqual(await verifyRequest(input({ publicKeyFor: async () => other.publicKey })), { ok: false, reason: "bad-signature" });
});

test("unknown machine, bad id, missing headers, bad nonce, garbage signature", async () => {
  const { input, headers } = await setup();
  assert.deepEqual(await verifyRequest(input({ publicKeyFor: async () => null })), { ok: false, reason: "unknown-machine" });
  assert.deepEqual(await verifyRequest(input({}, { ...headers, [HEADERS.machine]: "ABC" })), { ok: false, reason: "bad-machine-id" });
  const { [HEADERS.nonce]: _, ...noNonce } = headers;
  assert.deepEqual(await verifyRequest(input({}, noNonce)), { ok: false, reason: "missing-headers" });
  assert.deepEqual(await verifyRequest(input({}, { ...headers, [HEADERS.nonce]: "short" })), { ok: false, reason: "bad-nonce" });
  assert.deepEqual(await verifyRequest(input({}, { ...headers, [HEADERS.timestamp]: "yesterday" })), { ok: false, reason: "bad-timestamp" });
  assert.deepEqual(await verifyRequest(input({}, { ...headers, [HEADERS.signature]: "%%%" })), { ok: false, reason: "bad-signature" });
});

test("the canonical string binds every part", async () => {
  const s = await canonicalString("post", "/jit", "2026-11-19T12:00:00.000Z", "n".repeat(16), "{}");
  assert.equal(s.split("\n").length, 6);
  assert.match(s, /^SDRR-SIG-V1\nPOST\n\/jit\n2026-11-19T12:00:00\.000Z\nn{16}\n[0-9a-f]{64}$/);
});
