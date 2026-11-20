import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_RAM_GIB, RACK_LABEL, RACK_LABEL_SMALL, deriveLabels, isRackRunnerName, memoryTier, parseRunnerName, ramTierGb, runnerName, type HardwareFacts } from "../src/index.ts";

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

// ---- Low-memory tier (HARDWARE "Low-memory machines")

test("memoryTier: standard from RAM class 4 GB, small from 3 GiB, too-small below (and on junk)", () => {
  assert.equal(memoryTier(7.1), "standard");
  assert.equal(memoryTier(3.8), "standard"); // a 4 GB machine: class 4, as before
  assert.equal(memoryTier(3.34), "standard"); // 3.34 × 1.2 = 4.008: class 4
  assert.equal(memoryTier(3.33), "small"); // 3.996: class 2
  assert.equal(memoryTier(3.2), "small"); // the Aspire V3-371 (issue #20)
  assert.equal(memoryTier(MIN_RAM_GIB), "small");
  assert.equal(memoryTier(2.99), "too-small");
  assert.equal(memoryTier(0.5), "too-small");
  assert.equal(memoryTier(Number.NaN), "too-small");
});

test("a small machine gets sd-rack-small INSTEAD of sd-rack, so a normal job's runs-on can't match it", () => {
  const small: HardwareFacts = { arch: "x64", cpus: 4, ram_gib: 3.2, x64_level: "v3", ssd: false, flavors: ["base", "node"] };
  const labels = deriveLabels(small);
  assert.deepEqual(labels, ["self-hosted", "sd-rack-small", "linux", "x64", "cpus-4", "ram-2gb", "x64-v3", "img-node"]);
  assert.ok(!labels.includes(RACK_LABEL), "never sd-rack on a small machine");
  // GitHub routes a job to a runner that has every requested label.
  const matches = (runsOn: string[]) => runsOn.every((l) => labels.includes(l));
  assert.equal(matches(["self-hosted", "sd-rack", "linux", "x64"]), false, "a normal rack job must not land here");
  assert.equal(matches(["self-hosted", "sd-rack", "ram-2gb"]), false);
  assert.equal(matches(["self-hosted", "sd-rack-small", "linux", "x64"]), true);
});

test("standard machines never carry sd-rack-small", () => {
  for (const ram_gib of [3.34, 3.8, 7.1, 31.2]) {
    const l = deriveLabels({ ...s5, ram_gib });
    assert.ok(l.includes(RACK_LABEL) && !l.includes(RACK_LABEL_SMALL), `${ram_gib} GiB: ${l.join(",")}`);
  }
});
