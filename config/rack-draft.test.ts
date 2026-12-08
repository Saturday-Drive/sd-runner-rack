/**
 * config/rack.draft.json and the publish step (config/publish-rack.ts).
 *
 * The draft holds every rack setting that can be decided before the broker
 * exists; publishing turns it into config/rack.json in one admin command
 * once the broker URL is known. These tests prove:
 *   - the draft validates with the agent's own loader once a URL is added,
 *     and agrees with images/flavors.json, the mirror catalog and the image;
 *   - the publish step refuses bad broker URLs (http, IP literals,
 *     localhost, .local and other reserved names, placeholders), a broker
 *     that can't have been deployed (wrangler.toml placeholders), and a
 *     draft that drifted (negative cases);
 *   - its output validates and hashes the same on the agent and the broker
 *     side, and is version current + 1;
 *   - no machine or broker code reads the draft (rack.json stays the only
 *     source of rack settings).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { rackConfigHash, rackExpectation } from "@sdrr/shared";
import { buildAgentConfig } from "@sdrr/agent";
import { OUR_IMAGE_DIGESTS, flavorImage, parseFlavorContract } from "@sdrr/mirrors";
import { DRAFT_FIELDS, FILES, brokerUrlProblems, draftProblems, main, publishRack } from "./publish-rack.ts";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..");
const read = (f: string) => readFileSync(f, "utf8");
const draftText = read(FILES.draft);
const draft = JSON.parse(draftText) as Record<string, unknown>;
const flavorsText = read(FILES.flavors);
const dockerfileText = read(FILES.dockerfile);
/** broker/wrangler.toml as the step 4.1 PR leaves it: every placeholder filled. */
const wranglerFilled = read(FILES.wrangler).replace(/"REPLACE_WITH_[A-Z0-9_]+"/g, '"123456"');
/** broker/wrangler.toml as it was before the step 4.1 PR (2026-11-30): a placeholder left, so the broker can't have been deployed. */
const wranglerUnfilled = read(FILES.wrangler).replace(/^GITHUB_APP_ID = "[^"]*"/m, 'GITHUB_APP_ID = "REPLACE_WITH_APP_ID"');
const UNPUBLISHED = '{ "rack_config_version": 0 }\n';
const URL_OK = "https://rack-broker.saturday-drive.dev";
const LOCAL = { slots: 1, lan: { hosts: [], names: [] } };

const publish = (over: Partial<Parameters<typeof publishRack>[0]> = {}) => publishRack({
  brokerUrl: URL_OK, draftText, currentText: UNPUBLISHED, flavorsText, dockerfileText, wranglerText: wranglerFilled, ...over,
});

/**
 * flavors.json and the draft with wp's first pin taken back out (its digest
 * null, its draft line gone): the state the fail-closed test needs, whether
 * or not wp is pinned in this commit.
 */
function withoutWp(): { flavorsText: string; draftText: string } {
  const d = JSON.parse(draftText) as { images: Record<string, string> };
  delete d.images.wp;
  const f = JSON.parse(flavorsText) as { flavors: Array<{ name: string; digest: string | null }> };
  for (const x of f.flavors) if (x.name === "wp") x.digest = null;
  return { flavorsText: JSON.stringify(f), draftText: JSON.stringify(d) };
}

test("draft: every field but broker_url and rack_config_version, and nothing a machine decides", () => {
  assert.deepEqual(Object.keys(draft), [...DRAFT_FIELDS]);
  for (const k of ["broker_url", "rack_config_version", "slots", "lan", "machine_id", "machine_public_key"]) assert.ok(!(k in draft), k);
  assert.equal(draft.runtime, "gvisor", "v1 default until the M2 decision rule says otherwise; never runc");
  assert.equal(draft.runner_deadline, null, "2.338.2 is the newest actions/runner release: no deadline yet");
  assert.deepEqual((draft.network as { resolvers: string[] }).resolvers, ["9.9.9.9", "1.1.1.2"]);
});

