import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BROKER_ERROR_CODES, ERROR_HTTP_STATUS, JIT_USE_WITHIN_S, MAX_SLOTS_V1, SMALL_ORDER_ED25519_HEX, errorResponse,
  fromBase64Url, generateMachineKey, healthResponse, isAcceptableMachineKey, isRetryableBrokerError, slotsFor,
  toBase64Url, validateRunnerGroupConfig,
} from "../src/index.ts";

const hexToB64u = (h: string) => toBase64Url(Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16))));

test("machine keys: every small-order point is refused, a real key is accepted", async () => {
  assert.equal(SMALL_ORDER_ED25519_HEX.size, 14);
  for (const h of SMALL_ORDER_ED25519_HEX) {
    assert.equal(fromBase64Url(hexToB64u(h)).length, 32);
    assert.equal(await isAcceptableMachineKey(hexToB64u(h)), false, h);
  }
  assert.equal(await isAcceptableMachineKey("short"), false);
  assert.equal(await isAcceptableMachineKey(""), false);
  assert.equal(await isAcceptableMachineKey((await generateMachineKey()).publicKey), true);
});

test("slotsFor: 1 slot below 15 GiB, 2 from 15 GiB (a 16 GB machine), never more in v1", () => {
  assert.equal(slotsFor({ ram_gib: 7.1 }), 1);
  assert.equal(slotsFor({ ram_gib: 14.99 }), 1);
  assert.equal(slotsFor({ ram_gib: 15 }), 2);
  assert.equal(slotsFor({ ram_gib: 15.5 }), 2);
  assert.equal(slotsFor({ ram_gib: 512 }), MAX_SLOTS_V1);
  assert.equal(MAX_SLOTS_V1, 2);
});

test("slotsFor: a small machine gets exactly 1 slot, a too-small one none (the broker then refuses every /jit)", () => {
  assert.equal(slotsFor({ ram_gib: 3.2 }), 1);
  assert.equal(slotsFor({ ram_gib: 3 }), 1);
  assert.equal(slotsFor({ ram_gib: 2.99 }), 0);
  assert.equal(slotsFor({ ram_gib: 0.5 }), 0);
});

test("error codes: known codes validate, anything else is refused; statuses as documented", () => {
  assert.ok(errorResponse({ error: "slot_busy", message: "x" }).ok);
  assert.equal(errorResponse({ error: "made_up_code", message: "x" }).ok, false);
  assert.equal(errorResponse({ error: "slot_busy" }).ok, false);
  assert.equal(ERROR_HTTP_STATUS.slot_busy, 409);
  assert.equal(ERROR_HTTP_STATUS.rack_paused, 503);
  assert.equal(ERROR_HTTP_STATUS.rack_full, 503);
  assert.equal(ERROR_HTTP_STATUS.rate_limited, 429);
  // #40 B2: a slot beyond the enrolled RAM has its own code, distinct from forbidden/bad_request, and is not retried.
  assert.equal(ERROR_HTTP_STATUS.slot_out_of_range, 409);
  assert.ok(errorResponse({ error: "slot_out_of_range", message: "x" }).ok);
  assert.equal(isRetryableBrokerError("slot_out_of_range"), false);
  for (const c of BROKER_ERROR_CODES) assert.match(c, /^[a-z][a-z0-9_]*$/);
});

test("retryable errors: back off and retry; auth errors are never retried", () => {
  for (const c of ["slot_busy", "rack_paused", "rack_full", "rate_limited"] as const) assert.equal(isRetryableBrokerError(c), true, c);
  for (const c of ["unauthorized", "forbidden", "bad_request", "not_found", "conflict", "too_large"] as const) {
    assert.equal(isRetryableBrokerError(c), false, c);
  }
});

test("JIT configs must be used within 10 minutes", () => {
  assert.equal(JIT_USE_WITHIN_S, 600);
});

const health = {
  watchdog: { ok: true, problems: [], checked_at: "2026-11-19T12:00:00.000Z" },
  minting: { allowed: true, reason: "" },
  alerts: { last_failure_at: null, failures: 0 },
  pending_machines: 1,
  open_runners: 3,
};

test("/health: the documented shape validates; missing or extra fields are refused", () => {
  assert.ok(healthResponse(health).ok);
  assert.ok(healthResponse({ ...health, watchdog: null }).ok);
  assert.equal(healthResponse({ ...health, extra: 1 }).ok, false);
  assert.equal(healthResponse({ ...health, open_runners: -1 }).ok, false);
  const { minting: _m, ...noMinting } = health;
  assert.equal(healthResponse(noMinting).ok, false);
});

const group = { name: "sd-runner-rack", group_id: 7, visibility: "selected", allows_public_repositories: false,
  repositories: ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"] };

test("runner group: restricted_workflows required once group_id is set, only full refs in listed repos", () => {
  assert.equal(validateRunnerGroupConfig(group).ok, false, "absent with a group_id is refused (#40 S2)");
  assert.ok(validateRunnerGroupConfig({ ...group, group_id: null }).ok, "absent is fine while the group isn't recorded");
  assert.ok(validateRunnerGroupConfig({ ...group, restricted_workflows: ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"] }).ok);
  assert.ok(validateRunnerGroupConfig({ ...group, restricted_workflows: ["saturday-drive/NF-four/.github/workflows/ci.yaml@main"].map((w) => w.replace("saturday-drive", "Saturday-Drive")) }).ok);
  for (const bad of [
    [],                                                                      // present but empty
    ["Saturday-Drive/other-repo/.github/workflows/ci.yml@main"],            // repo not in the group
    ["SomeoneElse/nf-four/.github/workflows/ci.yml@main"],                  // outside the org
    ["Saturday-Drive/nf-four/.github/workflows/ci.yml"],                    // no ref
    ["Saturday-Drive/nf-four/.github/workflows/../../evil.yml@main"],       // path tricks
    ["Saturday-Drive/nf-four/.github/workflows/ci.yml@main", "Saturday-Drive/nf-four/.github/workflows/ci.yml@main"], // duplicate
  ]) assert.equal(validateRunnerGroupConfig({ ...group, restricted_workflows: bad }).ok, false, JSON.stringify(bad));
});
