/**
 * runner-group.ts: a restricted workflow in another org repo
 * (workflow_repositories, docs/WP-TESTING.md 2.2). The repo that only hosts
 * the reusable workflow is listed on its own, never in `repositories`, and
 * its workflows must be pinned to main or a full commit SHA. The live checks
 * (exists, private, in the org) are the watchdog's: broker/test/workflow-repos.test.ts.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRunnerGroupConfig, workflowRepo } from "../src/index.ts";

const base = {
  name: "sd-runner-rack", group_id: 7, visibility: "selected", allows_public_repositories: false,
  repositories: ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"],
};
const RACK_UNIT = "Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main";
const NF4 = "Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const good = { ...base, restricted_workflows: [RACK_UNIT, NF4], workflow_repositories: ["Saturday-Drive/nf-workflows"] };
/** No workflow restriction, as an explicit decision with its accepted risk (#40 S2). */
const RISK = "The Team plan group offers no workflow access; every workflow in a group repo may target the rack.";
const unrestricted = { ...base, restricted_workflows: false, workflow_restriction_risk: RISK };

const okay = (v: unknown) => validateRunnerGroupConfig(v).ok;
const why = (v: unknown) => { const r = validateRunnerGroupConfig(v); return r.ok ? "" : r.error; };

test("a reusable workflow in a listed workflow repository is accepted, at main or a full SHA", () => {
  assert.ok(okay(good), why(good));
  assert.ok(okay({ ...good, restricted_workflows: [RACK_UNIT.replace("refs/heads/main", SHA), NF4] }));
  assert.ok(okay({ ...good, restricted_workflows: [RACK_UNIT.replace(".yml@", ".yaml@")] }), "only the cross-repo one is fine too");
  // The ref's repo part may differ in case (GitHub names are case-insensitive), like repositories.
  assert.ok(okay({ ...good, restricted_workflows: [RACK_UNIT.replace("nf-workflows", "NF-Workflows")] }));
  // Unchanged: no workflow_repositories, workflows in listed repos only.
  assert.ok(okay({ ...base, restricted_workflows: [NF4] }));
  assert.ok(okay(unrestricted), why(unrestricted));
  assert.equal(workflowRepo(RACK_UNIT), "saturday-drive/nf-workflows");
  // A dot-named org repo (the .github repo) is a valid workflow repository; the broker can look it up.
  assert.ok(okay({ ...good, workflow_repositories: ["Saturday-Drive/.github"], restricted_workflows: ["Saturday-Drive/.github/.github/workflows/rack.yml@refs/heads/main"] }));
});

test("negative: a workflow repo that isn't listed is refused (no implicit cross-repo workflow)", () => {
  const { workflow_repositories: _w, ...noList } = good;
  assert.match(why(noList), /not in a listed repository or workflow repository/);
  assert.match(why({ ...good, workflow_repositories: ["Saturday-Drive/other-workflows"] }), /not in a listed repository/);
});

test("negative: wildcard, branch, tag, short-SHA and odd refs are refused for a workflow repository", () => {
  for (const ref of [
    "*", "refs/heads/*", "refs/heads/main*", "main", "refs/heads/develop", "refs/heads/main/x", "refs/tags/v1", "v1",
    SHA.slice(0, 39), SHA.slice(0, 7), SHA.toUpperCase(), `${SHA}0`, "refs/heads/MAIN", "refs/heads/../main",
  ]) {
    const cfg = { ...good, restricted_workflows: [RACK_UNIT.replace("refs/heads/main", ref)] };
    assert.equal(okay(cfg), false, ref);
  }
  // A wildcard in the repo or file part is refused everywhere (the ref pattern has no `*`).
  for (const w of [
    "Saturday-Drive/*/.github/workflows/rack-unit.yml@refs/heads/main",
    "Saturday-Drive/nf-workflows/.github/workflows/*.yml@refs/heads/main",
    "Saturday-Drive/nf-four/.github/workflows/ci.yml@*",
  ]) assert.equal(okay({ ...good, restricted_workflows: [w, RACK_UNIT] }), false, w);
});

