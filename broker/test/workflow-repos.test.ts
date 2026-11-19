/**
 * The watchdog's live check of workflow-only repositories
 * (config/runner-group.json workflow_repositories, docs/WP-TESTING.md 2.2):
 * each run, every listed repo must still exist, be visible to the App, belong
 * to Saturday-Drive and be private. Anything else stops minting. The repo is
 * never in the group's `repositories`, and the broker only ever READS it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRunnerGroupConfig, type RunnerGroupConfig } from "@sdrr/shared";
import { checkGroup, compareWorkflowRepo } from "../src/watchdog.ts";
import { GitHubClient, GitHubRefused, type OrgRepo } from "../src/github.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { APP_ID, pkcs8Pem, rsaKeyPair, World } from "./helpers/world.ts";

const RACK_UNIT = "Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main";
const WF_CONFIG: RunnerGroupConfig = (() => {
  const v = validateRunnerGroupConfig({
    name: "sd-runner-rack", group_id: 7, visibility: "selected", allows_public_repositories: false,
    repositories: ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"],
    restricted_workflows: [RACK_UNIT], workflow_repositories: ["Saturday-Drive/nf-workflows"],
  });
  if (!v.ok) throw new Error(v.error);
  return v.value;
})();
const GROUP = { id: 7, name: "sd-runner-rack", visibility: "selected", allows_public_repositories: false, restricted_to_workflows: true, selected_workflows: [RACK_UNIT] };
const REPOS = [{ full_name: "Saturday-Drive/nf-four", private: true }, { full_name: "Saturday-Drive/ninja-forms", private: true }];
const LIVE: OrgRepo = { full_name: "Saturday-Drive/nf-workflows", private: true, visibility: "private", owner_login: "Saturday-Drive" };

test("compareWorkflowRepo: a private org repo passes; gone, public, internal, other owner or another name fail", () => {
  assert.deepEqual(compareWorkflowRepo("Saturday-Drive/nf-workflows", LIVE), []);
  assert.deepEqual(compareWorkflowRepo("Saturday-Drive/nf-workflows", { ...LIVE, full_name: "Saturday-Drive/NF-Workflows" }), [], "case-insensitive");
  assert.deepEqual(compareWorkflowRepo("Saturday-Drive/nf-workflows", { ...LIVE, visibility: "" }), [], "visibility not reported: private decides");
  const cases: Array<[OrgRepo | null, RegExp]> = [
    [null, /missing or not visible/],
    [{ ...LIVE, private: false, visibility: "public" }, /not private/],
    [{ ...LIVE, private: false }, /not private/],
    [{ ...LIVE, visibility: "public" }, /not private/],
    [{ ...LIVE, visibility: "internal" }, /not private/],
    [{ ...LIVE, owner_login: "Someone-Else" }, /not owned by Saturday-Drive/],
    [{ ...LIVE, owner_login: "saturday-drive" }, /not owned by Saturday-Drive/],
    [{ ...LIVE, full_name: "Saturday-Drive/nf-workflows-old" }, /another repo/],
    [{ ...LIVE, full_name: "Someone-Else/nf-workflows" }, /another repo/],
  ];
  for (const [live, re] of cases) {
    const p = compareWorkflowRepo("Saturday-Drive/nf-workflows", live);
    assert.ok(p.some((x) => re.test(x)), `${re} in ${JSON.stringify(p)}`);
  }
});

test("checkGroup: every workflow repository is looked up live; any failure pauses minting", async () => {
  const asked: string[] = [];
  const gh = {
    getRunnerGroup: async () => GROUP, listRunnerGroupRepos: async () => REPOS,
    getOrgRepo: async (n: string) => { asked.push(n); return LIVE; },
  };
  const ok = await checkGroup(WF_CONFIG, gh, "t", WF_CONFIG.restricted_workflows!);
  assert.equal(ok.ok, true, JSON.stringify(ok.problems));
  assert.deepEqual(asked, ["nf-workflows"]);
  for (const [why, live] of [["gone", null], ["public", { ...LIVE, private: false, visibility: "public" }], ["other org", { ...LIVE, owner_login: "Other" }]] as const) {
    const v = await checkGroup(WF_CONFIG, { ...gh, getOrgRepo: async () => live }, "t", WF_CONFIG.restricted_workflows!);
    assert.equal(v.ok, false, why);
  }
  // GitHub fails on the lookup: failed verdict, never a pass.
  const down = await checkGroup(WF_CONFIG, { ...gh, getOrgRepo: async () => { throw new Error("HTTP 502"); } }, "t", WF_CONFIG.restricted_workflows!);
  assert.equal(down.ok, false);
  // No lookup available at all: failed verdict.
  const { getOrgRepo: _g, ...noLookup } = gh;
  assert.equal((await checkGroup(WF_CONFIG, noLookup, "t", WF_CONFIG.restricted_workflows!)).ok, false);
  // The workflow repo added to the GROUP's repositories is drift too (it isn't in `repositories`).
  const added = await checkGroup(WF_CONFIG, { ...gh, listRunnerGroupRepos: async () => [...REPOS, { full_name: "Saturday-Drive/nf-workflows", private: true }] }, "t", WF_CONFIG.restricted_workflows!);
  assert.ok(added.problems.some((p) => /unexpected repository in group: saturday-drive\/nf-workflows/.test(p)), JSON.stringify(added.problems));
  // A config without workflow_repositories never looks anything up.
  asked.length = 0;
  const { workflow_repositories: _w, restricted_workflows: _r, ...plain } = WF_CONFIG;
  await checkGroup(plain, gh, "t");
  assert.deepEqual(asked, []);
});

test("GitHubClient.getOrgRepo: one allowlisted GET, 404 is null, bad names refused before any network I/O", async () => {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  let net = 0;
  const client = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey), fetch: async (i, init) => { net++; return await gh.fetch(i, init); } });
  assert.deepEqual(await client.getOrgRepo("nf-workflows"), LIVE);
  assert.ok(gh.calls.includes("GET /repos/Saturday-Drive/nf-workflows"));
  assert.equal(await client.getOrgRepo("does-not-exist"), null);
  // A leading dot is a valid name (Saturday-Drive/.github), same rule as the config.
  assert.equal(await client.getOrgRepo(".github"), null);
  assert.ok(gh.calls.includes("GET /repos/Saturday-Drive/.github"));
  const before = net;
  for (const bad of ["..", ".", "a/b", "nf-workflows/../x", "", "x".repeat(101), "a b", "a?x=1", "%2e%2e"]) {
    await assert.rejects(client.getOrgRepo(bad), GitHubRefused, bad);
  }
  // The allowlist refuses other owners and nested paths even through call().
  for (const path of ["/repos/Other/nf-workflows", "/repos/Saturday-Drive/nf-workflows/contents/x", "/repos/Saturday-Drive/..", "/repos/Saturday-Drive/x?y=1"]) {
    await assert.rejects(client.call("GET", path, "installation"), GitHubRefused, path);
  }
  // Read-only: no write to a repo is allowed.
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    await assert.rejects(client.call(method, "/repos/Saturday-Drive/nf-workflows", "installation", {}), GitHubRefused, method);
  }
  assert.equal(net, before, "refusals happen before any network call");
  assert.deepEqual(gh.violations, []);
});

test("end to end: the cron pauses minting when the workflow repo turns public or disappears, resumes when fixed", async () => {
  const w = await World.create({ config: WF_CONFIG });
  w.gh.group.restricted_to_workflows = true;
  w.gh.group.selected_workflows = [RACK_UNIT];
  const m = await w.approved();
  assert.equal((await w.tick()).watchdog.ok, true);
  assert.ok(w.gh.calls.includes("GET /repos/Saturday-Drive/nf-workflows"));

  w.gh.orgRepos.set("nf-workflows", { ...w.gh.orgRepos.get("nf-workflows")!, private: false, visibility: "public" });
  const pub = await w.tick();
  assert.equal(pub.watchdog.ok, false);
  assert.ok(pub.watchdog.problems.some((p) => /not private: saturday-drive\/nf-workflows/.test(p)), JSON.stringify(pub.watchdog.problems));
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 503);
  assert.ok(w.alerts.sent.some((s) => /STOPPED.*not private/.test(s)));

  w.gh.orgRepos.delete("nf-workflows");
  const gone = await w.tick();
  assert.ok(gone.watchdog.problems.some((p) => /missing or not visible/.test(p)), JSON.stringify(gone.watchdog.problems));

  w.gh.orgRepos.set("nf-workflows", { full_name: "Saturday-Drive/nf-workflows", private: true, visibility: "private", owner: "Saturday-Drive" });
  assert.equal((await w.tick()).watchdog.ok, true);
  assert.equal((await w.signed(m, "POST", "/jit", { slot: 0 })).status, 201, "minting resumes");
  assert.deepEqual(w.gh.violations, [], "the broker only reads; never touches the group or the repo");
});
