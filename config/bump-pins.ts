/**
 * Move the image digest pins to what images.yml just published and signed,
 * in every place that names them, in one change for one reviewed PR
 * (docs/MANUAL-CHECKLIST.md step 6.3, docs/ARCHITECTURE.md "Runner version
 * lifecycle"). Run by images.yml's pin-digests job after publish succeeded on
 * main; a person can run it too:
 *
 *   node config/bump-pins.ts digests --digests <file.json> --run-url <url> --sha <commit> [--body <file.md>]
 *   node config/bump-pins.ts files
 *
 * `digests` reads the publish job's outputs (toJSON(needs.publish.outputs):
 * one key per image, `base`, `node`, `php`, `wp`, `wp_e2e`, `unbound`, `verdaccio`,
 * `apt_cacher_ng`, `cache_mirror`, each the signed index digest) and refuses, writing
 * nothing (exit 1), unless:
 *   - every image the publish job builds is there exactly once (a partial
 *     set means a matrix leg failed or lost its output: no pins move);
 *   - nothing else is there (an unknown image);
 *   - every value is sha256:<64 hex> and no two are equal;
 *   - the run URL is a GitHub Actions run and the commit a 40-hex SHA (both
 *     go into the PR body);
 *   - the pin locations agree with each other today (each holds a pin, or
 *     for an image not yet pinned none anywhere; the
 *     same images as the publish job).
 * An image whose digest is still null (new, never pinned: the wp and wp-e2e flavors in
 * flavors.json, the sdrr-cache-mirror line in catalog.ts) is never pinned
 * here: its published digest is only listed in the PR body, and its first
 * pin is a person's reviewed PR (MANUAL-CHECKLIST 6.3). The bot only moves
 * pins that exist; it can't make a flavor or a mirror runnable.
 * When every digest already matches, and the pinned runner is the one the
 * Dockerfile builds, it changes nothing and says "no change" (exit 0).
 * Otherwise it rewrites, as exact text edits verified afterwards:
 *   - images/flavors.json: each flavor's `digest`, and `pinnedRunnerVersion`
 *     := `runnerVersion` (the publish run built this commit's Dockerfile, so
 *     its images carry that runner);
 *   - packages/mirrors/src/catalog.ts: OUR_IMAGE_DIGESTS;
 *   - config/rack.draft.json: `images` and `runner_version`, then checks the
 *     result with publish-rack's draftProblems;
 *   - docs/MANUAL-CHECKLIST.md 6.3: the digest table and the cosign loop;
 *   - config/rack.json, only once published (version > 0): re-published
 *     from the new draft with its own broker URL (publishRack: version + 1,
 *     validated by the agent's and the broker's code), since CI requires it
 *     to equal the draft.
 * It prints "changed" and writes the PR body (old -> new per image, the run
 * URL, the cosign step) to --body.
 *
 * It never commits, pushes or opens anything: the workflow does that, on a
 * fixed branch, and the pins reach main only when a person merges the PR.
 * `files` prints the files `digests` may write (the workflow refuses to
 * commit anything else; .claude/tests/repo-policy.test.ts proves none of them
 * triggers a publish, so merging the PR can't start a rebuild loop).
 *
 * Exit codes: 0 changed or no change, 1 refused, 2 usage.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Result } from "@sdrr/shared";
import { DIGEST, parseFlavorContract, type FlavorContract } from "@sdrr/mirrors";
import { draftProblems, publishRack } from "./publish-rack.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every image images.yml's publish job builds, pushes and signs, in its matrix order. */
export const PUBLISHED_IMAGES = ["sdrr-base", "sdrr-node", "sdrr-php", "sdrr-wp", "sdrr-wp-e2e", "sdrr-unbound", "sdrr-apt-cacher-ng", "sdrr-verdaccio", "sdrr-cache-mirror"] as const;
export type PublishedImage = (typeof PUBLISHED_IMAGES)[number];

