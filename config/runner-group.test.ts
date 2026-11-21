/**
 * config/runner-group.json is what the broker watchdog enforces, so CI checks
 * it on every change: valid against the contract, private-only settings, the
 * v1 pilot repos, and "not configured" (paused) until an admin records the id.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerGroupConfigured, validateRunnerGroupConfig } from "@sdrr/shared";

const file = join(dirname(fileURLToPath(import.meta.url)), "runner-group.json");
const raw = JSON.parse(readFileSync(file, "utf8"));

test("config/runner-group.json validates against the contract", () => {
  const r = validateRunnerGroupConfig(raw);
  assert.ok(r.ok, r.ok ? "" : r.error);
});

test("it keeps the group closed to public repos and selected-only", () => {
  assert.equal(raw.visibility, "selected");
  assert.equal(raw.allows_public_repositories, false);
});

test("the v1 pilot repos are listed", () => {
  assert.deepEqual(raw.repositories, ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"]);
});

test("group_id is null until admin setup, which keeps the rack paused", () => {
  const r = validateRunnerGroupConfig(raw);
  assert.ok(r.ok);
  assert.equal(raw.group_id, null);
  assert.equal(runnerGroupConfigured(r.value), false);
});

test("recording group_id also needs the workflow restriction decision (#40 S2): refs, or false with the accepted risk", () => {
  const recorded = { ...raw, group_id: 123456 };
  const r = validateRunnerGroupConfig(recorded);
  assert.equal(r.ok, false, "group_id alone is refused");
  assert.match(r.ok ? "" : r.error, /restricted_workflows is required once group_id is set/);
  assert.ok(validateRunnerGroupConfig({ ...recorded, restricted_workflows: ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"] }).ok);
  assert.ok(validateRunnerGroupConfig({ ...recorded, restricted_workflows: false,
    workflow_restriction_risk: "Team plan: the group has no Workflow access setting, so any workflow in nf-four or ninja-forms can target the rack." }).ok);
  assert.equal(validateRunnerGroupConfig({ ...recorded, restricted_workflows: false }).ok, false, "false without the accepted risk");
});
