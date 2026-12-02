import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  FLAVOR_MIN_RAM_CLASS_GB, FLAVOR_PARENT, MIN_RAM_GIB, flavorAncestry, richestFlavor, RACK_LABEL, RACK_LABEL_SMALL, RACK_LABEL_VPS, RACK_LABEL_VPS_SMALL, RACK_LABELS, deriveLabels, flavorAllowed, flavorRamProblem, imagesFor, isRackRunnerName,
  labelFlavor, labelRamProblems, labelsAllowedFor, memoryTier, parseRunnerName, ramTierGb, runnerName, type HardwareFacts,
} from "../src/index.ts";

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

// ---- VPS hosts (Nico, 2026-12-01; HARDWARE "VPS hosts"): their own labels, instead of sd-rack

test("RACK_LABELS: exactly the four rack labels, all distinct, VPS ones spelled as documented", () => {
  assert.deepEqual([...RACK_LABELS], ["sd-rack", "sd-rack-small", "sd-rack-vps", "sd-rack-vps-small"]);
  assert.equal(new Set(RACK_LABELS).size, RACK_LABELS.length, "no duplicate rack label");
  assert.equal(RACK_LABEL_VPS, "sd-rack-vps");
  assert.equal(RACK_LABEL_VPS_SMALL, "sd-rack-vps-small");
  // BASE_LABELS' rack slot is one of them (deriveLabels swaps it per tier).
  assert.ok(RACK_LABELS.includes(RACK_LABEL));
});

test("a job asking for sd-rack or sd-rack-small never matches a VPS runner's labels", () => {
  // GitHub matches labels exactly: a runner must carry every label in runs-on.
  // A VPS carries its VPS label INSTEAD of sd-rack, so build its set that way.
  for (const vpsLabel of [RACK_LABEL_VPS, RACK_LABEL_VPS_SMALL]) {
    const vps = deriveLabels(s5).map((l) => (l === RACK_LABEL ? vpsLabel : l));
    const matches = (runsOn: string[]) => runsOn.every((l) => vps.includes(l));
    assert.equal(matches(["self-hosted", RACK_LABEL, "linux"]), false, `${vpsLabel}: a normal rack job must not land here`);
    assert.equal(matches(["self-hosted", RACK_LABEL_SMALL, "linux"]), false, `${vpsLabel}: a small-tier job must not land here`);
    assert.equal(matches(["self-hosted", vpsLabel, "linux"]), true, `${vpsLabel}: a job that opts in does`);
    // Negative: the swap must not leave sd-rack behind as well.
    assert.equal(vps.filter((l) => (RACK_LABELS as readonly string[]).includes(l)).length, 1);
  }
});

test("a home machine carries exactly one rack label and never a VPS one, at every RAM tier", () => {
  for (const ram_gib of [3.2, 3.34, 7.1, 31.2]) {
    const l = deriveLabels({ ...s5, ram_gib });
    const rack = l.filter((x) => (RACK_LABELS as readonly string[]).includes(x));
    assert.equal(rack.length, 1, `${ram_gib} GiB: ${l.join(",")}`);
    assert.ok(!l.includes(RACK_LABEL_VPS) && !l.includes(RACK_LABEL_VPS_SMALL), `${ram_gib} GiB: no VPS label`);
  }
});

// ---- Per-flavor RAM floor (Nico, 2026-11-21): E2E (wp-e2e) only from the 8 GB class

test("wp-e2e floor: the 8 GB class boundary sits where ramTierGb puts ram-8gb (6.7 GiB in, 6.6 GiB out)", () => {
  assert.equal(FLAVOR_MIN_RAM_CLASS_GB.get("wp-e2e"), 8);
  // Below: the 4 GB class (and the small tier) never offer wp-e2e.
  for (const gib of [3, 3.8, 5.9, 6, 6.6]) {
    assert.ok(ramTierGb(gib) < 8, `${gib} GiB is below the 8 GB class`);
    assert.equal(flavorAllowed("wp-e2e", gib), false, `${gib} GiB`);
    assert.match(flavorRamProblem("wp-e2e", gib)!, /needs the 8 GB RAM class/);
  }
  // At and above: "8 GB" machines report about 7.x GiB, "16 GB" ones about 15.x.
  for (const gib of [6.7, 7.1, 7.6, 7.9, 15.4, 15.6, 31.2]) {
    assert.equal(ramTierGb(gib) >= 8, true, `${gib} GiB is in the 8 GB class or above`);
    assert.equal(flavorAllowed("wp-e2e", gib), true, `${gib} GiB`);
    assert.equal(flavorRamProblem("wp-e2e", gib), null);
  }
});

test("wp-e2e floor fails closed on a RAM value that isn't a finite number", () => {
  for (const gib of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) assert.equal(flavorAllowed("wp-e2e", gib), false, String(gib));
});

test("every other flavor has no floor beyond the machine tier; inherited names never look like a floor", () => {
  for (const f of ["base", "node", "php", "wp"]) assert.equal(flavorAllowed(f, 3.2), true, f);
  for (const f of ["constructor", "__proto__", "toString", "unknown"]) assert.equal(flavorRamProblem(f, 3.2), null, f);
  assert.equal(labelFlavor("img-wp-e2e"), "wp-e2e");
  assert.equal(labelFlavor("sd-rack"), null);
});