/** The publish job's output key for an image (job outputs are plain identifiers): sdrr-apt-cacher-ng -> apt_cacher_ng. */
export const outputKey = (image: string): string => image.replace(/^sdrr-/, "").replaceAll("-", "_");

/** The files `digests` may write, relative to the repo root. Nothing else is ever committed by the pin job. */
export const PIN_FILES = {
  flavors: "images/flavors.json",
  catalog: "packages/mirrors/src/catalog.ts",
  draft: "config/rack.draft.json",
  rack: "config/rack.json",
  checklist: "docs/MANUAL-CHECKLIST.md",
} as const;
/** Read for checks, never written. */
export const INPUT_FILES = { dockerfile: "images/flavors.Dockerfile", wrangler: "broker/wrangler.toml" } as const;

export type PinTexts = Record<keyof typeof PIN_FILES, string>;
export type Digests = Record<PublishedImage, string>;
/** The current pins: null only for an image never pinned yet (a new flavor or mirror image before its first, hand-made pin PR). */
export type Pins = Record<PublishedImage, string | null>;
export interface Row { image: PublishedImage; from: string; to: string }
export interface Plan {
  changed: boolean;
  texts: PinTexts;
  rows: Row[];
  runner: { from: string; to: string };
  rack: { from: number; to: number } | null;
  /** Published by this run but not pinned: a flavor whose digest is still null. Listed in the PR body, never pinned by the bot. */
  unpinned: Array<{ image: PublishedImage; digest: string }>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const no = <T>(error: string): Result<T> => ({ ok: false, error });

/**
 * The publish job's outputs, checked: exactly one well-formed, distinct
 * digest per published image. Anything else is refused (fail closed).
 * `unpinned` names the images with no pin yet (a new flavor or mirror image): only those may
 * be missing (their publish leg may fail without blocking the others,
 * images.yml); the result then lacks them. Every pinned image must be there.
 */
export function parseDigests(text: string, unpinned: readonly PublishedImage[] = []): Result<Digests> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return no("digests: invalid JSON"); }
  if (!isObj(raw)) return no("digests: must be a JSON object of <image key>: <digest>");
  const byKey = new Map(PUBLISHED_IMAGES.map((i) => [outputKey(i), i] as const));
  const unknown = Object.keys(raw).filter((k) => !byKey.has(k));
  if (unknown.length) return no(`digests: unknown image ${unknown.map((k) => JSON.stringify(k.slice(0, 40))).join(", ")} (the publish job builds only ${[...byKey.keys()].join(", ")})`);
  // An empty output is how a failed or lost matrix leg looks: same as missing.
  const absent = (v: unknown) => v === undefined || v === "";
  const missing = [...byKey].filter(([k, i]) => absent(raw[k]) && !unpinned.includes(i)).map(([k]) => k);
  if (missing.length) return no(`digests: partial set, missing ${missing.join(", ")}: every pinned image must be published and signed before any pin moves`);
  const out: Partial<Digests> = {};
  for (const [k, image] of byKey) {
    const v = raw[k];
    if (absent(v) && unpinned.includes(image)) continue;
    if (typeof v !== "string" || !DIGEST.test(v)) return no(`digests: ${k} is not sha256:<64 hex> (got ${JSON.stringify(String(v).slice(0, 80))})`);
    out[image] = v;
  }
  if (new Set(Object.values(out)).size !== Object.keys(out).length) return no("digests: two images have the same digest (a pasting or output mix-up): refusing");
  return { ok: true, value: out as Digests };
}

/**
 * OUR_IMAGE_DIGESTS lines in catalog.ts: `"<name>": "sha256:<hex>",`, or
 * `"<name>": null,` for a mirror image published but not pinned yet.
 */
const CATALOG_BLOCK = /export const OUR_IMAGE_DIGESTS = Object\.freeze\(\{\n([\s\S]*?)\n\} as const\);/;
const CATALOG_LINE = /^ {2}"(sdrr-[a-z0-9-]+)": (?:"(sha256:[0-9a-f]{64})"|null),$/;

