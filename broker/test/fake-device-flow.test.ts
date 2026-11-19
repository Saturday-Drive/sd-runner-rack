/** FakeGitHub's device-flow endpoints (used by the e2e test's `sdrr enroll`). */

import { test } from "node:test";
import assert from "node:assert/strict";
import { World } from "./helpers/world.ts";

const post = async (w: World, path: string, body: unknown) =>
  (await (await w.gh.fetch(`https://github.com${path}`, { method: "POST", body: JSON.stringify(body) })).json()) as Record<string, unknown>;

test("device flow: code, authorization_pending, then the configured user token; nothing counts as a violation", async () => {
  const w = await World.create();
  const code = await post(w, "/login/device/code", { client_id: "Iv1.testclient" });
  assert.equal(code.user_code, "WDJB-MJHT");
  assert.equal(code.verification_uri, "https://github.com/login/device");
  const poll = { client_id: "Iv1.testclient", device_code: code.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" };
  assert.deepEqual(await post(w, "/login/oauth/access_token", poll), { error: "authorization_pending" });
  assert.equal((await post(w, "/login/oauth/access_token", poll)).access_token, "tok-member");
  assert.deepEqual(w.gh.violations, []);
});

test("device flow refuses a wrong client id, device code or grant type (negative cases)", async () => {
  const w = await World.create();
  assert.deepEqual(await post(w, "/login/device/code", { client_id: "Iv1.other" }), { error: "incorrect_client_credentials" });
  const ok = { client_id: "Iv1.testclient", device_code: "fake-device-code-1", grant_type: "urn:ietf:params:oauth:grant-type:device_code" };
  assert.deepEqual(await post(w, "/login/oauth/access_token", { ...ok, device_code: "guess" }), { error: "incorrect_device_code" });
  assert.deepEqual(await post(w, "/login/oauth/access_token", { ...ok, grant_type: "password" }), { error: "unsupported_grant_type" });
  assert.equal(w.gh.devicePolls, 0, "refused polls never advance the flow");
  // Other github.com paths are still violations.
  await w.gh.fetch("https://github.com/login/oauth/authorize", { method: "POST" });
  assert.equal(w.gh.violations.length, 1);
});
