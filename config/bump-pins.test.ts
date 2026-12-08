/**
 * config/bump-pins.ts: the digest-pins PR's one writer. Proves, against the
 * committed files (copied, never written in place):
 *   - the publish job's outputs are refused unless they are exactly one
 *     well-formed, distinct digest per published image (malformed, partial,
 *     unknown, duplicate: negative cases);
 *   - equal digests are a no-op, and a bump is idempotent;
 *   - a bump moves every pin location together (flavors.json, catalog.ts,
 *     the draft, the 6.3 table and cosign loop; rack.json once published)
 *     and the result passes the same checks CI runs;
 *   - the runner lag from a watch-runner PR is closed by the digest bump,
 *     and a runner change without new digests is refused;
 *   - drifted or unexpected inputs are refused, and a refusal writes nothing;
 *   - the image list matches images.yml's publish matrix and its outputs;
 *   - an image with no digest yet (the wp flavor, the cache mirror image,
 *     until its first, hand-made pin PR)
 *     stays unpinned and out of the draft: the bot lists its published
 *     digest in the PR body but never makes it runnable.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { parseFlavorContract } from "@sdrr/mirrors";
import { buildAgentConfig } from "@sdrr/agent";
import {
  INPUT_FILES, PIN_FILES, PUBLISHED_IMAGES, catalogPins, checklistPins, main, outputKey, parseDigests, planBump, prBody,
  type Digests, type PinTexts, type Pins,
} from "./bump-pins.ts";
import { draftProblems, publishRack, publishedProblems } from "./publish-rack.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
/** The pin files as committed. */
const COMMITTED = Object.fromEntries(Object.entries(PIN_FILES).map(([k, p]) => [k, read(p)])) as PinTexts;

/**
 * The images whose FIRST pin is a person's hand-made PR (MANUAL-CHECKLIST
 * 6.3), never the bot's. The bot-side tests below prove "an unpinned image
 * stays unpinned"; they used to read that state straight from the committed
 * files, so the first hand pin (sdrr-wp and sdrr-cache-mirror, 2026-12-08)
 * failed 13 tests that were about the bot, not about today's pins.
 */
const HAND_FIRST_PIN = ["sdrr-wp", "sdrr-wp-e2e", "sdrr-cache-mirror"] as const;

/**
 * Undo a person's first pin of each HAND_FIRST_PIN image, exactly as 6.3
 * describes making it: the digest in flavors.json (or catalog.ts) back to
 * null, its line out of the draft and rack.json, its row and loop line out
 * of the 6.3 checklist. The result is the repo as it was before those PRs.
 */
function beforeFirstPins(t: PinTexts): PinTexts {
  const out = { ...t };
  const flavors = parseFlavorContract(t.flavors);
  const cat = catalogPins(t.catalog);
  assert.ok(cat.ok, cat.ok ? "" : cat.error);
  for (const image of HAND_FIRST_PIN) {
    const flavor = flavors.flavors.find((f) => f.image === image);
    const digest = flavor ? flavor.digest : cat.ok ? (cat.value as Record<string, string | null>)[image] ?? null : null;
    if (digest === null) continue;
    if (flavor) {
      const pinned = `"image": "${image}", "label": "${flavor.label}", "digest": "${digest}"`;
      assert.ok(out.flavors.includes(pinned), `${image}: flavors.json line in an unexpected shape`);
      out.flavors = out.flavors.replace(pinned, `"image": "${image}", "label": "${flavor.label}", "digest": null`);
      const line = `,\n    "${flavor.name}": "ghcr.io/saturday-drive/${image}@${digest}"`;
      out.draft = out.draft.replace(line, "");
      out.rack = out.rack.replace(line, "");
    } else {
      out.catalog = out.catalog.replace(`  "${image}": "${digest}",`, `  "${image}": null,`);
    }
    out.checklist = out.checklist.replace(`| \`${image}\` | \`${digest}\` |\n`, "").replace(`  ${image}@${digest} \\\n`, "");
  }
  return out;
}

/** What the bot-side tests run on: the committed files before any hand-made first pin. */
const TEXTS = beforeFirstPins(COMMITTED);
const INPUTS = { dockerfile: read(INPUT_FILES.dockerfile), wrangler: read(INPUT_FILES.wrangler) };
/** config/rack.json as it was before step 6.5 (published 2026-11-30): the unpublished path is tested on this. */
const UNPUBLISHED_RACK = '{ "rack_config_version": 0 }\n';
const RUN_URL = "https://github.com/Saturday-Drive/sd-runner-rack/actions/runs/123456789";
const SHA = "a".repeat(40);

/** A fake digest per image: sha256 of n repeated. */
const fake = (n: number) => `sha256:${n.toString(16).repeat(64).slice(0, 64)}`;
const NEW: Digests = Object.fromEntries(PUBLISHED_IMAGES.map((i, n) => [i, fake(n + 1)])) as Digests;
/** The publish job's outputs (toJSON(needs.publish.outputs)) for a digest set. */
const outputs = (d: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(d).map(([i, v]) => [outputKey(i), v])));

/** Every current pin (null for a flavor not pinned yet). */
function currentPins(texts: PinTexts = TEXTS): Pins {
  const f = parseFlavorContract(texts.flavors);
  const cat = catalogPins(texts.catalog);
  assert.ok(cat.ok);
  return { ...Object.fromEntries(f.flavors.map((x) => [x.image, x.digest])), ...(cat.ok ? cat.value : {}) } as Pins;
}
/** The images pinned today (in this commit: all but sdrr-wp and sdrr-cache-mirror). */
const PINNED = PUBLISHED_IMAGES.filter((i) => currentPins()[i] !== null);
/** A publish run that rebuilt nothing pinned: the pinned digests, and some digest for each unpinned image. */
function currentDigests(texts: PinTexts = TEXTS): Digests {
  const p = currentPins(texts);
  return Object.fromEntries(PUBLISHED_IMAGES.map((i, n) => [i, p[i] ?? fake(n + 1)])) as Digests;
}

