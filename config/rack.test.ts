/**
 * config/rack.json is the one rack configuration every runner enforces and
 * the broker compares machines with (@sdrr/shared rack-config.ts), so CI
 * checks it on every change:
 *   - the broker can read it (rackExpectation): a broken file would make
 *     the Worker mint nothing;
 *   - while unpublished (rack_config_version 0) it holds nothing else;
 *   - once published, the agent accepts it as a whole (the same strict
 *     validator the agent and enroll run) and its min_agent_version isn't
 *     newer than the agent in this commit (or no machine could ever be
 *     current).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, rackExpectation } from "@sdrr/shared";
import { buildAgentConfig } from "@sdrr/agent";

const here = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(join(here, "rack.json"), "utf8");
const raw = JSON.parse(text) as Record<string, unknown>;
const agentVersion = (JSON.parse(readFileSync(join(here, "..", "packages", "agent", "package.json"), "utf8")) as { version: string }).version;

test("config/rack.json: the broker can read it (published or explicitly not yet)", async () => {
  const r = await rackExpectation(raw);
  assert.ok(r.ok, r.ok ? "" : r.error);
});

test("config/rack.json: unpublished holds nothing else; published passes the agent's validator and asks for an agent this commit has", async () => {
  if (raw.rack_config_version === 0) {
    assert.deepEqual(Object.keys(raw).filter((k) => k !== "$comment"), ["rack_config_version"]);
    const r = await buildAgentConfig(text, { slots: 1, lan: { hosts: [], names: [] } });
    assert.ok(!r.ok && /isn't published yet/.test(r.error), "enroll stops on it");
    return;
  }
  const r = await buildAgentConfig(text, { slots: 1, lan: { hosts: [], names: [] } });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.ok(compareVersions(String(raw.min_agent_version), agentVersion) <= 0, `min_agent_version ${String(raw.min_agent_version)} is newer than this commit's agent ${agentVersion}`);
});