/** The mirror image pins in catalog.ts's text (null: not pinned yet), or why they can't be read. */
export function catalogPins(text: string): Result<Record<string, string | null>> {
  const block = CATALOG_BLOCK.exec(text);
  if (!block) return no("packages/mirrors/src/catalog.ts: no OUR_IMAGE_DIGESTS block in the expected shape");
  const pins: Record<string, string | null> = {};
  for (const line of block[1]!.split("\n")) {
    const m = CATALOG_LINE.exec(line);
    if (!m) return no(`packages/mirrors/src/catalog.ts: OUR_IMAGE_DIGESTS line not in the expected shape: ${JSON.stringify(line.slice(0, 120))}`);
    if (m[1]! in pins) return no(`packages/mirrors/src/catalog.ts: ${m[1]} appears twice in OUR_IMAGE_DIGESTS`);
    pins[m[1]!] = m[2] ?? null;
  }
  return { ok: true, value: pins };
}

/** The 6.3 cosign loop's refs (the same pattern config/rack-draft.test.ts reads). */
const COSIGN_LOOP = /for ref in \\\n([\s\S]*?); do\n {2}cosign verify/;
export function checklistPins(text: string): string[] | null {
  const loop = COSIGN_LOOP.exec(text);
  return loop ? [...loop[1]!.matchAll(/(sdrr-[a-z0-9-]+)@(sha256:[0-9a-f]{64})/g)].map((m) => `${m[1]}@${m[2]}`).sort() : null;
}

/** Replace `from` with `to` in `text`, which must hold `from` exactly once. */
function replaceOnce(text: string, from: string, to: string, where: string): Result<string> {
  const n = text.split(from).length - 1;
  if (n !== 1) return no(`${where}: expected ${JSON.stringify(from.slice(0, 120))} exactly once, found it ${n} times`);
  return { ok: true, value: text.replace(from, () => to) };
}

/**
 * Every current pin, by image, from flavors.json and catalog.ts (they must
 * cover exactly the published images). A flavor or a mirror image may be
 * unpinned (null): it stays unrunnable until a person pins it by a reviewed
 * PR (MANUAL-CHECKLIST 6.3, "A new flavor's first pin", "A new mirror
 * image's first pin"); the bot never makes one runnable, it only moves pins
 * that exist. base must be pinned.
 */
function currentPins(flavors: FlavorContract, catalogText: string): Result<Pins> {
  const cat = catalogPins(catalogText);
  if (!cat.ok) return cat;
  const all: Record<string, string | null> = { ...Object.fromEntries(flavors.flavors.map((f) => [f.image, f.digest])), ...cat.value };
  const names = Object.keys(all).sort(), want = [...PUBLISHED_IMAGES].sort();
  if (JSON.stringify(names) !== JSON.stringify(want)) {
    return no(`the pinned images (${names.join(", ")}) aren't the ones the publish job builds (${want.join(", ")}): fix images.yml or the pins first`);
  }
  if (all["sdrr-base"] === null) return no("sdrr-base has no digest pinned: it is every job's default image, pin it by hand first (MANUAL-CHECKLIST 6.3)");
  return { ok: true, value: all as Pins };
}

/**
 * Plan the change on texts (nothing is read or written here): either "no
 * change", the new text of every pin file, or why not.
 */