test("draft: agrees with images/flavors.json (digests, runner), the mirror catalog and the base image", () => {
  const flavors = parseFlavorContract(flavorsText);
  assert.deepEqual(draftProblems(draft, { flavors, dockerfile: dockerfileText }), []);
  for (const f of flavors.flavors.filter((x) => x.digest !== null)) {
    assert.match(f.digest ?? "", /^sha256:[0-9a-f]{64}$/, f.name);
    assert.equal((draft.images as Record<string, string>)[f.name], `ghcr.io/saturday-drive/${f.image}@${f.digest}`);
  }
  // The draft runs exactly the pinned flavors, in flavors.json order; a
  // flavor still waiting for its first, hand-made pin PR (MANUAL-CHECKLIST
  // 6.3) isn't in it at all. base, node and php were pinned first; which
  // others are pinned moves with those PRs, so it is read, not hard-coded.
  const pinned = flavors.flavors.filter((x) => x.digest !== null).map((x) => x.name);
  for (const n of ["base", "node", "php"] as const) assert.ok(pinned.includes(n), `${n} is pinned`);
  assert.deepEqual(Object.keys(draft.images as object), pinned);
});

test("draft: a flavor without a digest is not runnable anywhere (fail closed)", async () => {
  // The repo as it was before wp's first, hand-made pin PR (MANUAL-CHECKLIST
  // 6.3): wp's digest null in flavors.json and no wp in the draft.
  const { flavorsText: unpinnedFlavors, draftText: unpinnedDraft } = withoutWp();
  const flavors = parseFlavorContract(unpinnedFlavors);
  assert.equal(flavors.flavors.find((f) => f.name === "wp")?.digest, null);
  assert.throws(() => flavorImage(flavors, "wp"), /no pinned digest/);
  // The published file a machine would get carries no wp image, so the agent
  // never pulls it, never advertises img-wp, and refuses an img-wp job.
  const r = await publish({ flavorsText: unpinnedFlavors, draftText: unpinnedDraft });
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  const agent = await buildAgentConfig(r.value.text, LOCAL);
  assert.ok(agent.ok, agent.ok ? "" : agent.error);
  if (agent.ok) assert.equal((agent.value.config.images as Record<string, string | undefined>).wp, undefined);
  // And the agent's own validator refuses a wp image that isn't a digest ref.
  const raw = JSON.parse(r.value.text) as { images: Record<string, string> };
  for (const bad of ["ghcr.io/saturday-drive/sdrr-wp:latest", "ghcr.io/saturday-drive/sdrr-wp"]) {
    raw.images.wp = bad;
    const a = await buildAgentConfig(JSON.stringify(raw), LOCAL);
    assert.ok(!a.ok, `agent accepted images.wp = ${bad}`);
  }
});

