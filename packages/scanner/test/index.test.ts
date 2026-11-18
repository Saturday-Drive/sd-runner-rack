import { test } from "node:test";
import assert from "node:assert/strict";
import { RUNNER_GROUP, WORKSPACE } from "../src/index.ts";

test("@sdrr/scanner is wired to the shared contract", () => {
  assert.equal(WORKSPACE, "@sdrr/scanner");
  assert.equal(RUNNER_GROUP, "sd-runner-rack");
});
