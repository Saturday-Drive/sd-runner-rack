/**
 * The agent writes and reads the status file through the shared contract
 * (@sdrr/shared agent-status.ts), and passes the JIT config under the shared
 * env var name.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { AGENT_STATUS_FILE, JIT_CONFIG_ENV, parseAgentStatus } from "@sdrr/shared";
import { PASS_ENV_ALLOWED } from "@sdrr/isolation";
import { RUNNER_CMD } from "../src/job.ts";
import { redact } from "../src/redact.ts";
import { defaultPaths, pathsUnder, readStatus, writeStatus, type Status } from "../src/state.ts";
import { withTmp } from "./helpers.ts";

const BASE: Status = {
  schema: 1, updated_at: "2026-11-19T10:00:00.000Z", machine_id: "abcdefghij", health: "unhealthy", isolation: "failed",
  problems: [], paused: false, broker_status: "approved", runtime: "gvisor", flavors: ["base"],
  slots: [{ slot: 0, state: "unhealthy", runner_name: null, since: "2026-11-19T10:00:00.000Z" }],
};

// Token-shaped strings, built at runtime (never a literal credential in the repo).
const TOKENS = [
  ["ghs", "x".repeat(36)].join("_"),
  ["github", "pat", "A1b2C3d4".repeat(4)].join("_"),
  ["eyJ" + "hbGciOiJSUzI1NiJ9", "eyJ" + "zdWIiOiJyZXBvOngifQ", "abcdefghijklmnop"].join("."),
  `${JIT_CONFIG_ENV}=${"eyJ".padEnd(300, "A")}`,
  `Bearer ${"t".repeat(30)}`,
  '{"encoded_jit_config":"ZmFrZS1qaXQ"}',
];

test("the agent's paths and env name come from the shared contract", () => {
  assert.equal(defaultPaths().statusFile, AGENT_STATUS_FILE);
  assert.deepEqual([...PASS_ENV_ALLOWED], [JIT_CONFIG_ENV]);
  assert.match(RUNNER_CMD[2]!, new RegExp(`^jit="\\$${JIT_CONFIG_ENV}"; unset ${JIT_CONFIG_ENV}; `));
});

test("whatever token a problem carries, the written file passes the shared validator and holds no token", () => withTmp((dir) => {
  const p = pathsUnder(dir);
  for (const t of TOKENS) {
    writeStatus(p.statusFile, { ...BASE, problems: [`broker said: ${t}`, "multi\nline\tproblem"] });
    const text = readFileSync(p.statusFile, "utf8");
    const v = parseAgentStatus(text);
    assert.ok(v.ok, v.ok ? "" : v.error);
    assert.ok(!text.includes(t.slice(-20)), `token tail leaked: ${text}`);
    assert.match(text, /REDACTED/);
    assert.equal(redact(v.ok ? v.value.problems[0]! : ""), v.ok ? v.value.problems[0] : "x", "nothing left to redact in the line");
    assert.deepEqual(readStatus(p.statusFile)?.problems.at(-1), "multi line problem", "one line per problem");
  }
}));

test("a status the contract refuses is never written (fail closed; negative cases)", () => withTmp((dir) => {
  const p = pathsUnder(dir);
  const bad: Array<[string, Status]> = [
    ["token as machine id", { ...BASE, machine_id: TOKENS[0]! }],
    ["token as runner name", { ...BASE, slots: [{ ...BASE.slots[0]!, runner_name: TOKENS[0]! }] }],
    ["token as runtime", { ...BASE, runtime: TOKENS[0]! }],
    ["extra field", { ...BASE, jit: "x" } as unknown as Status],
    ["bad time", { ...BASE, updated_at: "x" }],
  ];
  for (const [why, s] of bad) {
    assert.throws(() => writeStatus(p.statusFile, s), /refusing to write the status file/, why);
    assert.ok(!existsSync(p.statusFile), `${why}: nothing written`);
  }
}));

test("readStatus validates: a tampered or foreign file reads as no status (negative cases)", () => withTmp((dir) => {
  const p = pathsUnder(dir);
  writeStatus(p.statusFile, BASE);
  assert.equal(readStatus(p.statusFile)?.machine_id, "abcdefghij");
  for (const text of [JSON.stringify({ ...BASE, extra: 1 }), JSON.stringify({ ...BASE, problems: [`leak ${TOKENS[0]}`] }), "{", "[]"]) {
    writeFileSync(p.statusFile, text);
    assert.equal(readStatus(p.statusFile), null, text.slice(0, 40));
  }
}));
