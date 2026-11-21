/**
 * github.ts: the allowlist is the broker-hardening rule in code. Every
 * refusal here happens BEFORE any network call.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { GitHubClient, GitHubRefused } from "../src/github.ts";
import { FakeGitHub, INSTALLATION_TOKEN } from "./helpers/fake-github.ts";
import { APP_ID, pkcs8Pem, rsaKeyPair } from "./helpers/world.ts";

async function setup() {
  const kp = await rsaKeyPair();
  const gh = new FakeGitHub(kp.publicKey, APP_ID);
  let netCalls = 0;
  const fetchCounted = async (i: string, init?: RequestInit) => { netCalls++; return await gh.fetch(i, init); };
  const client = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey), fetch: fetchCounted });
  return { gh, client, net: () => netCalls };
}

test("allowlist: every runner-group write is refused before any network I/O", async () => {
  const { client, net } = await setup();
  for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
    for (const path of [
      "/orgs/Saturday-Drive/actions/runner-groups/7",
      "/orgs/Saturday-Drive/actions/runner-groups",
      "/orgs/Saturday-Drive/actions/runner-groups/7/repositories/123",
      "/orgs/Saturday-Drive/actions/runner-groups/7/repositories",
      "/orgs/Saturday-Drive/actions/runner-groups/7/runners/5",
    ]) {
      await assert.rejects(client.call(method, path, "installation", {}), GitHubRefused, `${method} ${path}`);
    }
  }
  assert.equal(net(), 0);
});

test("allowlist: other orgs, other endpoints, registration tokens and wrong credentials are refused", async () => {
  const { client, net } = await setup();
  const refused: Array<[string, string, "installation" | "user" | "app-jwt"]> = [
    ["POST", "/orgs/Saturday-Drive/actions/runners/registration-token", "installation"],
    ["POST", "/orgs/Saturday-Drive/actions/runners/remove-token", "installation"],
    ["POST", "/orgs/Other-Org/actions/runners/generate-jitconfig", "installation"],
    ["DELETE", "/orgs/Other-Org/actions/runners/5", "installation"],
    ["GET", "/orgs/Saturday-Drive/actions/runners/5/labels", "installation"],
    ["PUT", "/orgs/Saturday-Drive/actions/permissions", "installation"],
    ["GET", "/repos/Saturday-Drive/nf-four/contents/x", "installation"],
    ["GET", "/user", "installation"], // right path, wrong credential
    ["GET", "/orgs/Saturday-Drive/actions/runners/5", "user"],
    ["POST", "/app/installations/99/access_tokens", "installation"],
    ["GET", "/orgs/Saturday-Drive/actions/runners/5?x=1", "installation"],
  ];
  for (const [m, p, c] of refused) await assert.rejects(client.call(m, p, c), GitHubRefused, `${m} ${p} as ${c}`);
  assert.equal(net(), 0);
});

test("deleteRackRunner: GitHub must confirm the id has a rack name; a foreign runner is never deleted", async () => {
  const { gh, client } = await setup();
  const foreign = gh.addRunner({ name: "office-mac-mini", status: "offline", busy: false, labels: [] });
  const fakeRack = gh.addRunner({ name: "sdrr-not-a-real-name", status: "offline", busy: false, labels: [] });
  const ours = gh.addRunner({ name: "sdrr-abcdefgh23-0-1", status: "offline", busy: false, labels: [] });
  await assert.rejects(client.deleteRackRunner(foreign.id), GitHubRefused);
  await assert.rejects(client.deleteRackRunner(fakeRack.id), GitHubRefused);
  assert.equal(await client.deleteRackRunner(ours.id), "deleted");
  assert.equal(await client.deleteRackRunner(ours.id), "gone");
  assert.ok(gh.runners.has(foreign.id) && gh.runners.has(fakeRack.id));
  assert.equal(gh.calls.filter((c) => c.startsWith("DELETE")).length, 1, "only one DELETE was ever sent");
  assert.deepEqual(gh.violations, []);
});

test("generateJitConfig refuses a non-rack name without calling GitHub", async () => {
  const { client, net } = await setup();
  await assert.rejects(client.generateJitConfig("my-laptop", 7, ["x"]), GitHubRefused);
  await assert.rejects(client.generateJitConfig("sdrr-abcdefgh23-16-1", 7, ["x"]), GitHubRefused);
  assert.equal(net(), 0);
});

test("installation token: requested with a valid App JWT, scoped to self-hosted runners, metadata and members, cached", async () => {
  const { gh, client } = await setup();
  await client.listRunners();
  await client.listRunners();
  assert.equal(gh.calls.filter((c) => c.includes("access_tokens")).length, 1);
  assert.deepEqual(gh.lastTokenPermissions, { organization_self_hosted_runners: "write", metadata: "read", members: "read" });
  assert.deepEqual(gh.violations, []);
});

test("errors never carry GitHub's response text or a token", async () => {
  const kp = await rsaKeyPair();
  const leaky = async () => new Response(`internal: ${INSTALLATION_TOKEN} secret stuff`, { status: 500 });
  const client = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(kp.privateKey), fetch: leaky });
  await assert.rejects(client.listRunners(), (e: Error) => !e.message.includes("secret") && !e.message.includes(INSTALLATION_TOKEN));
});

test("user checks: the user token only proves identity; membership and admin team use the installation token", async () => {
  const { gh, client } = await setup();
  gh.users.set("t1", { login: "alice", member: true, admin: false });
  gh.users.set("t2", { login: "nico", member: true, admin: true });
  gh.users.set("t3", { login: "mallory", member: false, admin: false });
  gh.users.set("t4", { login: "invitee", member: false, admin: false, invited: true });
  assert.equal(await client.login("t1"), "alice");
  assert.equal(await client.login("nope"), null);
  assert.equal(await client.isOrgMember("alice"), true);
  assert.equal(await client.isOrgMember("mallory"), false);
  assert.equal(await client.isOrgMember("invitee"), false, "a pending invitation is not membership");
  assert.equal(await client.isOrgMember("nobody-here"), false);
  assert.equal(await client.isAdmin("nico"), true);
  assert.equal(await client.isAdmin("alice"), false);
  await assert.rejects(client.isAdmin("../../x"), GitHubRefused);
  await assert.rejects(client.isOrgMember("a/b"), GitHubRefused);
  // The fake fails the test on any installation route called without the
  // installation token, so reaching here proves which token was used.
  assert.deepEqual(gh.violations, []);
});

test("user checks: GitHub errors on membership lookups throw (no silent allow, no silent deny)", async () => {
  const { gh, client } = await setup();
  gh.users.set("t1", { login: "alice", member: true, admin: true });
  gh.down = true;
  // Installation token minting fails while GitHub is down: the lookup throws.
  await assert.rejects(client.isOrgMember("alice"));
  await assert.rejects(client.isAdmin("alice"));
});

test("constructor refuses non-numeric App and installation ids", async () => {
  const pem = await pkcs8Pem((await rsaKeyPair()).privateKey);
  assert.throws(() => new GitHubClient({ appId: "abc", installationId: "1", privateKeyPem: pem }));
  assert.throws(() => new GitHubClient({ appId: "1", installationId: "1/../2", privateKeyPem: pem }));
});