test("deriveLabels: no img-wp-e2e below the 8 GB class even with the image present; kept from it", () => {
  const all = ["base", "node", "php", "wp", "wp-e2e"] as const;
  const at = (ram_gib: number) => deriveLabels({ ...s5, ram_gib, flavors: [...all] });
  for (const gib of [3.2, 6.6]) {
    const l = at(gib);
    assert.ok(!l.includes("img-wp-e2e"), `${gib} GiB: ${l.join(",")}`);
    assert.ok(l.includes("img-wp"), "the other flavors stay");
  }
  assert.ok(at(3.2).includes(RACK_LABEL_SMALL), "a small machine keeps its small-tier label");
  for (const gib of [6.7, 7.1, 15.6]) assert.ok(at(gib).includes("img-wp-e2e"), `${gib} GiB`);
});

test("pick-runner's early E2E refusal lists exactly the ram classes below the shared wp-e2e floor (no drift)", () => {
  const pick = readFileSync(fileURLToPath(new URL("../../../actions/pick-runner/pick.sh", import.meta.url)), "utf8");
  const min = FLAVOR_MIN_RAM_CLASS_GB.get("wp-e2e")!;
  const below = [1, 2, 4, 8, 16, 32].filter((c) => c < min).map((c) => `ram-${c}gb`);
  const jq = /index\("img-wp-e2e"\) == null[\s\S]*?\| length\) == 0/.exec(pick)?.[0] ?? "";
  assert.ok(jq, "pick.sh has the img-wp-e2e check");
  assert.deepEqual([...jq.matchAll(/"(ram-\d+gb)"/g)].map((m) => m[1]).sort(), below.sort());
  assert.match(jq, /"sd-rack-small"/, "the small tier (always below the 4 GB class) is refused too");
  assert.equal(FLAVOR_MIN_RAM_CLASS_GB.size, 1, "a new floored flavor needs its own early refusal in pick.sh (and here)");
});

test("imagesFor / labelRamProblems / labelsAllowedFor drop exactly the below-floor flavor", () => {
  const images = { base: "b@sha256:" + "1".repeat(64), wp: "w@sha256:" + "2".repeat(64), "wp-e2e": "e@sha256:" + "3".repeat(64) };
  assert.deepEqual(Object.keys(imagesFor(images, 6.6)), ["base", "wp"]);
  assert.deepEqual(Object.keys(imagesFor(images, 7.1)), ["base", "wp", "wp-e2e"]);
  const labels = ["self-hosted", "sd-rack", "linux", "img-wp", "img-wp-e2e"];
  assert.deepEqual(labelsAllowedFor(labels, 6.6), ["self-hosted", "sd-rack", "linux", "img-wp"]);
  assert.deepEqual(labelsAllowedFor(labels, 7.1), labels);
  assert.equal(labelRamProblems(labels, 6.6).length, 1);
  assert.match(labelRamProblems(labels, 6.6)[0]!, /img-wp-e2e.*8 GB RAM class.*6\.6 GiB.*4 GB class/);
  assert.deepEqual(labelRamProblems(labels, 7.1), []);
});

test("richestFlavor: several flavors on one chain path are served by the richest (it contains the rest)", () => {
  assert.deepEqual(richestFlavor([]), { flavor: "base" }, "no img-* label: base");
  assert.deepEqual(richestFlavor(["node", "php"]), { flavor: "php" });
  assert.deepEqual(richestFlavor(["php", "node", "wp"]), { flavor: "wp" }, "order doesn't matter");
  assert.deepEqual(richestFlavor(["node", "php", "wp", "wp-e2e"]), { flavor: "wp-e2e" });
  assert.deepEqual(richestFlavor(["wp", "wp"]), { flavor: "wp" });
  assert.deepEqual(richestFlavor(["base", "node"]), { flavor: "node" });
  // What deriveLabels gives the same machine above and below the wp-e2e RAM floor.
  const all = { ...s5, flavors: ["base", "node", "php", "wp", "wp-e2e"] } as HardwareFacts;
  const flavorsOf = (l: string[]) => l.map(labelFlavor).filter((f): f is string => f !== null);
  assert.deepEqual(richestFlavor(flavorsOf(deriveLabels(all))), { flavor: "wp-e2e" }, "8 GB class: wp-e2e");
  assert.deepEqual(richestFlavor(flavorsOf(deriveLabels({ ...all, ram_gib: 6.6 }))), { flavor: "wp" }, "below the floor wp-e2e is never labelled: wp");
});

test("richestFlavor refuses flavors off one chain path, unknown flavors and a broken chain (fail closed)", () => {
  // A future flavor built on base but not on node (say an android image): a branch.
  const branched = new Map<string, string | null>([...FLAVOR_PARENT, ["android", "base"]]);
  assert.deepEqual(richestFlavor(["android"], branched), { flavor: "android" });
  assert.deepEqual(richestFlavor(["base", "android"], branched), { flavor: "android" });
  for (const set of [["node", "android"], ["android", "wp"], ["php", "android", "node"]]) {
    const r = richestFlavor(set, branched);
    assert.ok("error" in r && /not on one chain/.test(r.error), `${set}: ${JSON.stringify(r)}`);
  }
  // Unknown names (also inherited-property lookalikes) are never a flavor.
  for (const f of ["android", "constructor", "__proto__", "toString", "", "WP"]) {
    const r = richestFlavor(["node", f]);
    assert.ok("error" in r && /is not a rack image flavor/.test(r.error), `${f}: ${JSON.stringify(r)}`);
  }
  // A chain that loops or names an unknown parent has no ancestry.
  assert.equal(flavorAncestry("node", new Map([["base", "node"], ["node", "base"]])), null);
  assert.equal(flavorAncestry("node", new Map([["node", "gone"]])), null);
  assert.ok("error" in richestFlavor(["node"], new Map([["base", "node"], ["node", "base"]])));
});