test("draftProblems: drift from flavors.json, the catalog or the image is refused (negative cases)", () => {
  const flavors = parseFlavorContract(flavorsText);
  const o = { flavors, dockerfile: dockerfileText };
  const cases: Array<[string, Record<string, unknown>, RegExp, typeof o?]> = [
    ["an old digest", { ...draft, images: { ...(draft.images as object), base: `ghcr.io/saturday-drive/sdrr-base@sha256:${"0".repeat(64)}` } }, /images must be exactly/],
    ["a flavor missing", { ...draft, images: { base: (draft.images as Record<string, string>).base } }, /images must be exactly/],
    ["a tag, not a digest", { ...draft, images: { ...(draft.images as object), node: "ghcr.io/saturday-drive/sdrr-node:latest" } }, /images must be exactly/],
    ["another runner", { ...draft, runner_version: "2.337.0" }, /runner_version must be 2\.338\.2/],
    ["another subnet", { ...draft, network: { ...(draft.network as object), svc_subnet: "10.214.0.0/24" } }, /network\.svc_subnet/],
    ["a mirror the catalog doesn't run", { ...draft, mirrors: [...(draft.mirrors as object[]), { name: "apt", ip: "10.213.21.12", ports: [{ proto: "tcp", port: 3142 }], upstreams: ["archive.ubuntu.com"] }] }, /mirrors must be exactly/],
    ["a running mirror left out", { ...draft, mirrors: (draft.mirrors as object[]).slice(1) }, /mirrors must be exactly/],
    ["an extra port", { ...draft, mirrors: (draft.mirrors as Array<Record<string, unknown>>).map((m) => (m.name === "npm" ? { ...m, ports: [...(m.ports as object[]), { proto: "tcp", port: 22 }] } : m)) }, /mirrors must be exactly/],
    ["a Node the image doesn't have", { ...draft, probe_node: "/usr/local/bin/node" }, /probe_node/],
    ["an unpinned flavor in flavors.json the draft still runs", draft, /images\.php: images\/flavors\.json has no digest for php yet/, { ...o, flavors: { ...flavors, flavors: flavors.flavors.map((f) => (f.name === "php" ? { ...f, digest: null } : f)) } }],
    ["the draft runs the unpinned wp", { ...draft, images: { ...(draft.images as object), wp: `ghcr.io/saturday-drive/sdrr-wp@sha256:${"e".repeat(64)}` } }, /images\.wp: images\/flavors\.json has no digest for wp yet/, { ...o, flavors: { ...flavors, flavors: flavors.flavors.map((f) => (f.name === "wp" ? { ...f, digest: null } : f)) } }],
    ["no digest for base", { ...draft, images: {} }, /no digest for base/, { ...o, flavors: { ...flavors, flavors: flavors.flavors.map((f) => (f.name === "base" ? { ...f, digest: null } : f)) } }],
    ["a pinned wp the draft leaves out", { ...draft, images: Object.fromEntries(Object.entries(draft.images as Record<string, string>).filter(([k]) => k !== "wp")) }, /images must be exactly/, { ...o, flavors: { ...flavors, flavors: flavors.flavors.map((f) => (f.name === "wp" ? { ...f, digest: `sha256:${"e".repeat(64)}` } : f)) } }],
  ];
  for (const [name, rack, want, ctx] of cases) {
    const p = draftProblems(rack, ctx ?? o);
    assert.ok(p.some((x) => want.test(x)), `${name}: ${JSON.stringify(p)}`);
  }
});

test("draftProblems: a runner pin PR (runnerVersion moves, digests don't) leaves the draft valid; jumping ahead is refused", () => {
  const flavors = parseFlavorContract(flavorsText);
  // What images/update-runner.sh apply does: only runnerVersion (and the Dockerfile) move.
  const bumped = { ...flavors, runnerVersion: "2.339.0" };
  const o = { flavors: bumped, dockerfile: dockerfileText };
  assert.deepEqual(draftProblems(draft, o), [], "the draft keeps the runner the pinned images really contain");
  // The draft must not claim the new runner before the digest-pins PR moves the images.
  const ahead = draftProblems({ ...draft, runner_version: "2.339.0" }, o);
  assert.ok(ahead.some((x) => /runner_version must be 2\.338\.2 .*pinnedRunnerVersion/.test(x)), JSON.stringify(ahead));
});

test("publish: the result validates with the agent's loader and the broker's reader, with one hash, version 0 -> 1", async () => {
  const r = await publish();
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  assert.equal(r.value.version, 1);
  const raw = JSON.parse(r.value.text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).slice(0, 4), ["$comment", "rack_config_version", "min_agent_version", "broker_url"]);
  assert.equal(raw.broker_url, URL_OK);
  // Every draft field carried over unchanged.
  for (const k of DRAFT_FIELDS.filter((x) => x !== "$comment")) assert.deepEqual(raw[k], draft[k], k);
  const agent = await buildAgentConfig(r.value.text, LOCAL);
  assert.ok(agent.ok, agent.ok ? "" : agent.error);
  const broker = await rackExpectation(raw);
  assert.ok(broker.ok && broker.value);
  if (!agent.ok || !broker.ok || !broker.value) return;
  assert.equal(agent.value.rack.hash, broker.value.hash);
  assert.equal(broker.value.hash, r.value.hash);
  assert.equal(await rackConfigHash(JSON.parse(r.value.text)), r.value.hash, "the shared hash function, once more");
  assert.equal(agent.value.rack.version, 1);
  assert.equal(agent.value.config.runtime, "gvisor");
  // Published again from a published file: version + 1, a different hash.
  const again = await publish({ currentText: r.value.text });
  assert.ok(again.ok && again.value.version === 2 && again.value.hash !== r.value.hash);
});

