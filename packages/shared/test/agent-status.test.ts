/** The agent status file contract (agent-status.ts): good shape, strictness, and no token can pass. */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_STATUS_DIR, AGENT_STATUS_FILE, JIT_CONFIG_ENV, MAX_PROBLEMS, SLOT_STATES, agentStatus, looksLikeSecret, parseAgentStatus,
  type AgentStatus,
} from "../src/index.ts";

const GOOD: AgentStatus = {
  schema: 1, updated_at: "2026-11-19T12:00:00.000Z", machine_id: "abcdefgh23", health: "healthy", isolation: "ok",
  problems: ["self-test: check arp_table failed", "broker said: Bearer [REDACTED:auth]", `${JIT_CONFIG_ENV}=[REDACTED:env]`],
  paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base", "node"],
  slots: [
    { slot: 0, state: "running", runner_name: "sdrr-abcdefgh23-0-17", since: "2026-11-19T11:59:00Z" },
    { slot: 1, state: "warm", runner_name: null, since: "2026-11-19T11:58:00Z" },
  ],
};

// Token-shaped strings, built at runtime (never a literal credential in the repo).
const FAKE_GH = ["ghs", "Z9y8X7w6".repeat(5)].join("_");
const FAKE_PAT = ["github", "pat", "A1b2C3d4".repeat(4)].join("_");
const FAKE_JWT = ["eyJ" + "hbGciOiJSUzI1NiJ9", "eyJ" + "zdWIiOiJyZXBvOngifQ", "abcdefghijklmnop"].join(".");
const FAKE_JIT = "eyJ".padEnd(400, "QUJD");
const FAKE_PEM = ["-----BEGIN", "PRIVATE KEY-----\nMIIE\n-----END", "PRIVATE KEY-----"].join(" ");

test("the path is the documented one, in its own world-readable dir (not the root-only /run/sdrr)", () => {
  assert.equal(AGENT_STATUS_FILE, "/run/sdrr-status/status.json");
  assert.equal(AGENT_STATUS_DIR, "/run/sdrr-status");
  assert.ok(!AGENT_STATUS_FILE.startsWith("/run/sdrr/"));
  assert.equal(JIT_CONFIG_ENV, "SDRR_JIT_CONFIG");
});

test("a good status validates, including every slot state and an un-enrolled broker status", () => {
  const r = agentStatus(GOOD);
  assert.ok(r.ok, r.ok ? "" : r.error);
  for (const state of SLOT_STATES) assert.ok(agentStatus({ ...GOOD, slots: [{ ...GOOD.slots[0]!, state }] }).ok, state);
  assert.ok(agentStatus({ ...GOOD, broker_status: null, health: "starting", isolation: "unknown", problems: [], slots: [] }).ok);
  assert.ok(parseAgentStatus(JSON.stringify(GOOD)).ok);
});

test("strict: extra fields, missing fields and wrong types are refused (negative cases)", () => {
  const bad: Array<[string, unknown]> = [
    ["extra top-level field", { ...GOOD, token: "x" }],
    ["extra slot field", { ...GOOD, slots: [{ ...GOOD.slots[0]!, jit: "x" }] }],
    ["missing field", (() => { const { paused: _, ...rest } = GOOD; return rest; })()],
    ["schema 2", { ...GOOD, schema: 2 }],
    ["health typo", { ...GOOD, health: "ok" }],
    ["isolation typo", { ...GOOD, isolation: "passed" }],
    ["unknown broker status", { ...GOOD, broker_status: "admin" }],
    ["unknown slot state", { ...GOOD, slots: [{ ...GOOD.slots[0]!, state: "hacked" }] }],
    ["slots out of order", { ...GOOD, slots: [GOOD.slots[1]!, GOOD.slots[0]!] }],
    ["slot 16", { ...GOOD, slots: [{ ...GOOD.slots[0]!, slot: 16 }] }],
    ["bad time", { ...GOOD, updated_at: "yesterday" }],
    ["bad machine id", { ...GOOD, machine_id: "ABCDEFGHIJ" }],
    ["not a v1 flavor", { ...GOOD, flavors: ["android"] }],
    ["duplicate flavor", { ...GOOD, flavors: ["base", "base"] }],
    ["too many problems", { ...GOOD, problems: Array.from({ length: MAX_PROBLEMS + 1 }, () => "x") }],
    ["problem too long", { ...GOOD, problems: ["x".repeat(1001)] }],
    ["escape sequence in a problem", { ...GOOD, problems: ["\x1b]52;c;ZXZpbA==\x07"] }],
    ["newline in a problem", { ...GOOD, problems: ["line one\nline two"] }],
    ["not an object", [GOOD]],
    ["null", null],
  ];
  for (const [why, v] of bad) assert.equal(agentStatus(v).ok, false, why);
  assert.equal(parseAgentStatus("{not json").ok, false);
});

test("no token-like string can pass, in any field (negative cases)", () => {
  const tokens = [FAKE_GH, FAKE_PAT, FAKE_JWT, FAKE_JIT, FAKE_PEM, `Bearer ${"a".repeat(40)}`, `token ${"b".repeat(20)}`,
    `${JIT_CONFIG_ENV}=ZmFrZS1qaXQtY29uZmln`, `GITHUB_TOKEN: ${"c".repeat(10)}`, '{"encoded_jit_config":"ZmFrZQ"}'];
  for (const t of tokens) {
    assert.ok(looksLikeSecret(t), `detector misses ${t.slice(0, 20)}`);
    assert.equal(agentStatus({ ...GOOD, problems: [`broker said: ${t}`] }).ok, false, `problem with ${t.slice(0, 20)}`);
    // The pattern-bound fields can't hold one either.
    assert.equal(agentStatus({ ...GOOD, machine_id: t }).ok, false);
    assert.equal(agentStatus({ ...GOOD, runtime: t }).ok, false);
    assert.equal(agentStatus({ ...GOOD, updated_at: t }).ok, false);
    assert.equal(agentStatus({ ...GOOD, slots: [{ ...GOOD.slots[0]!, runner_name: t }] }).ok, false);
  }
  assert.equal(agentStatus({ ...GOOD, slots: [{ ...GOOD.slots[0]!, runner_name: "sdrr-notamachin-0-1x" }] }).ok, false);
  // The redaction markers the agent writes are fine; ordinary problem text isn't flagged.
  for (const fine of ["Bearer [REDACTED:auth]", `${JIT_CONFIG_ENV}=[REDACTED:env]`, '"token":"[REDACTED:field]"', "[REDACTED:github-token]",
    "rules: set wan4 differs", "free disk 9 GiB is below twice the 10 GiB floor", "container sdrr-job-0-ab12x couldn't be removed"]) {
    assert.equal(looksLikeSecret(fine), false, fine);
  }
});
