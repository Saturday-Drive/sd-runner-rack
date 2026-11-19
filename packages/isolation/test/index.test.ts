import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import * as iso from "../src/index.ts";

test("@sdrr/isolation exports its modules and finds its probe", () => {
  for (const name of ["generateRuleset", "verifyLoaded", "jobContainerArgs", "containerArgsProblems", "rackDaemonConfig",
    "assertRackRuntime", "buildSelftestInput", "selftestProblems", "printable"]) {
    assert.equal(typeof (iso as Record<string, unknown>)[name], "function", name);
  }
  assert.ok(existsSync(join(iso.PROBE_DIR, "selftest.ts")));
  assert.ok(existsSync(join(iso.PROBE_DIR, "package.json")), "the probe dir is a module on its own (type: module)");
});
