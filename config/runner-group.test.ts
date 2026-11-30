/**
 * config/runner-group.json is what the broker watchdog enforces, so CI checks
 * it on every change: valid against the contract, private-only settings, the
 * pilot repo, the recorded group id and its workflow restriction.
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

test("the pilot repo is nf-four only (Nico, 2026-11-30)", () => {
  assert.deepEqual(raw.repositories, ["Saturday-Drive/nf-four"]);
});

test("the live group's id is recorded, so the rack is configured", () => {
  const r = validateRunnerGroupConfig(raw);
  assert.ok(r.ok);
  assert.equal(raw.group_id, 10);
  assert.equal(runnerGroupConfigured(r.value), true);
});

// The watchdog compares selected_workflows exactly, so the file must hold the
// form GitHub stores: <owner>/<repo>/.github/workflows/<file>@refs/heads/<branch>.
// The form typed into the UI first ("…/actions/workflows/…@refs/head/main") was
// refused by GitHub; this catches the same slips in the file.
const STORED_REF = /^Saturday-Drive\/nf-four\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml@refs\/heads\/[A-Za-z0-9._\/-]+$/;

test("the group is restricted to workflows, each written in the form GitHub stores", () => {
  assert.ok(Array.isArray(raw.restricted_workflows), "restricted_workflows must be a list of refs, not false");
  assert.equal(raw.workflow_restriction_risk, undefined);
  assert.deepEqual(raw.restricted_workflows, [
    "Saturday-Drive/nf-four/.github/workflows/build-prerelease.yml@refs/heads/develop",
    "Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/develop",
  ]);
  for (const w of raw.restricted_workflows) assert.match(w, STORED_REF);
});

test("the stored-form check refuses the slips GitHub refused (negative cases)", () => {
  for (const bad of [
    "Saturday-Drive/nf-four/actions/workflows/ci.yml@refs/heads/develop", // not .github/workflows
    "Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/head/develop", // refs/head, no s
    "Saturday-Drive/nf-four/.github/workflows/ci.yml@develop", // short form, not what GitHub stored
    "Saturday-Drive/nf-four/.github/workflows/*.yml@refs/heads/develop", // wildcard
    "Saturday-Drive/ninja-forms/.github/workflows/ci.yml@refs/heads/develop", // another repo
  ]) assert.doesNotMatch(bad, STORED_REF, bad);
});

test("recording group_id also needs the workflow restriction decision (#40 S2): refs, or false with the accepted risk", () => {
  const { restricted_workflows: _rw, ...recorded } = raw;
  const r = validateRunnerGroupConfig(recorded);
  assert.equal(r.ok, false, "group_id alone is refused");
  assert.match(r.ok ? "" : r.error, /restricted_workflows is required once group_id is set/);
  assert.ok(validateRunnerGroupConfig({ ...recorded, restricted_workflows: ["Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main"] }).ok);
  assert.ok(validateRunnerGroupConfig({ ...recorded, restricted_workflows: false,
    workflow_restriction_risk: "Team plan: the group has no Workflow access setting, so any workflow in nf-four can target the rack." }).ok);
  assert.equal(validateRunnerGroupConfig({ ...recorded, restricted_workflows: false }).ok, false, "false without the accepted risk");
  assert.equal(validateRunnerGroupConfig({ ...recorded, restricted_workflows: ["Saturday-Drive/ninja-forms/.github/workflows/ci.yml@refs/heads/main"] }).ok, false,
    "a workflow from a repo outside the group is refused");
});