export async function planBump(texts: PinTexts, inputs: { dockerfile: string; wrangler: string }, digests: Digests): Promise<Result<Plan>> {
  let flavors: FlavorContract;
  try { flavors = parseFlavorContract(texts.flavors); } catch (e) { return no((e as Error).message); }
  const cur = currentPins(flavors, texts.catalog);
  if (!cur.ok) return cur;
  let draft: unknown;
  try { draft = JSON.parse(texts.draft); } catch { return no("config/rack.draft.json: invalid JSON"); }
  if (!isObj(draft)) return no("config/rack.draft.json must be a JSON object");
  // The locations must agree before we move them, or "old -> new" would lie.
  const before = draftProblems(draft, { flavors, dockerfile: inputs.dockerfile });
  if (before.length) return no(`config/rack.draft.json disagrees with images/flavors.json before the bump: ${before.join("; ")}`);
  const inDoc = checklistPins(texts.checklist);
  const curRefs = PUBLISHED_IMAGES.filter((i) => cur.value[i] !== null).map((i) => `${i}@${cur.value[i]}`).sort();
  if (JSON.stringify(inDoc) !== JSON.stringify(curRefs)) return no("docs/MANUAL-CHECKLIST.md 6.3's cosign loop doesn't name the current pins: fix it first");

  const rows: Row[] = PUBLISHED_IMAGES.filter((i) => cur.value[i] !== null && cur.value[i] !== digests[i]).map((i) => ({ image: i, from: cur.value[i]!, to: digests[i] }));
  // An unpinned image whose leg didn't publish (no digest) is simply not listed.
  const unpinned = PUBLISHED_IMAGES.filter((i) => cur.value[i] === null && typeof digests[i] === "string").map((i) => ({ image: i, digest: digests[i] }));
  const runner = { from: flavors.pinnedRunnerVersion, to: flavors.runnerVersion };
  if (!rows.length && runner.from === runner.to) return { ok: true, value: { changed: false, texts, rows, runner, rack: null, unpinned } };
  // A new runner can only arrive in new images: same digests with a runner bump is a contradiction.
  if (!rows.length) return no(`runnerVersion ${runner.to} differs from pinnedRunnerVersion ${runner.from} but no digest changed: these images weren't built from this Dockerfile`);

  // Each edit is [file, exact old text, new text]; applied in order, each to
  // the latest text, and each old text must occur exactly once.
  const edits: Array<[keyof PinTexts, string, string, string]> = [];
  for (const row of rows) {
    if (flavors.flavors.some((f) => f.image === row.image)) {
      edits.push(["flavors", `"digest": "${row.from}"`, `"digest": "${row.to}"`, PIN_FILES.flavors]);
      edits.push(["draft", `"${flavors.registry}/${row.image}@${row.from}"`, `"${flavors.registry}/${row.image}@${row.to}"`, PIN_FILES.draft]);
    } else {
      edits.push(["catalog", `  "${row.image}": "${row.from}",`, `  "${row.image}": "${row.to}",`, PIN_FILES.catalog]);
    }
    edits.push(["checklist", `  ${row.image}@${row.from}`, `  ${row.image}@${row.to}`, `${PIN_FILES.checklist} cosign loop`]);
    edits.push(["checklist", `| \`${row.image}\` | \`${row.from}\` |`, `| \`${row.image}\` | \`${row.to}\` |`, `${PIN_FILES.checklist} digest table`]);
  }
  if (runner.from !== runner.to) {
    edits.push(["flavors", `"pinnedRunnerVersion": "${runner.from}"`, `"pinnedRunnerVersion": "${runner.to}"`, PIN_FILES.flavors]);
    edits.push(["draft", `"runner_version": "${runner.from}"`, `"runner_version": "${runner.to}"`, PIN_FILES.draft]);
  }
  const out = { ...texts };
  for (const [key, from, to, where] of edits) {
    const r = replaceOnce(out[key], from, to, where);
    if (!r.ok) return r;
    out[key] = r.value;
  }
  return verifyAndPublish(out, inputs, digests, rows, runner, cur.value, unpinned);
}