test("negative: case and name tricks", () => {
  // The same repo in both lists, any case: refused (its own jobs would get the group).
  assert.match(why({ ...good, workflow_repositories: ["Saturday-Drive/NF-FOUR"], restricted_workflows: [NF4] }), /also in repositories/);
  assert.match(why({ ...good, repositories: [...base.repositories, "Saturday-Drive/NF-Workflows"] }), /also in repositories/);
  // Case-insensitive duplicates inside the list.
  assert.match(why({ ...good, workflow_repositories: ["Saturday-Drive/nf-workflows", "Saturday-Drive/NF-workflows"] }), /duplicate/);
  // Another org, or the org name in another case, in the list or in the ref.
  for (const r of ["saturday-drive/nf-workflows", "SATURDAY-DRIVE/nf-workflows", "Saturday-Drive-Evil/nf-workflows", "Other/nf-workflows",
    "Saturday-Drive/nf-workflows/extra", "Saturday-Drive/", "Saturday-Drive/nf workflows", "Saturday-Drive/..", "Saturday-Drive/."]) {
    assert.equal(okay({ ...good, workflow_repositories: [r] }), false, r);
  }
  assert.equal(okay({ ...good, restricted_workflows: [RACK_UNIT.replace("Saturday-Drive", "saturday-drive")] }), false);
  assert.equal(okay({ ...good, restricted_workflows: [RACK_UNIT.replace("Saturday-Drive", "Saturday-Drive-Evil")] }), false);
});

test("negative: '.' and '..' are never repo names (anywhere); '.github' is", () => {
  for (const r of ["Saturday-Drive/..", "Saturday-Drive/."]) {
    assert.equal(okay({ ...unrestricted, repositories: [...base.repositories, r] }), false, r);
  }
  assert.ok(okay({ ...unrestricted, repositories: [...base.repositories, "Saturday-Drive/.github"] }));
});

test("negative: a listed workflow repo must be used, needs restricted_workflows, and the list can't be empty", () => {
  assert.match(why({ ...good, workflow_repositories: ["Saturday-Drive/nf-workflows", "Saturday-Drive/spare"] }), /hosts none/);
  assert.match(why({ ...unrestricted, workflow_repositories: ["Saturday-Drive/nf-workflows"] }), /workflow_repositories needs restricted_workflows/);
  assert.equal(okay({ ...good, workflow_repositories: [] }), false);
  assert.equal(okay({ ...good, workflow_repositories: "Saturday-Drive/nf-workflows" }), false);
});

// ---- #40 S2: the workflow restriction is an explicit decision once group_id is set

test("S2: with a group_id, restricted_workflows is required; absent is allowed only while group_id is null", () => {
  assert.match(why(base), /restricted_workflows is required once group_id is set/);
  assert.ok(okay({ ...base, group_id: null }), "not configured yet: the rack is paused anyway");
  assert.ok(okay({ ...base, restricted_workflows: [NF4] }), "exact refs");
  assert.ok(okay(unrestricted), why(unrestricted));
});

test("S2 negative: false needs a real accepted-risk note; the note only goes with false; no other values", () => {
  assert.match(why({ ...base, restricted_workflows: false }), /needs workflow_restriction_risk/);
  assert.equal(okay({ ...base, restricted_workflows: false, workflow_restriction_risk: "n/a" }), false, "a placeholder note");
  assert.equal(okay({ ...base, restricted_workflows: false, workflow_restriction_risk: "" }), false);
  assert.match(why({ ...base, restricted_workflows: [NF4], workflow_restriction_risk: RISK }), /only for restricted_workflows: false/);
  assert.match(why({ ...base, group_id: null, workflow_restriction_risk: RISK }), /only for restricted_workflows: false/);
  for (const v of [true, null, [], "false", 0, [""]]) assert.equal(okay({ ...base, restricted_workflows: v }), false, JSON.stringify(v));
  // false can't go with a workflow-only repository (that repo exists only to host a restricted workflow).
  assert.match(why({ ...unrestricted, workflow_repositories: ["Saturday-Drive/nf-workflows"] }), /workflow_repositories needs restricted_workflows/);
});
