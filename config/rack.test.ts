/**
 * config/rack.json is the one rack configuration every runner enforces and
 * the broker compares machines with (@sdrr/shared rack-config.ts), so CI
 * checks it on every change:
 *   - the broker can read it (rackExpectation): a broken file would make
 *     the Worker mint nothing;
 *   - while unpublished (rack_config_version 0) it holds nothing else, the
 *     broker reads it as "no rack config" (mints nothing) and enroll stops;
 *   - once published, the agent accepts it as a whole (the same strict
 *     validator the agent and enroll run), its min_agent_version isn't
 *     newer than the agent in this commit (or no machine could ever be
 *     current), and it passes the publish step's own checks
 *     (config/publish-rack.ts), so a hand-edited file can't skip them: a
 *     public https broker URL, a broker deployable from this commit (no
 *     wrangler.toml placeholders), and settings in step with
 *     images/flavors.json and the mirror catalog, and equal to the draft
 *     (publishedProblems) so the two can never drift apart.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, rackExpectation } from "@sdrr/shared";
import { buildAgentConfig } from "@sdrr/agent";
import { parseFlavorContract } from "@sdrr/mirrors";
import { wranglerPlaceholders } from "../broker/src/config-check.ts";
import { FILES, brokerUrlProblems, draftProblems, publishRack, publishedProblems } from "./publish-rack.ts";

const here = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(join(here, "rack.json"), "utf8");
const raw = JSON.parse(text) as Record<string, unknown>;
const agentVersion = (JSON.parse(readFileSync(join(here, "..", "packages", "agent", "package.json"), "utf8")) as { version: string }).version;

test("config/rack.json: the broker can read it (published or explicitly not yet)", async () => {
  const r = await rackExpectation(raw);
  assert.ok(r.ok, r.ok ? "" : r.error);
});

test("config/rack.json: unpublished holds nothing else; published passes the agent's validator and asks for an agent this commit has", async () => {
  if (raw.rack_config_version === 0) {
    assert.deepEqual(Object.keys(raw).filter((k) => k !== "$comment"), ["rack_config_version"]);
    const r = await buildAgentConfig(text, { slots: 1, lan: { hosts: [], names: [] } });
    assert.ok(!r.ok && /isn't published yet/.test(r.error), "enroll stops on it");
    const b = await rackExpectation(raw);
    assert.ok(b.ok && b.value === null, "the broker reads it as no rack config: it mints nothing");
    return;
  }
  const r = await buildAgentConfig(text, { slots: 1, lan: { hosts: [], names: [] } });
  assert.ok(r.ok, r.ok ? "" : r.error);
  assert.ok(compareVersions(String(raw.min_agent_version), agentVersion) <= 0, `min_agent_version ${String(raw.min_agent_version)} is newer than this commit's agent ${agentVersion}`);
});

test("config/rack.json: published only with a real broker (public https URL, wrangler.toml filled in) and in step with the images and mirrors", () => {
  if (raw.rack_config_version === 0) {
    // Not published: nothing to check here, and nothing may claim otherwise.
    assert.ok(!("broker_url" in raw));
    return;
  }
  assert.deepEqual(brokerUrlProblems(String(raw.broker_url)), [], "broker_url");
  assert.deepEqual(wranglerPlaceholders(readFileSync(FILES.wrangler, "utf8")), [], "a published rack needs a deployable broker");
  const flavors = parseFlavorContract(readFileSync(FILES.flavors, "utf8"));
  assert.deepEqual(draftProblems(raw, { flavors, dockerfile: readFileSync(FILES.dockerfile, "utf8") }), []);
  assert.deepEqual(publishedProblems(raw, JSON.parse(readFileSync(FILES.draft, "utf8"))), [], "the draft is what was published");
});

test("publishedProblems: a published file that drifted from the draft is refused (negative cases)", async () => {
  const draft = JSON.parse(readFileSync(FILES.draft, "utf8")) as Record<string, unknown>;
  const r = await publishRack({
    brokerUrl: "https://rack-broker.saturday-drive.dev", draftText: JSON.stringify(draft), currentText: '{"rack_config_version":0}',
    flavorsText: readFileSync(FILES.flavors, "utf8"), dockerfileText: readFileSync(FILES.dockerfile, "utf8"),
    wranglerText: readFileSync(FILES.wrangler, "utf8").replace(/"REPLACE_WITH_[A-Z0-9_]+"/g, '"1"'),
  });
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  const pub = JSON.parse(r.value.text) as Record<string, unknown>;
  assert.deepEqual(publishedProblems(pub, draft), [], "freshly published = the draft");
  for (const [k, v] of [["job_max_hours", 12], ["runtime", "kata-qemu"], ["limits", { memory: "auto", cpus: "auto", pids: 8192, reserve_gib: 1.5 }]] as const) {
    assert.match(publishedProblems({ ...pub, [k]: v }, draft).join(";"), new RegExp(`${k} differs`), k);
  }
  assert.match(publishedProblems(pub, { ...draft, disk_floor_gib: 20 }).join(";"), /disk_floor_gib differs/);
  assert.match(publishedProblems({ ...pub, extra: 1 }, draft).join(";"), /extra differs/);
});
