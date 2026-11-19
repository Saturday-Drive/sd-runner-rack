import { test } from "node:test";
import assert from "node:assert/strict";
import {
  approveResponse, capacityResponse, enrollFinishRequest, enrollFinishResponse, enrollStartRequest, enrollStartResponse,
  errorResponse, heartbeatRequest, heartbeatResponse, jitRequest, jitResponse, logsRequest, logsResponse, machinesResponse,
  parseCapacityLabels, parseJson, revokeRequest, revokeResponse, type Validator,
} from "../src/index.ts";

const pub = "A".repeat(43);
const facts = { arch: "x64", cpus: 4, ram_gib: 7.1, x64_level: "v3", ssd: true, flavors: ["base", "node"] };
const iso = "2026-11-19T12:00:00.000Z";

/** Each validator: a good example, plus bad ones that must be refused. */
const CASES: Array<[string, Validator<unknown>, unknown, unknown[]]> = [
  ["enrollStartRequest", enrollStartRequest as Validator<unknown>, { public_key: pub, facts, runtime: "gvisor" }, [
    { public_key: pub, facts, runtime: "gvisor", extra: 1 },          // unknown field
    { public_key: "short", facts, runtime: "gvisor" },                 // bad key
    { public_key: pub, facts: { ...facts, cpus: 0 }, runtime: "gvisor" },
    { public_key: pub, facts: { ...facts, flavors: ["node", "node"] }, runtime: "gvisor" }, // duplicate flavor
    { public_key: pub, facts: { ...facts, flavors: ["android"] }, runtime: "gvisor" },      // not a v1 flavor
    { public_key: pub, facts: { ...facts, arch: "x86" }, runtime: "gvisor" },
    { public_key: pub, facts, runtime: "Run C" },
    { public_key: pub, facts },                                        // missing runtime
    null, [], "x",
  ]],
  ["enrollStartResponse", enrollStartResponse as Validator<unknown>,
    { enrollment_id: "e".repeat(22), machine_id: "abcdefgh23", github_client_id: "Iv1.abc123", expires_at: iso }, [
      { enrollment_id: "e".repeat(22), machine_id: "abc", github_client_id: "Iv1.abc123", expires_at: iso },
      { enrollment_id: "e".repeat(22), machine_id: "abcdefgh23", github_client_id: "Iv1.abc123", expires_at: "soon" },
    ]],
  ["enrollFinishRequest", enrollFinishRequest as Validator<unknown>, { enrollment_id: "e".repeat(22), proof: "p".repeat(86) }, [
    { enrollment_id: "e".repeat(22), proof: "p".repeat(85) },
    { enrollment_id: "e".repeat(22), proof: "p".repeat(86), github_token: "x" }, // tokens never in the body
  ]],
  ["enrollFinishResponse", enrollFinishResponse as Validator<unknown>, { machine_id: "abcdefgh23", owner: "New0", status: "pending" }, [
    { machine_id: "abcdefgh23", owner: "New0", status: "approved" }, // finish can only ever produce pending
  ]],
  ["approveResponse", approveResponse as Validator<unknown>, { machine_id: "abcdefgh23", status: "approved", approved_by: "an-admin" }, [
    { machine_id: "abcdefgh23", status: "approved", approved_by: "-bad-" },
  ]],
  ["jitRequest", jitRequest as Validator<unknown>, { slot: 0 }, [
    { slot: 16 }, { slot: -1 }, { slot: 1.5 }, { slot: "0" },
    { slot: 0, runner_group_id: 1 }, // a machine can never choose its group (rule 2)
    { slot: 0, labels: ["x"] },      // ... or its labels
  ]],
  ["jitResponse", jitResponse as Validator<unknown>,
    { runner_name: "sdrr-abcdefgh23-0-1", labels: ["self-hosted", "sd-rack"], encoded_jit_config: "eyJhIjoiYiJ9", expires_at: iso }, [
      { runner_name: "my-runner", labels: ["self-hosted"], encoded_jit_config: "eyJ9", expires_at: iso },
      { runner_name: "sdrr-abcdefgh23-0-1", labels: [], encoded_jit_config: "eyJ9", expires_at: iso },
      { runner_name: "sdrr-abcdefgh23-0-1", labels: ["Bad Label"], encoded_jit_config: "eyJ9", expires_at: iso },
      { runner_name: "sdrr-abcdefgh23-0-1", labels: ["x"], encoded_jit_config: "a b", expires_at: iso },
    ]],
  ["heartbeatRequest", heartbeatRequest as Validator<unknown>,
    { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] }, [
      { healthy: "yes", isolation: "ok", detail: "", runner_version: "2.338.2", flavors: [] },
      { healthy: true, isolation: "maybe", detail: "", runner_version: "2.338.2", flavors: [] },
      { healthy: true, isolation: "ok", detail: "x".repeat(501), runner_version: "2.338.2", flavors: [] },
      { healthy: true, isolation: "ok", detail: "", runner_version: "latest", flavors: [] },
    ]],
  ["heartbeatResponse", heartbeatResponse as Validator<unknown>, { status: "approved", paused_by_watchdog: false }, [
    { status: "active", paused_by_watchdog: false },
  ]],
  ["revokeRequest", revokeRequest as Validator<unknown>, { reason: "machine sold" }, [{ reason: 1 }, {}]],
  ["revokeResponse", revokeResponse as Validator<unknown>, { machine_id: "abcdefgh23", status: "revoked", runners_deleted: 2 }, [
    { machine_id: "abcdefgh23", status: "revoked", runners_deleted: -1 },
  ]],
  ["machinesResponse", machinesResponse as Validator<unknown>, { machines: [
    { machine_id: "abcdefgh23", owner: "New0", status: "pending", labels: ["self-hosted"], runtime: "gvisor", last_seen: null, enrolled_at: iso,
      agent_version: null, agent_commit: null, rack_config_hash: null, runner_version: null, rack_config: "outdated" },
  ] }, [
    { machines: [{ machine_id: "abcdefgh23", owner: "New0", status: "pending", labels: [], runtime: "gvisor", last_seen: "never", enrolled_at: iso }] },
  ]],
  ["capacityResponse", capacityResponse as Validator<unknown>, { labels: ["sd-rack"], idle: 0 }, [{ labels: ["sd-rack"], idle: -1 }]],
  ["logsRequest", logsRequest as Validator<unknown>, { runner_name: "sdrr-abcdefgh23-0-1", content_base64: "H4sIAAAA", sha256: "a".repeat(64) }, [
    { runner_name: "sdrr-abcdefgh23-0-1", content_base64: "not base64!", sha256: "a".repeat(64) },
    { runner_name: "sdrr-abcdefgh23-0-1", content_base64: "H4sIAAAA", sha256: "A".repeat(64) },
    { runner_name: "../../etc/passwd", content_base64: "H4sIAAAA", sha256: "a".repeat(64) },
  ]],
  ["logsResponse", logsResponse as Validator<unknown>, { stored: true, expires_at: iso }, [{ stored: false, expires_at: iso }]],
  ["errorResponse", errorResponse as Validator<unknown>, { error: "forbidden", message: "Machine is pending." }, [
    { error: "Not Approved", message: "x" }, { error: "not_approved", message: "x" },
  ]],
];

