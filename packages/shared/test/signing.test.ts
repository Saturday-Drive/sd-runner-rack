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

// Regression (2026-11-19): MemoryNonceStore swept expired nonces by the wall
// clock while expiry came from the request timestamp, so once real time was
// past NOW + 300 s every nonce expired as it was stored and replays went
// through. Replay detection must hold at any verifier clock, far from today.
for (const iso of ["2001-01-01T00:00:00.000Z", "2099-12-31T23:00:00.000Z"]) {
  test(`a replay is rejected when the verifier clock is ${iso}`, async () => {
    const keys = await generateMachineKey();
    const now = new Date(iso);
    const body = "{}";
    const headers = await signRequest({ machineId: MACHINE, privateKey: keys.privateKey, method: "POST", path: "/jit", body, now });
    const nonces = new MemoryNonceStore();
    const input: VerifyInput = {
      method: "POST", path: "/jit", body, now, nonces,
      header: (n) => headers[n] ?? null,
      publicKeyFor: async () => keys.publicKey,
    };
    assert.equal((await verifyRequest(input)).ok, true);
    assert.deepEqual(await verifyRequest(input), { ok: false, reason: "replay" });
    // Still a replay at the far edge of the window.
    assert.deepEqual(await verifyRequest({ ...input, now: new Date(now.getTime() + 300_000) }), { ok: false, reason: "replay" });
  });
}

test("the memory store sweeps by the clock it is given, never the wall clock", async () => {
  const store = new MemoryNonceStore();
  const t = Date.parse("2099-01-01T00:00:00.000Z");
  assert.equal(await store.checkAndStore(MACHINE, "n1", t + 1000, t), false);
  assert.equal(await store.checkAndStore(MACHINE, "n1", t + 1000, t + 999), true, "kept until it expires");
  assert.equal(await store.checkAndStore(MACHINE, "n2", t + 5000, t + 2000), false);
  // n1 expired at t+1000; at t+2000 it was swept, so it is new again (the
  // verifier's ±300 s window is what rejects a request that old).
  assert.equal(await store.checkAndStore(MACHINE, "n1", t + 9000, t + 2001), false);
  // Another machine with the same nonce is independent.
  assert.equal(await store.checkAndStore("zzzzzzzz22", "n2", t + 5000, t + 2002), false);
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
