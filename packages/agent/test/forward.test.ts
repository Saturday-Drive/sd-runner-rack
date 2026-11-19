/**
 * The foreign-forward drop decision (forward.ts): the drop is left out ONLY
 * when the manifest recorded ip_forward "1" before enroll AND another
 * IPv4 forward base chain has policy drop right now. Every other case,
 * unreadable inputs included, keeps the drop (fail closed).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { decideForwardDrop, otherForwardDropChains, rulesetSpecNow } from "../src/forward.ts";
import { parseAgentConfig } from "../src/config.ts";
import { BASE_IMAGE, DOCKER_FORWARD_DROP, nftChains } from "./fakehost.ts";
import { fakeExec, manifestWith } from "./helpers.ts";


/** An Exec whose `nft -j list chains` answers `chains` (or fails). */
const nftExec = (chains: string | { fail: true }) => fakeExec((c) => {
  if (c.cmd === "nft" && c.args.join(" ") === "-j list chains") return typeof chains === "string" ? { stdout: chains } : { code: 1, stderr: "Error: Operation not permitted" };
  return { code: 127, stderr: "unexpected" };
});

test("otherForwardDropChains: only another IPv4 forward filter base chain with policy drop counts", () => {
  assert.deepEqual(otherForwardDropChains(nftChains([DOCKER_FORWARD_DROP])), ["ip filter FORWARD"]);
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, family: "inet", table: "firewalld", name: "filter_FORWARD" }])), ["inet firewalld filter_FORWARD"]);
  // Negative cases: none of these refuse foreign IPv4 forwarding.
  assert.deepEqual(otherForwardDropChains(nftChains()), [], "only our own tables");
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, policy: "accept" }])), [], "policy accept");
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, family: "ip6" }])), [], "IPv6 only");
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, family: "bridge" }])), [], "bridged frames, not routed");
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, hook: "input" }])), [], "another hook");
  assert.deepEqual(otherForwardDropChains(nftChains([{ family: "ip", table: "filter", name: "DOCKER", handle: 9 }])), [], "a regular chain has no policy");
  assert.deepEqual(otherForwardDropChains(nftChains([{ ...DOCKER_FORWARD_DROP, family: "inet", table: "sdrr" }])), [], "our own table never counts");
  // Unreadable: null (the caller keeps the drop).
  for (const bad of ["", "not json", "{}", '{"nftables":{}}', "null"]) assert.equal(otherForwardDropChains(bad), null, JSON.stringify(bad));
});

test("decideForwardDrop: '1' + a Docker FORWARD drop policy leaves the drop out; everything else keeps it (fail closed)", async () => {
  const docker = nftChains([DOCKER_FORWARD_DROP]);
  // The one case without the drop.
  const off = await decideForwardDrop(nftExec(docker), () => manifestWith("1"));
  assert.equal(off.drop, false);
  assert.match(off.reason, /ip filter FORWARD drops forwarded traffic by default/);
  // "1" but nothing else drops forwarding (system Docker uninstalled after enroll).
  const gone = await decideForwardDrop(nftExec(nftChains()), () => manifestWith("1"));
  assert.equal(gone.drop, true);
  assert.match(gone.reason, /no other firewall drops forwarded traffic/);
  // "0": enroll turned forwarding on, whatever else is loaded.
  assert.equal((await decideForwardDrop(nftExec(docker), () => manifestWith("0"))).drop, true);
  // No manifest, a corrupt one, a record that isn't exactly "1".
  assert.equal((await decideForwardDrop(nftExec(docker), () => null)).drop, true);
  const corrupt = await decideForwardDrop(nftExec(docker), () => { throw new Error("not an sdrr install manifest"); });
  assert.equal(corrupt.drop, true);
  assert.match(corrupt.reason, /can't read the install manifest.*forwards only rack traffic/);
  assert.equal((await decideForwardDrop(nftExec(docker), () => manifestWith("1 "))).drop, true);
  // An unreadable ruleset: nft fails, prints garbage, or Exec throws.
  assert.equal((await decideForwardDrop(nftExec({ fail: true }), () => manifestWith("1"))).drop, true);
  assert.equal((await decideForwardDrop(nftExec("garbage"), () => manifestWith("1"))).drop, true);
  const throwing = { run: async () => { throw new Error("spawn nft ENOENT"); } };
  assert.equal((await decideForwardDrop(throwing, () => manifestWith("1"))).drop, true);
  // The ruleset is only read when the record could allow leaving the drop out.
  const e = nftExec(docker);
  await decideForwardDrop(e, () => manifestWith("0"));
  assert.equal(e.calls.length, 0);
});

test("rulesetSpecNow: the config's networks plus the decision, from the manifest file", async () => {
  const cfg = parseAgentConfig(JSON.stringify({
    broker_url: "https://broker.example.org", slots: 1, runtime: "gvisor", images: { base: BASE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [] },
    mirrors: [], lan: { hosts: [], names: [] }, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 },
    disk_floor_gib: 10, job_max_hours: 6,
  }));
  assert.ok(cfg.ok);
  if (!cfg.ok) return;
  const seen: string[] = [];
  const r = await rulesetSpecNow(cfg.value, nftExec(nftChains([DOCKER_FORWARD_DROP])), "/m.json", (p) => { seen.push(p); return manifestWith("1"); });
  assert.deepEqual(seen, ["/m.json"]);
  assert.equal(r.spec.dropForeignForward, false);
  assert.equal(r.spec.jobSubnet, "10.213.0.0/24");
  assert.equal((await rulesetSpecNow(cfg.value, nftExec(nftChains()), "/m.json", () => manifestWith("1"))).spec.dropForeignForward, true);
});
