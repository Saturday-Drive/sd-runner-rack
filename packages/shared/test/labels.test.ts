import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveLabels, isRackRunnerName, parseRunnerName, ramTierGb, runnerName, type HardwareFacts } from "../src/index.ts";

const s5: HardwareFacts = { arch: "x64", cpus: 4, ram_gib: 7.1, x64_level: "v3", ssd: true, flavors: ["base", "node", "php"] };

test("RAM tiers match deviceRack's rounding (the same cases as its tests)", () => {
  // deviceRack packages/cli/test/provision.test.ts
  assert.equal(ramTierGb(7.6), 8);
  assert.equal(ramTierGb(31.2), 32);
  assert.equal(ramTierGb(3.8), 4);
  assert.equal(ramTierGb(7.1), 8); // s5: 8 GB with iGPU reservation still counts as 8gb
  assert.equal(ramTierGb(6), 4);
  assert.equal(ramTierGb(0.2), 1); // max(1, …)
  assert.equal(ramTierGb(16), 16);
});

test("s5's full label set", () => {
  assert.deepEqual(deriveLabels(s5),
    ["self-hosted", "sd-rack", "linux", "x64", "cpus-4", "ram-8gb", "x64-v3", "ssd", "img-node", "img-php"]);
});

test("img-wp is advertised only when the wp image is present, after img-php", () => {
  assert.deepEqual(deriveLabels({ ...s5, flavors: ["base", "node", "php", "wp"] }).slice(-3), ["img-node", "img-php", "img-wp"]);
  assert.ok(!deriveLabels(s5).includes("img-wp"));
});

test("img-wp-e2e is advertised only when the wp-e2e image is present, last", () => {
  assert.deepEqual(deriveLabels({ ...s5, flavors: ["base", "node", "php", "wp", "wp-e2e"] }).slice(-4), ["img-node", "img-php", "img-wp", "img-wp-e2e"]);
  assert.ok(!deriveLabels({ ...s5, flavors: ["base", "node", "php", "wp"] }).includes("img-wp-e2e"));
});

test("base flavor has no label, missing flavors aren't advertised, no ssd on HDD", () => {
  assert.deepEqual(deriveLabels({ ...s5, flavors: ["base"], ssd: false }),
    ["self-hosted", "sd-rack", "linux", "x64", "cpus-4", "ram-8gb", "x64-v3"]);
});

test("arm64 never gets an x64 level label", () => {
  assert.deepEqual(deriveLabels({ ...s5, arch: "arm64", x64_level: "v3", flavors: [] }),
    ["self-hosted", "sd-rack", "linux", "arm64", "cpus-4", "ram-8gb", "ssd"]);
});

test("x64 below v2 gets no level label", () => {
  assert.ok(!deriveLabels({ ...s5, x64_level: null }).some((l) => l.startsWith("x64-")));
});

test("runner names round-trip", () => {
  const n = runnerName("abcdefgh23", 1, 42);
  assert.equal(n, "sdrr-abcdefgh23-1-42");
  assert.deepEqual(parseRunnerName(n), { machineId: "abcdefgh23", slot: 1, n: 42 });
});

test("runnerName refuses bad parts", () => {
  assert.throws(() => runnerName("ABCDEFGH23", 0, 1));
  assert.throws(() => runnerName("abcdefgh23", 16, 1));
  assert.throws(() => runnerName("abcdefgh23", -1, 1));
  assert.throws(() => runnerName("abcdefgh23", 0, 0));
  assert.throws(() => runnerName("abcdefgh23", 0, 1.5));
});

test("only exact rack runner names may be deleted by the broker", () => {
  assert.equal(isRackRunnerName("sdrr-abcdefgh23-0-1"), true);
  for (const bad of ["sdrr-", "sdrr-anything", "sdrr-abcdefgh23-0-0", "sdrr-abcdefgh23-16-1", "sdrr-abcdefgh23-01-1",
    "xsdrr-abcdefgh23-0-1", "sdrr-abcdefgh23-0-1 ", "SDRR-abcdefgh23-0-1", "sdrr-abcdefgh23-0-1-2", "my-runner"]) {
    assert.equal(isRackRunnerName(bad), false, bad);
  }
});