/** Check every rewritten file says exactly the new pins, then re-publish rack.json if it's live. */
async function verifyAndPublish(
  out: PinTexts, inputs: { dockerfile: string; wrangler: string }, digests: Digests, rows: Row[], runner: Plan["runner"],
  before: Pins, unpinned: Plan["unpinned"],
): Promise<Result<Plan>> {
  let flavors: FlavorContract;
  try { flavors = parseFlavorContract(out.flavors); } catch (e) { return no(`after the bump: ${(e as Error).message}`); }
  const now = currentPins(flavors, out.catalog);
  if (!now.ok) return no(`after the bump: ${now.error}`);
  for (const i of PUBLISHED_IMAGES) {
    // An unpinned flavor stays unpinned; every pinned image is at the new digest.
    const want = before[i] === null ? null : digests[i];
    if (now.value[i] !== want) return no(`after the bump: ${i} is pinned to ${now.value[i]}, not ${want} (this is a bug)`);
  }
  if (flavors.pinnedRunnerVersion !== flavors.runnerVersion) return no("after the bump: pinnedRunnerVersion didn't follow runnerVersion (this is a bug)");
  const draft = JSON.parse(out.draft) as Record<string, unknown>;
  const dp = draftProblems(draft, { flavors, dockerfile: inputs.dockerfile });
  if (dp.length) return no(`after the bump, config/rack.draft.json: ${dp.join("; ")}`);
  const want = PUBLISHED_IMAGES.filter((i) => before[i] !== null).map((i) => `${i}@${digests[i]}`).sort();
  if (JSON.stringify(checklistPins(out.checklist)) !== JSON.stringify(want)) return no("after the bump: the 6.3 cosign loop doesn't name exactly the new pins (this is a bug)");

  let rack: Plan["rack"] = null;
  let current: unknown;
  try { current = JSON.parse(out.rack); } catch { return no("config/rack.json: invalid JSON"); }
  const version = isObj(current) ? current.rack_config_version : undefined;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) return no("config/rack.json has no valid rack_config_version");
  if (version > 0) {
    const url = isObj(current) ? current.broker_url : undefined;
    if (typeof url !== "string") return no("config/rack.json is published but has no broker_url");
    const r = await publishRack({ brokerUrl: url, draftText: out.draft, currentText: out.rack, flavorsText: out.flavors, dockerfileText: inputs.dockerfile, wranglerText: inputs.wrangler });
    if (!r.ok) return no(`re-publishing config/rack.json: ${r.error}`);
    out.rack = r.value.text;
    rack = { from: version, to: r.value.version };
  }
  return { ok: true, value: { changed: true, texts: out, rows, runner, rack, unpinned } };
}

const RUN_URL = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/actions\/runs\/\d{1,20}(?:\/attempts\/\d{1,5})?$/;
const SHA = /^[0-9a-f]{40}$/;

/** The PR body: what moves, where it came from, and what the reviewer must do before merging. */
export function prBody(plan: Plan, ctx: { runUrl: string; sha: string }): string {
  const lines = [
    `Pins the images that images.yml built, pushed and signed in ${ctx.runUrl} (commit \`${ctx.sha}\`), taken from that run's publish job outputs (the digest each leg passed to \`cosign sign\`).`,
    "",
    "| Image | Old digest | New digest |",
    "|---|---|---|",
    ...plan.rows.map((r) => `| \`${r.image}\` | \`${r.from}\` | \`${r.to}\` |`),
    "",
  ];
  if (plan.unpinned.length) {
    lines.push(
      "Published and signed but **not pinned** (a new flavor or mirror image: the bot never makes one runnable). Its first pin is a hand-made, reviewed PR after `cosign verify` (MANUAL-CHECKLIST 6.3, \"A new flavor's first pin\" or \"A new mirror image's first pin\"):",
      "",
      ...plan.unpinned.map((u) => `- \`${u.image}@${u.digest}\``),
      "",
    );
  }
  if (plan.runner.from !== plan.runner.to) lines.push(`actions/runner in the pinned images: ${plan.runner.from} -> ${plan.runner.to} (\`pinnedRunnerVersion\`, the draft's \`runner_version\`).`, "");
  if (plan.rack) lines.push(`\`config/rack.json\` is re-published from the draft: \`rack_config_version\` ${plan.rack.from} -> ${plan.rack.to}. After merging, deploy the broker from main (MANUAL-CHECKLIST 4.4), then \`./setup.sh update\` on every machine.`, "");
  lines.push(
    "**Before merging:** run the `cosign verify` loop in docs/MANUAL-CHECKLIST.md step 6.3 (this PR updates it to the new digests) on WSL with registry access. Every line must say `OK` with this repo's `images.yml@refs/heads/main` as the identity. Any `FAILED`: close this PR, don't merge.",
    "",
    "This PR was opened with the workflow's `GITHUB_TOKEN`, so CI doesn't start on it by itself: push an empty commit to the branch (or close and reopen the PR) so `ci` runs. The bot rewrites this branch when a newer publish has other digests: re-run the loop if the table above changed after you checked it.",
    "",
    "Merging doesn't rebuild the images: the pin files are excluded from images.yml's push paths.",
  );
  return `${lines.join("\n")}\n`;
}

