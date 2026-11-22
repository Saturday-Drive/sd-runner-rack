/**
 * The PR #8 contract pieces: the rack config hash and standing
 * (rack-config.ts), the heartbeat's version fields and the `outdated` error
 * (api.ts), and the local protocol between the agent's two processes
 * (ipc.ts). Every guard has negative cases.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ERROR_HTTP_STATUS, IPC_MAX_LINE, OUTDATED_FIX, agentStatus, canonicalJson, clientIdResponse, compareVersions, heartbeatRequest,
  ipcLine, isRetryableBrokerError, machineSummary, parseNetMessage, parseRootMessage, rackConfigHash, rackExpectation, rackStanding,
  type RackExpectation,
} from "../src/index.ts";

const HB = { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"] };
const HASH = "a".repeat(64);
const COMMIT = "c".repeat(40);

// ---------------------------------------------------------------- rack config

test("canonicalJson: keys sorted at every level, arrays kept in order, no whitespace", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, 1], c: "x" } }), '{"a":{"c":"x","d":[3,1]},"b":1}');
  assert.equal(canonicalJson(JSON.parse('{ "z" : null , "y": true }')), '{"y":true,"z":null}');
  assert.throws(() => canonicalJson({ a: undefined }), /not a JSON value/);
  assert.throws(() => canonicalJson(Number.NaN), /finite/);
  assert.throws(() => canonicalJson(() => 1), /not a JSON value/);
});

test("rackConfigHash: the same content in any key order or layout hashes the same; any value change doesn't", async () => {
  const a = await rackConfigHash(JSON.parse('{"rack_config_version":3,"images":{"base":"x@sha256:1","node":"y@sha256:2"}}'));
  const b = await rackConfigHash(JSON.parse('{\n  "images": {"node":"y@sha256:2", "base":"x@sha256:1"},\n  "rack_config_version": 3\n}'));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  // An image digest is part of the identity.
  assert.notEqual(a, await rackConfigHash({ rack_config_version: 3, images: { base: "x@sha256:1", node: "y@sha256:3" } }));
  // Array order matters (resolvers, mirrors).
  assert.notEqual(await rackConfigHash({ r: [1, 2] }), await rackConfigHash({ r: [2, 1] }));
});

test("compareVersions: numeric per part; refuses anything that isn't x.y.z", () => {
  assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
  assert.equal(compareVersions("2.0.0", "2.0.0"), 0);
  assert.ok(compareVersions("0.9.0", "1.0.0") < 0);
  for (const bad of ["1.0", "v1.0.0", "1.0.0-rc1", ""]) assert.throws(() => compareVersions(bad, "1.0.0"), /x\.y\.z/);
});

test("rackExpectation: version 0 = not published (null), and then holds nothing but $comment", async () => {
  assert.deepEqual(await rackExpectation({ rack_config_version: 0 }), { ok: true, value: null });
  assert.deepEqual(await rackExpectation({ $comment: "not yet", rack_config_version: 0 }), { ok: true, value: null });
  // A half-filled unpublished file must not pass for "unpublished but fine".
  const half = await rackExpectation({ rack_config_version: 0, broker_url: "https://b.example" });
  assert.equal(half.ok, false);
});

test("rackExpectation: a published file needs min_agent_version; malformed files are refused", async () => {
  const raw = { rack_config_version: 2, min_agent_version: "1.0.0", runtime: "gvisor" };
  const r = await rackExpectation(raw);
  assert.ok(r.ok && r.value);
  assert.equal(r.value.version, 2);
  assert.equal(r.value.minAgentVersion, "1.0.0");
  assert.equal(r.value.hash, await rackConfigHash(raw));
  for (const bad of [null, [], "x", {}, { rack_config_version: -1 }, { rack_config_version: 1.5 }, { rack_config_version: 1 },
    { rack_config_version: 1, min_agent_version: "1.0" }, { rack_config_version: "1", min_agent_version: "1.0.0" }]) {
    assert.equal((await rackExpectation(bad)).ok, false, JSON.stringify(bad));
  }
});

test("rackStanding: current only on the same hash AND an agent at least the minimum; old agents are outdated", () => {
  const e: RackExpectation = { version: 4, hash: HASH, minAgentVersion: "1.2.0" };
  assert.equal(rackStanding({ agent_version: "1.2.0", rack_config_hash: HASH }, e).standing, "current");
  assert.equal(rackStanding({ agent_version: "1.10.0", rack_config_hash: HASH }, e).standing, "current");
  const cases: Array<[string | null, string | null, RegExp]> = [
    ["1.1.9", HASH, /older than the rack's minimum 1\.2\.0/],
    ["1.2.0", "b".repeat(64), /isn't the rack's current/],
    [null, HASH, /doesn't report/],
    ["1.2.0", null, /doesn't report/],
    ["garbage", HASH, /older than/],
  ];
  for (const [agent_version, rack_config_hash, why] of cases) {
    const s = rackStanding({ agent_version, rack_config_hash }, e);
    assert.equal(s.standing, "outdated", `${agent_version} ${rack_config_hash}`);
    assert.match(s.reason, why);
  }
  assert.match(OUTDATED_FIX, /\.\/setup\.sh update/);
});

// ---------------------------------------------------------------- API additions

test("heartbeat: an old agent's body (no version fields) is still valid; the new fields are strictly checked", () => {
  assert.equal(heartbeatRequest(HB).ok, true);
  const full = { ...HB, agent_version: "1.0.0", agent_commit: COMMIT, rack_config_hash: HASH };
  assert.equal(heartbeatRequest(full).ok, true);
  assert.equal(heartbeatRequest({ ...full, agent_commit: null }).ok, true);
  for (const bad of [{ agent_version: "1.0" }, { agent_commit: "xyz" }, { rack_config_hash: "A".repeat(64) }, { rack_config_hash: "a".repeat(63) }, { rack: 1 }]) {
    assert.equal(heartbeatRequest({ ...full, ...bad }).ok, false, JSON.stringify(bad));
  }
});

test("outdated: 409, in the error union, and not retryable for the slot (the agent holds instead)", () => {
  assert.equal(ERROR_HTTP_STATUS.outdated, 409);
  assert.equal(isRetryableBrokerError("outdated"), false);
});

test("machine summary carries versions and the rack standing; client-id is a plain public id", () => {
  const m = {
    machine_id: "abcdefgh23", owner: "nico", status: "approved", labels: ["self-hosted"], runtime: "gvisor", last_seen: null,
    enrolled_at: "2026-11-19T12:00:00Z", agent_version: "1.0.0", agent_commit: COMMIT, rack_config_hash: HASH, runner_version: "2.338.2", rack_config: "current",
  };
  assert.equal(machineSummary(m).ok, true);
  assert.equal(machineSummary({ ...m, agent_version: null, agent_commit: null, rack_config_hash: null, runner_version: null, rack_config: "no_rack_config" }).ok, true);
  assert.equal(machineSummary({ ...m, rack_config: "fine" }).ok, false);
  assert.equal(machineSummary({ ...m, rack_config_hash: "zz" }).ok, false);
  assert.equal(clientIdResponse({ github_client_id: "Iv1.abc123" }).ok, true);
  assert.equal(clientIdResponse({ github_client_id: "Iv1 abc" }).ok, false);
});

test("status file: versions are optional, but strict when present", () => {
  const st = {
    schema: 1, updated_at: "2026-11-19T12:00:00Z", machine_id: "abcdefgh23", health: "healthy", isolation: "ok", problems: [], paused: false,
    broker_status: "approved", runtime: "gvisor", flavors: ["base"], slots: [],
  };
  assert.equal(agentStatus(st).ok, true);
  const versions = { agent: "1.0.0", commit: COMMIT, rack_config_version: 3, rack_config_hash: HASH };
  assert.equal(agentStatus({ ...st, versions }).ok, true);
  assert.equal(agentStatus({ ...st, versions: { ...versions, rack_config_version: 0 } }).ok, false);
  assert.equal(agentStatus({ ...st, versions: { ...versions, extra: 1 } }).ok, false);
});

// ---------------------------------------------------------------- IPC

// What root gets for a /jit since #40: the three runner files as blobs (the net side decoded the config).
const JIT = { runner_name: "sdrr-abcdefgh23-0-1", labels: ["self-hosted"], expires_at: "2026-11-19T12:10:00Z", runner_config: { ".runner": "e30=", ".credentials": "e30=", ".credentials_rsaparams": "e30=" } };

test("ipc: every root message kind parses; unknown ops, extra fields and bad values are refused", () => {
  const good = [
    { v: 1, type: "challenge", nonce: "n".repeat(43) },
    { v: 1, type: "request", id: 1, op: "jit", slot: 0 },
    { v: 1, type: "request", id: 2, op: "heartbeat", body: HB },
    { v: 1, type: "request", id: 3, op: "logs", entry: "1763550000000-sdrr-abcdefgh23-0-1.tar.gz" },
  ];
  for (const m of good) assert.equal(parseRootMessage(JSON.stringify(m)).ok, true, JSON.stringify(m));
  const bad: unknown[] = [
    { v: 2, type: "request", id: 1, op: "jit", slot: 0 },             // another protocol version
    { v: 1, type: "request", id: 1, op: "jit", slot: 16 },            // slot out of range
    { v: 1, type: "request", id: 0, op: "jit", slot: 0 },             // id out of range
    { v: 1, type: "request", id: 1, op: "jit", slot: 0, x: 1 },       // unknown field
    { v: 1, type: "request", id: 1, op: "exec", cmd: "sh" },          // unknown op
    { v: 1, type: "request", id: 1, op: "challenge", nonce: "n".repeat(43) },
    { v: 1, type: "request", id: 1, op: "logs", entry: "../../etc/shadow" }, // a path, not a spool entry
    { v: 1, type: "request", id: 1, op: "logs", entry: "/var/lib/sdrr-spool/1763550000000-sdrr-abcdefgh23-0-1.tar.gz" },
    { v: 1, type: "request", id: 1, op: "heartbeat", body: { ...HB, healthy: "yes" } },
    { v: 1, type: "challenge", nonce: "short" },
    { v: 1, type: "hello", machine_id: "abcdefgh23", signature: "s".repeat(86) }, // a net message on the root side
    [], null, 7,
  ];
  for (const m of bad) assert.equal(parseRootMessage(JSON.stringify(m)).ok, false, JSON.stringify(m));
  assert.equal(parseRootMessage("{not json").ok, false);
});

test("ipc: net answers are validated (a JitResponse the contract refuses is refused here too); errors can't carry secrets", () => {
  assert.equal(parseNetMessage(JSON.stringify({ v: 1, type: "response", id: 1, ok: true, op: "jit", jit: JIT })).ok, true);
  assert.equal(parseNetMessage(JSON.stringify({ v: 1, type: "response", id: 1, ok: true, op: "status" })).ok, true);
  assert.equal(parseNetMessage(JSON.stringify({ v: 1, type: "response", id: 1, ok: false, error: { code: "outdated", status: 409, message: "run ./setup.sh update" } })).ok, true);
  assert.equal(parseNetMessage(JSON.stringify({ v: 1, type: "hello", machine_id: "abcdefgh23", signature: "s".repeat(86) })).ok, true);
  const leak = ["ghs", "Leak0000".repeat(4)].join("_");
  const bad: unknown[] = [
    { v: 1, type: "response", id: 1, ok: true, op: "jit", jit: { ...JIT, runner_name: "not-ours" } },
    { v: 1, type: "response", id: 1, ok: true, op: "jit", jit: { ...JIT, extra: 1 } },
    { v: 1, type: "response", id: 1, ok: true, op: "jit", jit: { ...JIT, encoded_jit_config: "ZmFrZS1qaXQ=" } },
    { v: 1, type: "response", id: 1, ok: true, op: "jit", jit: { ...JIT, runner_config: { ...JIT.runner_config, ".env": "e30=" } } },
    { v: 1, type: "response", id: 1, ok: true, op: "jit" },
    { v: 1, type: "response", id: 1, ok: true, op: "heartbeat", heartbeat: { status: "approved" } },
    { v: 1, type: "response", id: 1, ok: false, error: { code: "x", status: 409, message: `token ${leak}` } },
    { v: 1, type: "response", id: 1, ok: false, error: { code: "x", status: 409, message: "two\nlines" } },
    { v: 1, type: "response", id: 1, ok: false, error: { code: "X-Y", status: 409, message: "" } },
    { v: 1, type: "response", id: 1, ok: true, op: "shell" },
    { v: 1, type: "hello", machine_id: "ABC", signature: "s".repeat(86) },
    { v: 1, type: "challenge", nonce: "n".repeat(43) }, // a root message on the net side
  ];
  for (const m of bad) assert.equal(parseNetMessage(JSON.stringify(m)).ok, false, JSON.stringify(m));
});

test("ipc: oversized lines are refused by both the sender and the receiver", () => {
  const huge = JSON.stringify({ v: 1, type: "challenge", nonce: "n".repeat(IPC_MAX_LINE) });
  assert.match((parseRootMessage(huge) as { error: string }).error, /over 65536 bytes/);
  assert.throws(() => ipcLine({ v: 1, type: "response", id: 1, ok: false, error: { code: "x", status: null, message: "m".repeat(IPC_MAX_LINE) } }), /over/);
  assert.match(ipcLine({ v: 1, type: "request", id: 1, op: "jit", slot: 0 }), /\n$/);
});