test("parseDigests: exactly one sha256 digest per published image", () => {
  const r = parseDigests(outputs(NEW));
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.deepEqual(r.ok && r.value, NEW);
  assert.deepEqual(PUBLISHED_IMAGES.map(outputKey), ["base", "node", "php", "wp", "wp_e2e", "unbound", "apt_cacher_ng", "verdaccio", "cache_mirror"]);
});

test("parseDigests: malformed, partial, unknown and duplicate sets are refused (negative cases)", () => {
  const base = JSON.parse(outputs(NEW)) as Record<string, unknown>;
  const cases: Array<[string, string, RegExp]> = [
    ["invalid JSON", "{", /invalid JSON/],
    ["not an object", "[]", /JSON object/],
    ["short digest", JSON.stringify({ ...base, php: "sha256:abc" }), /php is not sha256/],
    ["uppercase hex", JSON.stringify({ ...base, php: `sha256:${"A".repeat(64)}` }), /php is not sha256/],
    ["a tag, not a digest", JSON.stringify({ ...base, node: "latest" }), /node is not sha256/],
    ["another algorithm", JSON.stringify({ ...base, node: `sha512:${"a".repeat(64)}` }), /node is not sha256/],
    ["trailing newline", JSON.stringify({ ...base, node: `${NEW["sdrr-node"]}\n` }), /node is not sha256/],
    ["a number", JSON.stringify({ ...base, node: 5 }), /node is not sha256/],
    ["a missing image (a failed leg)", JSON.stringify({ ...base, verdaccio: undefined }), /partial set, missing verdaccio/],
    ["an empty output (a lost leg)", JSON.stringify({ ...base, base: "" }), /partial set, missing base/],
    ["nothing at all", "{}", /partial set/],
    ["an unknown image", JSON.stringify({ ...base, reposilite: fake(9) }), /unknown image "reposilite"/],
    ["the image name instead of the key", JSON.stringify({ ...base, "sdrr-base": fake(9) }), /unknown image "sdrr-base"/],
    ["the same digest twice", JSON.stringify({ ...base, node: NEW["sdrr-base"] }), /same digest/],
  ];
  for (const [name, text, want] of cases) {
    const r = parseDigests(text);
    assert.ok(!r.ok && want.test(r.error), `${name}: ${r.ok ? "accepted" : r.error}`);
  }
});

test("parseDigests: only an unpinned image may be missing (its leg may fail alone); every pinned one must be there (negative cases)", () => {
  const { wp: _w, ...noWp } = JSON.parse(outputs(NEW)) as Record<string, string>;
  const ok = parseDigests(JSON.stringify(noWp), ["sdrr-wp"]);
  assert.ok(ok.ok && !("sdrr-wp" in ok.value) && ok.value["sdrr-php"] === NEW["sdrr-php"], ok.ok ? "" : ok.error);
  const empty = parseDigests(JSON.stringify({ ...noWp, wp: "" }), ["sdrr-wp"]);
  assert.ok(empty.ok, "an empty output (the wp leg failed) is the same as missing");
  // Without saying wp is unpinned (it was pinned by then), a missing wp refuses the set.
  const pinned = parseDigests(JSON.stringify(noWp));
  assert.ok(!pinned.ok && /partial set, missing wp/.test(pinned.error), pinned.ok ? "accepted" : pinned.error);
  // Unpinned wp never excuses a missing pinned image.
  const { php: _p, ...noPhp } = JSON.parse(outputs(NEW)) as Record<string, string>;
  const php = parseDigests(JSON.stringify(noPhp), ["sdrr-wp"]);
  assert.ok(!php.ok && /partial set, missing php/.test(php.error), php.ok ? "accepted" : php.error);
  // A present unpinned digest is still checked.
  const bad = parseDigests(JSON.stringify({ ...noWp, wp: "sha256:short" }), ["sdrr-wp"]);
  assert.ok(!bad.ok && /wp is not sha256/.test(bad.error));
});

