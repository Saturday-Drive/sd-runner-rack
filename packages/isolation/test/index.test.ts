import { test } from "node:test";
import assert from "node:assert/strict";
import { RUNNER_GROUP, WORKSPACE } from "../src/index.ts";

test("@sdrr/isolation is wired to the shared contract", () => {
  assert.equal(WORKSPACE, "@sdrr/isolation");
  assert.equal(RUNNER_GROUP, "sd-runner-rack");
});