test("publish: bad broker URLs are refused (negative cases)", async () => {
  const bad: Array<[string, RegExp]> = [
    ["http://rack-broker.saturday-drive.dev", /must be https/],
    ["https://10.0.0.5", /not an IP address/],
    ["https://192.168.1.20", /not an IP address/],
    ["https://8.8.8.8", /not an IP address/],
    ["https://[::1]", /not an IP address/],
    ["https://0x7f000001", /not an IP address/],
    ["https://localhost", /two labels|reserved/],
    ["https://broker.localhost", /\.localhost is a local or reserved name/],
    ["https://s5.local", /\.local is a local or reserved name/],
    ["https://broker.internal", /\.internal/],
    ["https://broker.lan", /\.lan/],
    ["https://broker.home.arpa", /\.home\.arpa|\.arpa/],
    ["https://broker.test", /\.test/],
    ["https://broker.example.org", /example domain/],
    ["https://REPLACE_WITH_BROKER_HOST", /placeholder/],
    ["https://<the broker's host>", /placeholder/],
    ["https://your-broker.example.com", /placeholder/],
    ["https://sdrr-broker.someone.workers.dev", /workers\.dev/],
    ["https://192-168-1-10.nip.io", /nip\.io names resolve to a LAN/],
    ["https://10.0.0.5.sslip.io", /sslip\.io/],
    ["https://myhost.tail1234.ts.net", /ts\.net/],
    ["https://localtest.me", /localtest\.me/],
    ["https://broker.lvh.me", /lvh\.me/],
    ["https://rack-broker.saturday-drive.dev:8443", /port/],
    ["https://rack-broker.saturday-drive.dev/api", /bare origin/],
    ["https://rack-broker.saturday-drive.dev?x=1", /bare origin/],
    ["https://user:pw@rack-broker.saturday-drive.dev", /credentials/],
    ["https://Rack-Broker.Saturday-Drive.dev", /write it exactly as https:\/\/rack-broker\.saturday-drive\.dev/],
    ["https://broker.123", /not a URL|top-level label/],
    ["https://broker.c0m", /top-level label/],
    ["https://-bad-.saturday-drive.dev", /invalid host name/],
    ["rack-broker.saturday-drive.dev", /not a URL/],
    ["", /not a URL/],
  ];
  for (const [url, want] of bad) {
    const p = brokerUrlProblems(url);
    assert.ok(p.some((x) => want.test(x)), `${url}: ${JSON.stringify(p)}`);
    const r = await publish({ brokerUrl: url });
    assert.ok(!r.ok, `${url} was published`);
  }
  for (const url of [URL_OK, `${URL_OK}/`, "https://sdrr-broker.saturdaydrive.com"]) assert.deepEqual(brokerUrlProblems(url), [], url);
  // The broker's real custom domain (wrangler.toml routes) is a URL this command publishes:
  // checked here so a route change that the publish step would refuse fails CI first.
  const route = /pattern = "([^"]+)", custom_domain = true/.exec(read(FILES.wrangler))?.[1];
  assert.equal(route, "runners-broker.ninjaforms.com");
  assert.deepEqual(brokerUrlProblems(`https://${route}`), [], "the custom domain publishes as broker_url");
  // A trailing slash is accepted but written the agent's way (no slash).
  const slash = await publish({ brokerUrl: `${URL_OK}/` });
  assert.ok(slash.ok && (JSON.parse(slash.value.text) as { broker_url: string }).broker_url === URL_OK);
});