const USAGE = "usage: node config/bump-pins.ts digests --digests <file.json> --run-url <url> --sha <commit> [--body <file.md>]\n       node config/bump-pins.ts files\n";

export async function main(argv: string[], io: { out: (s: string) => void; err: (s: string) => void } = {
  out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s),
}, root: string = REPO): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "files" && rest.length === 0) { io.out(`${Object.values(PIN_FILES).join("\n")}\n`); return 0; }
  if (cmd !== "digests") { io.err(USAGE); return 2; }
  const opt: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]!, v = rest[i + 1];
    if (!["--digests", "--run-url", "--sha", "--body"].includes(k) || v === undefined) { io.err(USAGE); return 2; }
    opt[k] = v;
  }
  if (!opt["--digests"] || !opt["--run-url"] || !opt["--sha"]) { io.err(USAGE); return 2; }
  const refuse = (why: string) => { io.err(`bump-pins: refused: ${why}\n  Nothing was written.\n`); return 1; };
  if (!RUN_URL.test(opt["--run-url"])) return refuse(`--run-url must be a GitHub Actions run URL (got ${JSON.stringify(opt["--run-url"].slice(0, 200))})`);
  if (!SHA.test(opt["--sha"])) return refuse("--sha must be a 40-hex commit SHA");
  let digestsText: string;
  try { digestsText = readFileSync(opt["--digests"], "utf8"); } catch { return refuse(`can't read ${opt["--digests"]}`); }
  const read = (p: string) => readFileSync(join(root, p), "utf8");
  const texts = Object.fromEntries(Object.entries(PIN_FILES).map(([k, p]) => [k, read(p)])) as PinTexts;
  // Only an image with no pin today (a flavor or a mirror) may lack a digest (its leg may fail alone).
  let unpinned: PublishedImage[];
  try { unpinned = parseFlavorContract(texts.flavors).flavors.filter((f) => f.digest === null).map((f) => f.image as PublishedImage); } catch (e) { return refuse((e as Error).message); }
  const cat = catalogPins(texts.catalog);
  if (!cat.ok) return refuse(cat.error);
  unpinned.push(...Object.entries(cat.value).filter(([, d]) => d === null).map(([n]) => n as PublishedImage));
  if (unpinned.includes("sdrr-base")) return refuse("sdrr-base has no digest pinned: pin it by hand first (MANUAL-CHECKLIST 6.3)");
  const digests = parseDigests(digestsText, unpinned);
  if (!digests.ok) return refuse(digests.error);
  const plan = await planBump(texts, { dockerfile: read(INPUT_FILES.dockerfile), wrangler: read(INPUT_FILES.wrangler) }, digests.value);
  if (!plan.ok) return refuse(plan.error);
  if (!plan.value.changed) { io.out("no change\n"); io.err("bump-pins: every pin already matches the published digests.\n"); return 0; }
  // Write only after everything checked out, and only the files that changed.
  for (const [k, p] of Object.entries(PIN_FILES) as Array<[keyof PinTexts, string]>) {
    if (plan.value.texts[k] !== texts[k]) writeFileSync(join(root, p), plan.value.texts[k]);
  }
  const body = prBody(plan.value, { runUrl: opt["--run-url"], sha: opt["--sha"] });
  if (opt["--body"]) writeFileSync(opt["--body"], body);
  io.out("changed\n");
  io.err(plan.value.rows.map((r) => `bump-pins: ${r.image} ${r.from} -> ${r.to}\n`).join(""));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