test("CLI: a publish run whose wp and wp-e2e legs failed still pins the others (both unpinned), and lists no wp digest", async () => {
  const dir = tempRoot();
  try {
    const { wp: _w, ...noWp } = JSON.parse(outputs(NEW)) as Record<string, string>;
    writeFileSync(join(dir, "digests.json"), JSON.stringify({ ...noWp, wp: "", wp_e2e: "" }));
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };
    const args = ["digests", "--digests", join(dir, "digests.json"), "--run-url", RUN_URL, "--sha", SHA, "--body", join(dir, "body.md")];
    assert.equal(await main(args, io, dir), 0, err.join(""));
    assert.deepEqual(out, ["changed\n"]);
    assert.doesNotMatch(readFileSync(join(dir, "body.md"), "utf8"), /sdrr-wp/);
    assert.equal(parseFlavorContract(readFileSync(join(dir, PIN_FILES.flavors), "utf8")).flavors.find((f) => f.name === "wp")?.digest, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("planBump: the digests already pinned are a no-op", async () => {
  const r = await planBump(TEXTS, INPUTS, currentDigests());
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.equal(r.ok && r.value.changed, false);
  assert.deepEqual(r.ok && r.value.texts, TEXTS, "nothing rewritten");
});

test("planBump: every pin location moves together, and the result passes CI's own checks", async () => {
  const r = await planBump({ ...TEXTS, rack: UNPUBLISHED_RACK }, INPUTS, NEW);
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  const { texts, rows } = r.value;
  assert.equal(r.value.changed, true);
  assert.deepEqual(rows.map((x) => x.image), PINNED, "every pinned image moves; the unpinned wp and cache mirror don't");
  assert.deepEqual(r.value.unpinned, [{ image: "sdrr-wp", digest: NEW["sdrr-wp"] }, { image: "sdrr-wp-e2e", digest: NEW["sdrr-wp-e2e"] }, { image: "sdrr-cache-mirror", digest: NEW["sdrr-cache-mirror"] }]);
  const old = currentPins();
  for (const row of rows) assert.deepEqual([row.from, row.to], [old[row.image], NEW[row.image]]);
  assert.deepEqual(currentPins(texts), { ...NEW, "sdrr-wp": null, "sdrr-wp-e2e": null, "sdrr-cache-mirror": null }, "flavors.json and catalog.ts; wp, wp-e2e and the cache mirror stay null");
  const flavors = parseFlavorContract(texts.flavors);
  assert.deepEqual(draftProblems(JSON.parse(texts.draft), { flavors, dockerfile: INPUTS.dockerfile }), [], "the draft agrees (config/rack-draft.test.ts)");
  assert.deepEqual(checklistPins(texts.checklist), PINNED.map((i) => `${i}@${NEW[i]}`).sort(), "the 6.3 cosign loop");
  assert.ok(!("wp" in JSON.parse(texts.draft).images), "the draft still doesn't run wp");
  for (const k of Object.keys(texts) as Array<keyof PinTexts>) {
    assert.ok(!texts[k].includes(NEW["sdrr-wp"]), `wp's published digest written into ${k}`);
    assert.ok(!texts[k].includes(NEW["sdrr-wp-e2e"]), `wp-e2e's published digest written into ${k}`);
    assert.ok(!texts[k].includes(NEW["sdrr-cache-mirror"]), `the cache mirror's published digest written into ${k}`);
  }
  assert.ok(texts.catalog.includes(`  "sdrr-cache-mirror": null,
`), "the cache mirror's catalog line stays null");
  for (const i of PINNED) {
    assert.ok(texts.checklist.includes(`| \`${i}\` | \`${NEW[i]}\` |`), `6.3 table row for ${i}`);
    for (const k of Object.keys(texts) as Array<keyof PinTexts>) assert.ok(!texts[k].includes(old[i]!), `${i}'s old digest left in ${k}`);
  }
  assert.equal(texts.rack, UNPUBLISHED_RACK, "rack.json is unpublished (version 0): untouched");
  assert.equal(r.value.rack, null);
  // Only the pins changed: same lines otherwise.
  for (const k of ["flavors", "catalog", "draft", "checklist"] as const) {
    const a = TEXTS[k].split("\n"), b = texts[k].split("\n");
    assert.equal(a.length, b.length, k);
    const diff = a.filter((l, n) => l !== b[n]);
    assert.ok(diff.every((l) => /sha256:[0-9a-f]{64}/.test(l)), `${k}: only digest lines change: ${JSON.stringify(diff)}`);
  }
  // Idempotent: the same digests again are a no-op.
  const again = await planBump(texts, INPUTS, NEW);
  assert.ok(again.ok && !again.value.changed);
});

test("planBump: one new digest moves only that pin", async () => {
  const digests = { ...currentDigests(), "sdrr-verdaccio": fake(70) };
  const r = await planBump(TEXTS, INPUTS, digests);
  assert.ok(r.ok && r.value.changed, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rows.map((x) => x.image), ["sdrr-verdaccio"]);
  assert.equal(r.value.texts.flavors, TEXTS.flavors);
  assert.equal(r.value.texts.draft, TEXTS.draft);
  assert.notEqual(r.value.texts.catalog, TEXTS.catalog);
});

test("planBump: closes the runner lag a watch-runner PR leaves, and refuses a runner change without new images", async () => {
  // What images/update-runner.sh apply leaves: runnerVersion ahead of the pinned images.
  const lagging = { ...TEXTS, flavors: TEXTS.flavors.replace('"runnerVersion": "2.338.2"', '"runnerVersion": "2.339.0"') };
  assert.equal(parseFlavorContract(lagging.flavors).pinnedRunnerVersion, "2.338.2");
  const r = await planBump(lagging, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.runner, { from: "2.338.2", to: "2.339.0" });
  assert.equal(parseFlavorContract(r.value.texts.flavors).pinnedRunnerVersion, "2.339.0");
  assert.equal((JSON.parse(r.value.texts.draft) as { runner_version: string }).runner_version, "2.339.0");
  assert.match(prBody(r.value, { runUrl: RUN_URL, sha: SHA }), /actions\/runner in the pinned images: 2\.338\.2 -> 2\.339\.0/);
  // The same digests can't carry a new runner.
  const same = await planBump(lagging, INPUTS, currentDigests());
  assert.ok(!same.ok && /no digest changed/.test(same.error), same.ok ? "accepted" : same.error);
});

test("planBump: drifted or unexpected pin files are refused (negative cases)", async () => {
  const cur = currentDigests();
  const cases: Array<[string, Partial<PinTexts>, RegExp]> = [
    ["the cosign loop doesn't name the pins", { checklist: TEXTS.checklist.replace(`sdrr-php@${cur["sdrr-php"]}`, `sdrr-php@${fake(5)}`) }, /cosign loop doesn't name the current pins/],
    ["the draft disagrees", { draft: TEXTS.draft.replace(cur["sdrr-node"], fake(5)) }, /disagrees with images\/flavors\.json before the bump/],
    ["an unpinned flavor", { flavors: TEXTS.flavors.replace(`"digest": "${cur["sdrr-php"]}"`, '"digest": null') }, /disagrees|no digest pinned/],
    ["catalog.ts reshaped", { catalog: TEXTS.catalog.replace(`"sdrr-unbound": "${cur["sdrr-unbound"]}",`, `"sdrr-unbound": DIGEST_X,`) }, /expected shape/],
    ["an extra mirror image pinned", { catalog: TEXTS.catalog.replace(`  "sdrr-unbound":`, `  "sdrr-reposilite": "${fake(6)}",\n  "sdrr-unbound":`) }, /aren't the ones the publish job builds/],
    ["a published mirror image missing from the catalog", { catalog: TEXTS.catalog.replace(`  "sdrr-cache-mirror": null,\n`, "") }, /aren't the ones the publish job builds/],
    ["a mirror image listed twice", { catalog: TEXTS.catalog.replace(`  "sdrr-cache-mirror": null,\n`, `  "sdrr-cache-mirror": null,\n  "sdrr-cache-mirror": "${fake(6)}",\n`) }, /appears twice/],
    ["a null pin in another shape", { catalog: TEXTS.catalog.replace(`  "sdrr-cache-mirror": null,`, `  "sdrr-cache-mirror": undefined,`) }, /expected shape/],
    ["a quoted null", { catalog: TEXTS.catalog.replace(`  "sdrr-cache-mirror": null,`, `  "sdrr-cache-mirror": "null",`) }, /expected shape/],
    ["the table row missing", { checklist: TEXTS.checklist.replace(`| \`sdrr-base\` | \`${cur["sdrr-base"]}\` |`, "") }, /digest table: expected/],
    ["broken flavors.json", { flavors: "{" }, /JSON|Unexpected|Expected/],
  ];
  for (const [name, over, want] of cases) {
    const r = await planBump({ ...TEXTS, ...over }, INPUTS, NEW);
    assert.ok(!r.ok && want.test(r.error), `${name}: ${r.ok ? "accepted" : r.error}`);
  }
});

test("planBump: a published rack.json is re-published from the new draft (version + 1), and still equals it", async () => {
  const wrangler = INPUTS.wrangler.replace(/"REPLACE_WITH_[A-Z0-9_]+"/g, '"123456"');
  const pub = await publishRack({
    brokerUrl: "https://rack-broker.saturday-drive.dev", draftText: TEXTS.draft, currentText: UNPUBLISHED_RACK, flavorsText: TEXTS.flavors,
    dockerfileText: INPUTS.dockerfile, wranglerText: wrangler,
  });
  assert.ok(pub.ok, pub.ok ? "" : pub.error);
  if (!pub.ok) return;
  const texts = { ...TEXTS, rack: pub.value.text };
  const r = await planBump(texts, { ...INPUTS, wrangler }, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rack, { from: 1, to: 2 });
  const rack = JSON.parse(r.value.texts.rack) as Record<string, unknown>;
  assert.equal(rack.broker_url, "https://rack-broker.saturday-drive.dev");
  assert.deepEqual(publishedProblems(rack, JSON.parse(r.value.texts.draft)), [], "config/rack.test.ts's rule: rack.json equals the draft");
  const agent = await buildAgentConfig(r.value.texts.rack, { slots: 1, lan: { hosts: [], names: [] } });
  assert.ok(agent.ok && agent.value.rack.version === 2);
  assert.match(prBody(r.value, { runUrl: RUN_URL, sha: SHA }), /rack_config_version` 1 -> 2\. After merging, deploy the broker/);
  // A published rack whose broker can't be re-published (placeholders back) is refused, not half-bumped.
  const unfilled = INPUTS.wrangler.replace(/^GITHUB_APP_ID = "[^"]*"/m, 'GITHUB_APP_ID = "REPLACE_WITH_APP_ID"');
  const stuck = await planBump(texts, { ...INPUTS, wrangler: unfilled }, NEW);
  assert.ok(!stuck.ok && /re-publishing config\/rack\.json: .*placeholders/.test(stuck.error), stuck.ok ? "accepted" : stuck.error);
});

test("prBody: old -> new per image, the run URL, and the cosign step before merging", async () => {
  const r = await planBump(TEXTS, INPUTS, NEW);
  assert.ok(r.ok);
  if (!r.ok) return;
  const body = prBody(r.value, { runUrl: RUN_URL, sha: SHA });
  const old = currentPins();
  for (const i of PINNED) assert.ok(body.includes(`| \`${i}\` | \`${old[i]}\` | \`${NEW[i]}\` |`), i);
  assert.ok(!body.includes("| `sdrr-wp` |"), "no pin row for the unpinned wp");
  assert.ok(!body.includes("| `sdrr-cache-mirror` |"), "no pin row for the unpinned cache mirror");
  assert.match(body, /- `sdrr-cache-mirror@sha256:[0-9a-f]{64}`/);
  assert.match(body, /\*\*not pinned\*\*[\s\S]*MANUAL-CHECKLIST 6\.3, "A new flavor's first pin"[\s\S]*- `sdrr-wp@sha256:[0-9a-f]{64}`/);
  assert.ok(body.includes(RUN_URL) && body.includes(SHA));
  assert.match(body, /Before merging:\*\* run the `cosign verify` loop in docs\/MANUAL-CHECKLIST\.md step 6\.3/);
  assert.match(body, /FAILED`: close this PR, don't merge/);
  assert.match(body, /doesn't start on it by itself/);
});

/** A temp root with every file the CLI reads or writes: the pin files as TEXTS (before the first hand pins), the inputs copied. */
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-bump-"));
  for (const p of Object.values(INPUT_FILES)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    cpSync(join(REPO, p), join(dir, p));
  }
  for (const [k, p] of Object.entries(PIN_FILES) as Array<[keyof PinTexts, string]>) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), TEXTS[k]);
  }
  return dir;
}

test("beforeFirstPins: takes every hand-made first pin back out, and the result passes CI's own checks", () => {
  const pins = currentPins(TEXTS);
  for (const i of HAND_FIRST_PIN) assert.equal(pins[i], null, `${i} still pinned in the fixture`);
  const flavors = parseFlavorContract(TEXTS.flavors);
  assert.deepEqual(draftProblems(JSON.parse(TEXTS.draft), { flavors, dockerfile: INPUTS.dockerfile }), [], "the fixture's draft agrees with its flavors.json");
  assert.deepEqual(publishedProblems(JSON.parse(TEXTS.rack), JSON.parse(TEXTS.draft)), [], "the fixture's rack.json equals its draft");
  assert.deepEqual(checklistPins(TEXTS.checklist), PINNED.map((i) => `${i}@${pins[i]}`).sort(), "the fixture's 6.3 loop names exactly its pins");
  // Every other pin is the committed one.
  const committed = currentPins(COMMITTED);
  for (const i of PINNED) assert.equal(pins[i], committed[i], i);
});

test("the committed hand-made first pins: the bot then moves them like any other, and lists only the still-unpinned ones", async () => {
  const committed = currentPins(COMMITTED);
  const pinnedNow = PUBLISHED_IMAGES.filter((i) => committed[i] !== null);
  const r = await planBump(COMMITTED, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "no change" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rows.map((x) => x.image), pinnedNow, "every pinned image moves, hand-pinned ones included");
  assert.deepEqual(r.value.unpinned.map((u) => u.image), PUBLISHED_IMAGES.filter((i) => committed[i] === null));
  assert.deepEqual(currentPins(r.value.texts), Object.fromEntries(PUBLISHED_IMAGES.map((i) => [i, committed[i] === null ? null : NEW[i]])));
  const flavors = parseFlavorContract(r.value.texts.flavors);
  assert.deepEqual(draftProblems(JSON.parse(r.value.texts.draft), { flavors, dockerfile: INPUTS.dockerfile }), []);
  assert.deepEqual(checklistPins(r.value.texts.checklist), pinnedNow.map((i) => `${i}@${NEW[i]}`).sort());
});

test("planBump: a new flavor stays unpinned until a person pins it; base never may be unpinned (negative cases)", async () => {
  // Only the unpinned wp and wp-e2e have "new" digests: nothing to move, no PR.
  const only = await planBump(TEXTS, INPUTS, { ...currentDigests(), "sdrr-wp": fake(11), "sdrr-wp-e2e": fake(13) });
  assert.ok(only.ok && !only.value.changed, only.ok ? "changed" : only.error);
  // After a person pins wp and wp-e2e (flavors.json, the draft, 6.3), the bot
  // moves them like any other (wp-e2e: an image name with a digit in it).
  const cur = currentPins();
  const wpDigest = fake(12), e2eDigest = fake(14);
  const pinned: PinTexts = {
    ...TEXTS,
    flavors: TEXTS.flavors
      .replace('"image": "sdrr-wp", "label": "img-wp", "digest": null', `"image": "sdrr-wp", "label": "img-wp", "digest": "${wpDigest}"`)
      .replace('"image": "sdrr-wp-e2e", "label": "img-wp-e2e", "digest": null', `"image": "sdrr-wp-e2e", "label": "img-wp-e2e", "digest": "${e2eDigest}"`),
    draft: TEXTS.draft.replace(`"php": "ghcr.io/saturday-drive/sdrr-php@${cur["sdrr-php"]}"`, `"php": "ghcr.io/saturday-drive/sdrr-php@${cur["sdrr-php"]}",\n    "wp": "ghcr.io/saturday-drive/sdrr-wp@${wpDigest}",\n    "wp-e2e": "ghcr.io/saturday-drive/sdrr-wp-e2e@${e2eDigest}"`),
    checklist: TEXTS.checklist
      .replace(`| \`sdrr-php\` | \`${cur["sdrr-php"]}\` |`, `| \`sdrr-php\` | \`${cur["sdrr-php"]}\` |\n| \`sdrr-wp\` | \`${wpDigest}\` |\n| \`sdrr-wp-e2e\` | \`${e2eDigest}\` |`)
      .replace(`  sdrr-php@${cur["sdrr-php"]} \\\n`, `  sdrr-php@${cur["sdrr-php"]} \\\n  sdrr-wp@${wpDigest} \\\n  sdrr-wp-e2e@${e2eDigest} \\\n`),
  };
  assert.ok(checklistPins(pinned.checklist)?.includes(`sdrr-wp-e2e@${e2eDigest}`), "the cosign loop reader sees a name with a digit");
  const r = await planBump(pinned, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rows.map((x) => x.image), PUBLISHED_IMAGES.filter((i) => i !== "sdrr-cache-mirror"));
  assert.deepEqual(r.value.unpinned, [{ image: "sdrr-cache-mirror", digest: NEW["sdrr-cache-mirror"] }]);
  const images = (JSON.parse(r.value.texts.draft) as { images: Record<string, string> }).images;
  assert.equal(images.wp, `ghcr.io/saturday-drive/sdrr-wp@${NEW["sdrr-wp"]}`);
  assert.equal(images["wp-e2e"], `ghcr.io/saturday-drive/sdrr-wp-e2e@${NEW["sdrr-wp-e2e"]}`);
  assert.ok(r.value.texts.checklist.includes(`  sdrr-wp-e2e@${NEW["sdrr-wp-e2e"]} \\\n`), "6.3 cosign loop moved for wp-e2e");
  // A half-done hand pin (flavors.json pinned, the draft not) is refused before anything moves.
  const half = await planBump({ ...pinned, draft: TEXTS.draft }, INPUTS, NEW);
  assert.ok(!half.ok && /disagrees/.test(half.error), half.ok ? "accepted" : half.error);
  // The bot can't un-pin base, and a flavors.json without a base digest is refused.
  const noBase = await planBump({ ...TEXTS, flavors: TEXTS.flavors.replace(`"digest": "${cur["sdrr-base"]}"`, '"digest": null') }, INPUTS, NEW);
  assert.ok(!noBase.ok && /sdrr-base has no digest pinned/.test(noBase.error), noBase.ok ? "accepted" : noBase.error);
});

test("planBump: the unpinned cache mirror image stays null until a person pins it, then moves like the others (negative cases)", async () => {
  // Only its "new" digest: nothing to move, no PR, and catalog.ts untouched.
  const only = await planBump(TEXTS, INPUTS, { ...currentDigests(), "sdrr-cache-mirror": fake(13) });
  assert.ok(only.ok && !only.value.changed, only.ok ? "changed" : only.error);
  // A person pins it (catalog.ts, the 6.3 table and loop); the bot then moves it.
  const cur = currentPins();
  const d = fake(14);
  const pinned: PinTexts = {
    ...TEXTS,
    catalog: TEXTS.catalog.replace(`  "sdrr-cache-mirror": null,`, `  "sdrr-cache-mirror": "${d}",`),
    checklist: TEXTS.checklist
      .replace(`| \`sdrr-verdaccio\` | \`${cur["sdrr-verdaccio"]}\` |`, `| \`sdrr-verdaccio\` | \`${cur["sdrr-verdaccio"]}\` |\n| \`sdrr-cache-mirror\` | \`${d}\` |`)
      .replace(`  sdrr-verdaccio@${cur["sdrr-verdaccio"]} \\\n`, `  sdrr-verdaccio@${cur["sdrr-verdaccio"]} \\\n  sdrr-cache-mirror@${d} \\\n`),
  };
  assert.notEqual(pinned.catalog, TEXTS.catalog);
  assert.notEqual(pinned.checklist, TEXTS.checklist, "the hand pin reached the 6.3 table and loop");
  const r = await planBump(pinned, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.ok(r.value.rows.some((x) => x.image === "sdrr-cache-mirror" && x.from === d && x.to === NEW["sdrr-cache-mirror"]));
  assert.ok(r.value.texts.catalog.includes(`  "sdrr-cache-mirror": "${NEW["sdrr-cache-mirror"]}",`));
  assert.ok(r.value.texts.checklist.includes(`  sdrr-cache-mirror@${NEW["sdrr-cache-mirror"]} \\\n`));
  assert.ok(!r.value.unpinned.some((u) => u.image === "sdrr-cache-mirror"));
  // A half-done hand pin (catalog.ts pinned, the 6.3 loop not) is refused before anything moves.
  const half = await planBump({ ...pinned, checklist: TEXTS.checklist }, INPUTS, NEW);
  assert.ok(!half.ok && /cosign loop doesn't name the current pins/.test(half.error), half.ok ? "accepted" : half.error);
  // Once pinned, a missing cache_mirror output refuses the whole set (its leg must publish).
  const { cache_mirror: _c, ...noCache } = JSON.parse(outputs(NEW)) as Record<string, string>;
  const missing = parseDigests(JSON.stringify(noCache));
  assert.ok(!missing.ok && /partial set, missing cache_mirror/.test(missing.error), missing.ok ? "accepted" : missing.error);
});

test("CLI: a publish run without a cache mirror digest still pins the others while it's unpinned, and writes no cache mirror pin", async () => {
  const dir = tempRoot();
  try {
    const { cache_mirror: _c, ...noCache } = JSON.parse(outputs(NEW)) as Record<string, string>;
    writeFileSync(join(dir, "digests.json"), JSON.stringify({ ...noCache, cache_mirror: "" }));
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };
    const args = ["digests", "--digests", join(dir, "digests.json"), "--run-url", RUN_URL, "--sha", SHA, "--body", join(dir, "body.md")];
    assert.equal(await main(args, io, dir), 0, err.join(""));
    assert.deepEqual(out, ["changed\n"]);
    assert.doesNotMatch(readFileSync(join(dir, "body.md"), "utf8"), /sdrr-cache-mirror/);
    const cat = catalogPins(readFileSync(join(dir, PIN_FILES.catalog), "utf8"));
    assert.ok(cat.ok && cat.value["sdrr-cache-mirror"] === null && cat.value["sdrr-verdaccio"] === NEW["sdrr-verdaccio"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: writes every pin file and the PR body, prints changed; then no change", async () => {
  const dir = tempRoot();
  try {
    // The unpublished case (the published one is the next test): rack.json at version 0.
    writeFileSync(join(dir, PIN_FILES.rack), UNPUBLISHED_RACK);
    writeFileSync(join(dir, "digests.json"), outputs(NEW));
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };
    const args = ["digests", "--digests", join(dir, "digests.json"), "--run-url", RUN_URL, "--sha", SHA, "--body", join(dir, "body.md")];
    assert.equal(await main(args, io, dir), 0, err.join(""));
    assert.deepEqual(out, ["changed\n"]);
    for (const k of ["flavors", "catalog", "draft", "checklist"] as const) assert.notEqual(readFileSync(join(dir, PIN_FILES[k]), "utf8"), TEXTS[k], k);
    assert.equal(readFileSync(join(dir, PIN_FILES.rack), "utf8"), UNPUBLISHED_RACK);
    assert.match(readFileSync(join(dir, "body.md"), "utf8"), /cosign verify/);
    out.length = 0;
    assert.equal(await main(args, io, dir), 0);
    assert.deepEqual(out, ["no change\n"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The committed rack.json's version moves with every merged pin bump (the
// digest-pins bot re-publishes it), so the test reads it rather than
// hard-coding it: a hard-coded 1 failed the bot's own first bump PR (#66, 1 -> 2).
test("the committed rack.json is published (version >= 1, the real broker): a pin bump re-publishes it as the next version with the same broker_url", async () => {
  const committed = JSON.parse(TEXTS.rack) as { rack_config_version: number; broker_url: string; images: Record<string, string> };
  const v = committed.rack_config_version;
  assert.ok(Number.isInteger(v) && v >= 1, `published, got rack_config_version ${v}`);
  assert.equal(committed.broker_url, "https://runners-broker.ninjaforms.com");
  const r = await planBump(TEXTS, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "no change" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rack, { from: v, to: v + 1 });
  const next = JSON.parse(r.value.texts.rack) as typeof committed;
  assert.equal(next.broker_url, committed.broker_url, "a pin bump never moves the broker");
  assert.equal(next.images.base, `ghcr.io/saturday-drive/sdrr-base@${NEW["sdrr-base"]}`);
  assert.deepEqual(publishedProblems(next, JSON.parse(r.value.texts.draft)), [], "still equals the draft");
  // Placeholders back in wrangler.toml: the published rack can't be re-published, so the bump is refused whole.
  const unfilled = INPUTS.wrangler.replace(/^GITHUB_APP_ID = "[^"]*"/m, 'GITHUB_APP_ID = "REPLACE_WITH_APP_ID"');
  const stuck = await planBump(TEXTS, { ...INPUTS, wrangler: unfilled }, NEW);
  assert.ok(!stuck.ok && /placeholders/.test(stuck.error), stuck.ok ? "accepted" : stuck.error);
});

// Whatever is committed today: a rack already re-published by an earlier bump
// (version 2, the state #66 leaves) goes to 3 on the next one, never back to 2.
test("a rack already re-published by an earlier bump (version 2) goes to version 3 on the next bump", async () => {
  const v2 = `${JSON.stringify({ ...JSON.parse(TEXTS.rack), rack_config_version: 2 }, null, 2)}\n`;
  const r = await planBump({ ...TEXTS, rack: v2 }, INPUTS, NEW);
  assert.ok(r.ok && r.value.changed, r.ok ? "no change" : r.error);
  if (!r.ok) return;
  assert.deepEqual(r.value.rack, { from: 2, to: 3 });
  assert.equal((JSON.parse(r.value.texts.rack) as { rack_config_version: number }).rack_config_version, 3);
});

test("CLI: a refusal writes nothing (exit 1); bad usage is exit 2 (negative cases)", async () => {
  const dir = tempRoot();
  try {
    const io = { out: () => {}, err: () => {} };
    const good = join(dir, "good.json"), partial = join(dir, "partial.json");
    writeFileSync(good, outputs(NEW));
    const { verdaccio: _v, ...rest } = JSON.parse(outputs(NEW)) as Record<string, string>;
    writeFileSync(partial, JSON.stringify(rest));
    const body = join(dir, "body.md");
    const cases: Array<[string, string[]]> = [
      ["partial set", ["--digests", partial, "--run-url", RUN_URL, "--sha", SHA]],
      ["not a run URL", ["--digests", good, "--run-url", "https://evil.example/actions/runs/1", "--sha", SHA]],
      ["markdown in the run URL", ["--digests", good, "--run-url", `${RUN_URL})[x](https://evil.example`, "--sha", SHA]],
      ["not a SHA", ["--digests", good, "--run-url", RUN_URL, "--sha", "main"]],
      ["missing digests file", ["--digests", join(dir, "nope.json"), "--run-url", RUN_URL, "--sha", SHA]],
    ];
    for (const [name, a] of cases) {
      assert.equal(await main(["digests", ...a, "--body", body], io, dir), 1, name);
      for (const [k, p] of Object.entries(PIN_FILES)) assert.equal(readFileSync(join(dir, p), "utf8"), TEXTS[k as keyof PinTexts], `${name}: ${p} untouched`);
      assert.throws(() => readFileSync(body), `${name}: no body written`);
    }
    for (const a of [[], ["nope"], ["digests"], ["digests", "--digests", good], ["digests", "--digests", good, "--run-url", RUN_URL, "--sha", SHA, "--force", "x"], ["files", "x"]]) {
      assert.equal(await main(a, io, dir), 2, JSON.stringify(a));
    }
    const out: string[] = [];
    assert.equal(await main(["files"], { out: (s) => { out.push(s); }, err: () => {} }, dir), 0);
    assert.deepEqual(out.join("").trim().split("\n"), Object.values(PIN_FILES));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("images.yml: the publish matrix builds exactly PUBLISHED_IMAGES, each leg sets its own output key, and pin-digests reads them all", () => {
  const wf = read(".github/workflows/images.yml");
  const matrix = [...wf.matchAll(/- \{ name: (sdrr-[a-z0-9-]+), key: ([a-z0-9_]+),/g)].map((m) => [m[1]!, m[2]!]);
  assert.deepEqual(matrix.map(([n]) => n), [...PUBLISHED_IMAGES], "matrix order and names");
  for (const [n, k] of matrix) assert.equal(k, outputKey(n!), `${n}'s output key`);
  const publish = /\n {2}publish:\n([\s\S]*?)\n {2}[a-z-]+:\n/.exec(wf)?.[1] ?? "";
  for (const i of PUBLISHED_IMAGES) {
    const k = outputKey(i);
    assert.ok(publish.includes(`      ${k}: \${{ steps.sign.outputs.${k} }}`), `publish outputs ${k}`);
  }
  assert.match(publish, /cosign sign --yes "\$\{IMAGE\}@\$\{DIGEST\}"\n\s+echo "\$\{KEY\}=\$\{DIGEST\}" >> "\$GITHUB_OUTPUT"/, "the output is set only after cosign sign succeeded");
  assert.match(wf, /DIGESTS: \$\{\{ toJSON\(needs\.publish\.outputs\) \}\}/);
  // Every image not pinned yet has a leg that may fail alone (it can't hold back the pinned images).
  const coe = /^ {4}continue-on-error: \$\{\{ (.+) \}\}$/m.exec(publish)?.[1] ?? "";
  const mayFail = [...coe.matchAll(/matrix\.key == '([a-z0-9_]+)'/g)].map((m) => m[1]!);
  assert.equal(coe, mayFail.map((k) => `matrix.key == '${k}'`).join(" || "), "only plain key comparisons");
  const unpinned = PUBLISHED_IMAGES.filter((i) => currentPins()[i] === null).map(outputKey);
  assert.deepEqual(unpinned, ["wp", "wp_e2e", "cache_mirror"]);
  for (const k of unpinned) assert.ok(mayFail.includes(k), `${k}: an unpinned image's leg must be continue-on-error`);
  assert.ok(!mayFail.includes("base"), "base, every job's default, never fails alone");
});

test("end to end against fakes: the real bump's patch passes open-pin-pr.sh's value-only check and is pushed to the bot branch", async () => {
  const dir = tempRoot();
  const git = (...a: string[]) => {
    const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  try {
    // Make the published rack.json case too: version 1, so the re-publish lines are checked as well.
    const wrangler = INPUTS.wrangler.replace(/"REPLACE_WITH_[A-Z0-9_]+"/g, '"123456"');
    writeFileSync(join(dir, INPUT_FILES.wrangler), wrangler);
    const pub = await publishRack({ brokerUrl: "https://rack-broker.saturday-drive.dev", draftText: TEXTS.draft, currentText: TEXTS.rack, flavorsText: TEXTS.flavors, dockerfileText: INPUTS.dockerfile, wranglerText: wrangler });
    assert.ok(pub.ok);
    if (!pub.ok) return;
    writeFileSync(join(dir, PIN_FILES.rack), pub.value.text);
    const lagging = TEXTS.flavors.replace('"runnerVersion": "2.338.2"', '"runnerVersion": "2.339.0"');
    writeFileSync(join(dir, PIN_FILES.flavors), lagging);
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "remote.git")]);
    git("init", "-q", "-b", "main"); git("remote", "add", "origin", join(dir, "remote.git"));
    writeFileSync(join(dir, ".gitignore"), "remote.git/\nbin/\n");
    git("add", "-A"); git("commit", "-q", "-m", "main"); git("push", "-q", "origin", "main");
    // The digests, body and patch live next to the checkout, like $RUNNER_TEMP.
    const io = { out: () => {}, err: () => {} };
    const digests = join(dir, "..", `${dir.split("/").pop()}-digests.json`), body = join(dir, "..", `${dir.split("/").pop()}-body.md`);
    writeFileSync(digests, outputs(NEW));
    assert.equal(await main(["digests", "--digests", digests, "--run-url", RUN_URL, "--sha", SHA, "--body", body], io, dir), 0);
    const patch = join(dir, "..", `${dir.split("/").pop()}.patch`);
    // Untrimmed, like the workflow's `git diff --binary`: trimming would cut a
    // hunk's trailing blank context line (" ") and corrupt the patch.
    const diff = spawnSync("git", ["diff", "--binary"], { cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
    assert.equal(diff.status, 0, diff.stderr);
    writeFileSync(patch, diff.stdout);
    git("checkout", "-q", "--", ".");
    // A fake gh that accepts everything.
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r = spawnSync("bash", [join(REPO, "images", "open-pin-pr.sh"), patch, body, "99"], {
      cwd: dir, encoding: "utf8", env: { ...process.env, ...GIT_ENV, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GH_TOKEN: "fake", REPO: "Saturday-Drive/sd-runner-rack" },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pushed = spawnSync("git", ["--git-dir", join(dir, "remote.git"), "diff", "--name-only", "main", "bot/image-digests"], { encoding: "utf8" }).stdout.trim().split("\n").sort();
    assert.deepEqual(pushed, Object.values(PIN_FILES).slice().sort(), "every pin file moved, nothing else");
    for (const f of [digests, body, patch]) rmSync(f, { force: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("images/open-pin-pr.sh allows exactly PIN_FILES (the token job's own copy of the list)", () => {
  const r = spawnSync("bash", [join(REPO, "images", "open-pin-pr.sh"), "--pin-files"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), Object.values(PIN_FILES));
});