test("publish: refuses while wrangler.toml has placeholders, or a draft that drifted or holds what it mustn't (negative cases)", async () => {
  assert.ok((await publish({ wranglerText: read(FILES.wrangler) })).ok, "the committed wrangler.toml is filled in (step 4.1): it doesn't block publishing");
  const cases: Array<[string, Partial<Parameters<typeof publishRack>[0]>, RegExp]> = [
    ["an unfilled wrangler.toml (broker not deployable)", { wranglerText: wranglerUnfilled }, /wrangler\.toml still has placeholders/],
    ["a broker_url in the draft", { draftText: JSON.stringify({ ...draft, broker_url: URL_OK }) }, /may not hold broker_url/],
    ["a version in the draft", { draftText: JSON.stringify({ ...draft, rack_config_version: 5 }) }, /may not hold rack_config_version/],
    ["a machine value in the draft", { draftText: JSON.stringify({ ...draft, slots: 2 }) }, /may not hold slots/],
    ["a field missing", { draftText: JSON.stringify({ ...draft, limits: undefined }) }, /lacks limits/],
    ["plain runc", { draftText: JSON.stringify({ ...draft, runtime: "runc" }) }, /agent refuses.*runtime/],
    ["another resolver (rule 4)", { draftText: JSON.stringify({ ...draft, network: { ...(draft.network as object), resolvers: ["8.8.8.8"] } }) }, /agent refuses.*resolvers/],
    ["drift from flavors.json", { draftText: JSON.stringify({ ...draft, runner_version: "2.337.0" }) }, /runner_version must be/],
    ["broken draft JSON", { draftText: "{" }, /rack\.draft\.json: invalid JSON/],
    ["broken rack.json", { currentText: "nope" }, /rack\.json: invalid JSON/],
    ["rack.json without a version", { currentText: "{}" }, /no valid rack_config_version/],
  ];
  for (const [name, over, want] of cases) {
    const r = await publish(over);
    assert.ok(!r.ok && want.test(r.error), `${name}: ${r.ok ? "published" : r.error}`);
  }
});