for (const [name, v, good, bads] of CASES) {
  test(`${name}: accepts a valid value`, () => {
    const r = v(good);
    assert.ok(r.ok, r.ok ? "" : r.error);
  });
  test(`${name}: refuses malformed values`, () => {
    for (const bad of bads) assert.equal(v(bad).ok, false, JSON.stringify(bad));
  });
}

test("errors say where the problem is", () => {
  const r = enrollStartRequest({ public_key: pub, facts: { ...facts, ram_gib: "8" }, runtime: "gvisor" });
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.error, /facts\.ram_gib/);
});

test("parseJson never throws", () => {
  assert.deepEqual(parseJson("{", jitRequest), { ok: false, error: "invalid JSON" });
  assert.deepEqual(parseJson('{"slot":3}', jitRequest), { ok: true, value: { slot: 3 } });
});

test("capacity labels query", () => {
  assert.deepEqual(parseCapacityLabels("self-hosted,sd-rack,x64"), ["self-hosted", "sd-rack", "x64"]);
  assert.equal(parseCapacityLabels(null), null);
  assert.equal(parseCapacityLabels(""), null);
  assert.equal(parseCapacityLabels("a,a"), null);
  assert.equal(parseCapacityLabels("Bad Label"), null);
  assert.equal(parseCapacityLabels(Array.from({ length: 33 }, (_, i) => `l${i}`).join(",")), null);
});