test("publish CLI: writes nothing on a refusal (exit 1), usage is exit 2; an unfilled wrangler.toml refuses", async () => {
  // --out to a scratch file: even if a refusal regressed, the real config/rack.json is never written.
  const dir = mkdtempSync(join(tmpdir(), "sdrr-publish-cli-"));
  const out = join(dir, "rack.json");
  const run = (...a: string[]) => spawnSync(process.execPath, [join(here, "publish-rack.ts"), ...a, "--out", out], { encoding: "utf8", cwd: REPO });
  const before = read(FILES.rack);
  try {
    for (const url of ["http://x.saturday-drive.dev", "https://127.0.0.1", "https://s5.local", "https://REPLACE_WITH_BROKER"]) {
      const r = run("--broker-url", url);
      assert.equal(r.status, 1, `${url}: ${r.stderr}`);
      assert.match(r.stderr, /refused: .*Nothing was written/s);
    }
    // A good URL, but a wrangler.toml that still has a placeholder (as before step 4.1): refused
    // too. The committed file is filled in since 2026-11-30, so this runs on an unfilled copy.
    const unfilled = join(dir, "wrangler.toml");
    writeFileSync(unfilled, wranglerUnfilled);
    const err: string[] = [];
    const rackCopy = join(dir, "rack.copy.json");
    copyFileSync(FILES.rack, rackCopy);
    const rc = await main(["--broker-url", URL_OK], { out: () => {}, err: (s: string) => { err.push(s); } }, { ...FILES, wrangler: unfilled, rack: rackCopy });
    assert.equal(rc, 1, err.join(""));
    assert.match(err.join(""), /wrangler\.toml still has placeholders \(GITHUB_APP_ID\)/);
    assert.equal(read(rackCopy), before, "the refusal wrote nothing");
    assert.equal(run().status, 2);
    assert.equal(run("--broker-url").status, 2);
    assert.equal(run("--broker-url", URL_OK, "--frob").status, 2);
    assert.ok(!existsSync(out), "nothing written");
    assert.equal(read(FILES.rack), before, "config/rack.json untouched");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("publish CLI: on a deployable tree it writes version 1 and prints the hash both sides compute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-publish-"));
  try {
    const files = { ...FILES, rack: join(dir, "rack.json"), wrangler: join(dir, "wrangler.toml") };
    // The first publish, from version 0 (the committed file is published since 2026-11-30).
    writeFileSync(files.rack, UNPUBLISHED);
    writeFileSync(files.wrangler, wranglerFilled);
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => { out.push(s); }, err: (s: string) => { err.push(s); } };
    assert.equal(await main(["--broker-url", URL_OK, "--dry-run"], io, files), 0, err.join(""));
    assert.equal(read(files.rack), UNPUBLISHED, "--dry-run writes nothing");
    assert.equal(await main([`--broker-url=${URL_OK}`], io, files), 0, err.join(""));
    const text = read(files.rack);
    assert.equal(text, out[0], "the dry run printed exactly what was then written");
    const hash = (await rackExpectation(JSON.parse(text))).ok ? await rackConfigHash(JSON.parse(text)) : "";
    assert.match(err.join(""), new RegExp(`rack_config_version 1\\.[\\s\\S]*rack config hash ${hash}`));
    assert.doesNotMatch(err.join(""), /group_id is still null/, "the committed runner-group.json records group 10: no paused note");
    // With group_id null (a copy), it says the rack stays paused until the group id lands.
    const unsetGroup = join(dir, "runner-group.json");
    writeFileSync(unsetGroup, JSON.stringify({ ...JSON.parse(read(FILES.runnerGroup)), group_id: null }));
    const err2: string[] = [];
    assert.equal(await main([`--broker-url=${URL_OK}`, "--dry-run"], { out: () => {}, err: (s: string) => { err2.push(s); } }, { ...files, runnerGroup: unsetGroup }), 0, err2.join(""));
    assert.match(err2.join(""), /group_id is still null/, "says the rack stays paused until the group id lands");
    const agent = await buildAgentConfig(text, LOCAL);
    assert.ok(agent.ok && agent.value.rack.hash === hash);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("MANUAL-CHECKLIST 6.3's cosign verify loop names exactly the pinned digests (an unpinned flavor has no line yet) (no stale doc after a bump)", () => {
  const doc = read(join(REPO, "docs", "MANUAL-CHECKLIST.md"));
  const loop = /for ref in \\\n([\s\S]*?); do\n  cosign verify/.exec(doc);
  assert.ok(loop, "the loop is there");
  const inDoc = [...loop![1]!.matchAll(/(sdrr-[a-z0-9-]+)@(sha256:[0-9a-f]{64})/g)].map((m) => `${m[1]}@${m[2]}`).sort();
  const flavors = parseFlavorContract(flavorsText);
  const pinned = [
    ...flavors.flavors.filter((f) => f.digest !== null).map((f) => `${f.image}@${f.digest}`),
    ...Object.entries(OUR_IMAGE_DIGESTS).filter(([, d]) => d !== null).map(([n, d]) => `${n}@${d}`),
  ].sort();
  assert.deepEqual(inDoc, pinned);
  // The digest table above the loop names the same pins, one row each (a hand pin must add both).
  const table = [...doc.matchAll(/^\| `(sdrr-[a-z0-9-]+)` \| `(sha256:[0-9a-f]{64})` \|$/gm)].map((m) => `${m[1]}@${m[2]}`).sort();
  assert.deepEqual(table, pinned, "the 6.3 digest table");
  assert.match(doc, /--certificate-identity 'https:\/\/github\.com\/Saturday-Drive\/sd-runner-rack\/\.github\/workflows\/images\.yml@refs\/heads\/main'/);
  assert.match(doc, /--certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com/);
});

test("one rack configuration: nothing but the publish step reads the draft", () => {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      if (e === "node_modules" || e === ".git" || e === ".claude") continue;
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|sh|json|toml|yml)$/.test(e) && read(p).includes("rack.draft.json")) hits.push(relative(REPO, p));
    }
  };
  for (const d of ["packages", "broker", "test", "images", "actions", ".github"]) walk(join(REPO, d));
  for (const f of ["setup.sh"]) if (read(join(REPO, f)).includes("rack.draft.json")) hits.push(f);
  // The digest-pins PR writer only lists the draft as a file it may commit
  // (config/bump-pins.ts rewrites it); it never reads a setting from it.
  const PIN_PR = ["images/open-pin-pr.sh", "images/test-open-pin-pr.sh"];
  for (const f of PIN_PR) assert.ok(!/(?:^|[;&|(]\s*)\s*(?:jq|node|cat|source|\.)\s[^\n]*rack\.draft\.json/m.test(read(join(REPO, f))), `${f} reads the draft`);
  assert.deepEqual(hits.filter((h) => !PIN_PR.includes(h)), [], "the agent, CLI, broker, images and setup.sh never read config/rack.draft.json");
});
