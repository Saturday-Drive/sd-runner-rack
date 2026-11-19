import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_IPV4 } from "@sdrr/shared";
import {
  AGENT_ENFORCED_QUOTAS, DEFAULT_NETWORK, JOB_ENV, inSubnet, ipToInt, mirrorCatalog, mirrorEndpoints, mirrorHost,
  jobEnvOverrides, networkProblems, notRunnable, parseCidr, runnable, type MirrorSpec, type NetworkPlan,
} from "../src/index.ts";

test("network: the default plan is valid", () => {
  assert.deepEqual(networkProblems(DEFAULT_NETWORK), []);
});

test("network: CIDR and address parsing refuse bad input", () => {
  assert.equal(ipToInt("10.213.21.1"), 0x0ad51501);
  assert.throws(() => ipToInt("10.213.21.256"));
  assert.throws(() => ipToInt("10.213.21"));
  assert.throws(() => parseCidr("10.213.21.1/24"), /host bits/);
  assert.throws(() => parseCidr("10.213.21.0/33"), /bad CIDR/);
  assert.throws(() => parseCidr("10.213.21.0"), /bad CIDR/);
  assert.equal(inSubnet("10.213.21.200", "10.213.21.0/24"), true);
  assert.equal(inSubnet("10.213.22.1", "10.213.21.0/24"), false);
});

test("network: every broken plan is caught (negative cases)", () => {
  const plan = (over: Partial<NetworkPlan>, ips: Partial<NetworkPlan["ips"]> = {}): NetworkPlan =>
    ({ ...DEFAULT_NETWORK, ...over, ips: { ...DEFAULT_NETWORK.ips, ...ips } });
  const cases: Array<[NetworkPlan, RegExp]> = [
    [plan({ jobSubnet: "10.213.21.0/25" }), /overlaps/],
    [plan({ jobSubnet: "10.213.0.0/16" }), /overlaps/],
    [plan({}, { npm: "10.213.22.10" }), /outside/],
    [plan({}, { pypi: "10.213.21.1" }), /gateway/],
    [plan({}, { pypi: "10.213.21.255" }), /broadcast/],
    [plan({}, { apt: "10.213.21.10" }), /share/],
    [plan({ dnsIp: "10.213.21.54" }), /must equal ips.dns/],
    [plan({ serviceSubnet: "nonsense" }), /bad CIDR/],
  ];
  for (const [p, want] of cases) {
    const problems = networkProblems(p);
    assert.ok(problems.some((x) => want.test(x)), `${want} in ${JSON.stringify(problems)}`);
  }
});

test("network: both subnets are inside lan-deny's blocked ranges (jobs can't reach them except by rule)", () => {
  const blocked = (cidr: string) => BLOCKED_IPV4.some((r) => inSubnet(cidr.split("/")[0]!, r));
  assert.ok(blocked(DEFAULT_NETWORK.jobSubnet));
  assert.ok(blocked(DEFAULT_NETWORK.serviceSubnet));
});

test("network: prefixes outside /16../28 are refused", () => {
  assert.ok(networkProblems({ ...DEFAULT_NETWORK, jobSubnet: "10.0.0.0/8" }).some((p) => /\/8 must be between/.test(p)));
  assert.ok(networkProblems({ ...DEFAULT_NETWORK, jobSubnet: "10.213.20.0/30" }).some((p) => /\/30 must be between/.test(p)));
  assert.deepEqual(parseCidr("224.0.0.0/4"), [0xe0000000, 4]);
  assert.throws(() => parseCidr("1.2.3.0/x"), /bad CIDR/);
});

test("catalog: names, ports and upstreams are exactly what M4's rules allow", () => {
  const e = mirrorEndpoints();
  const byName = Object.fromEntries(e.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(byName).sort(), ["apt", "cache", "dns", "npm", "pypi"]);
  assert.deepEqual(byName.dns!.ports, [{ port: 53, proto: "udp" }, { port: 53, proto: "tcp" }]);
  assert.deepEqual(byName.npm!.ports, [{ port: 4873, proto: "tcp" }]);
  assert.deepEqual(byName.pypi!.ports, [{ port: 5000, proto: "tcp" }]);
  assert.deepEqual(byName.apt!.ports, [{ port: 3142, proto: "tcp" }]);
  assert.deepEqual(byName.cache!.ports, [{ port: 8088, proto: "tcp" }]);
  // C3: fixed public upstreams only, never a private or LAN address.
  assert.deepEqual(byName.dns!.upstreams, [{ host: "9.9.9.9", port: 853 }, { host: "1.1.1.2", port: 853 }]);
  assert.deepEqual(byName.npm!.upstreams, [{ host: "registry.npmjs.org", port: 443 }]);
  assert.deepEqual(byName.pypi!.upstreams.map((u) => u.host), ["pypi.org", "files.pythonhosted.org"]);
  for (const m of e) {
    for (const u of m.upstreams) {
      if (/^\d+\.\d+\.\d+\.\d+$/.test(u.host)) {
        assert.ok(!BLOCKED_IPV4.some((r) => inSubnet(u.host, r)), `${m.name} upstream ${u.host} is in a blocked range`);
      }
    }
  }
  assert.equal(byName.dns!.host, null);
  assert.equal(byName.npm!.host, "npm.mirror.sdrr.internal");
  // Which run by default: apt (no root in jobs) and the cache mirror (spike)
  // are off; npm is on (the agent enforces its quota).
  assert.deepEqual(e.filter((x) => x.enabled).map((x) => x.name).sort(), ["dns", "npm", "pypi"]);
});

test("catalog: every mirror runs as a numeric non-root uid outside the host account range", () => {
  for (const m of mirrorCatalog()) {
    const [uid, gid] = m.user.split(":").map(Number);
    assert.ok(Number.isInteger(uid) && uid! > 0, `${m.name} uid`);
    assert.ok(Number.isInteger(gid) && gid! > 0, `${m.name} gid`);
    // Above Ubuntu's UID_MAX (60000), like the jobs (61000) and runner (61001).
    assert.ok(uid! > 60000, `${m.name} uid ${uid} could be a host account`);
    assert.ok(gid! > 60000, `${m.name} gid ${gid} could be a host group`);
  }
});

test("catalog: unpublished or disabled mirrors can't run (fail closed)", () => {
  const all = Object.fromEntries(mirrorCatalog().map((m) => [m.name, m]));
  assert.equal(notRunnable(all.pypi!), null);
  // npm is on by default now (its quota is the agent's), but its image isn't published yet.
  assert.match(notRunnable(all.npm!) ?? "", /no pinned digest/);
  assert.match(notRunnable(all.dns!) ?? "", /no pinned digest/); // our own image, not published yet
  assert.match(notRunnable(all.apt!) ?? "", /can't apt-get install/);
  assert.match(notRunnable(all.cache!) ?? "", /spike/);
  assert.throws(() => runnable(all.dns!), /no pinned digest/);
  assert.throws(() => runnable({ ...all.npm!, image: { ...all.npm!.image, digest: "sha256:abc" } }, true), /no pinned digest/);
  assert.equal(runnable({ ...all.dns!, image: { ...all.dns!.image, digest: "sha256:" + "a".repeat(64) } }).name, "dns");
});

test("catalog: an \"agent\"-eviction mirror is enabled by default only when the agent enforces its quota", () => {
  for (const m of mirrorCatalog()) {
    if (m.eviction === "agent" && !AGENT_ENFORCED_QUOTAS.has(m.name)) {
      assert.equal(m.enabledByDefault, false, `${m.name}: eviction "agent" (unenforced quota) must be off by default`);
      assert.ok(m.disabledReason, `${m.name} says why it's off`);
    }
  }
  // Only npm is declared agent-enforced (the agent's tests prove the watchdog covers it).
  assert.deepEqual([...AGENT_ENFORCED_QUOTAS], ["npm"]);
  const all = Object.fromEntries(mirrorCatalog().map((m) => [m.name, m]));
  assert.equal(all.npm!.eviction, "agent");
  assert.equal(all.npm!.enabledByDefault, true);
  assert.equal(all.cache!.eviction, "agent");
  assert.equal(all.cache!.enabledByDefault, false);
});

test("catalog guard: an unenforced quota marked enabled by default can't run, even when asked (negative cases)", () => {
  const all = Object.fromEntries(mirrorCatalog().map((m) => [m.name, m]));
  const pin = (m: MirrorSpec): MirrorSpec => ({ ...m, image: { ...m.image, digest: "sha256:" + "b".repeat(64) } });
  // The cache mirror (agent eviction, NOT agent-enforced) flipped on by default is refused, whatever enabled says.
  const flipped: MirrorSpec = { ...pin(all.cache!), enabledByDefault: true };
  assert.match(notRunnable(flipped) ?? "", /must not be enabled by default/);
  assert.match(notRunnable(flipped, true) ?? "", /must not be enabled by default/);
  assert.throws(() => runnable(flipped, true), /must not be enabled by default/);
  // So is npm under another name (the declaration is per mirror name, not per eviction kind).
  assert.match(notRunnable({ ...pin(all.npm!), name: "apt" }) ?? "", /must not be enabled by default/);
  // With software eviction, the same entry would be fine.
  assert.equal(notRunnable({ ...flipped, eviction: "lru" }), null);
  // Off by default, it runs only when explicitly turned on.
  assert.match(notRunnable(pin(all.cache!)) ?? "", /spike/);
  assert.equal(notRunnable(pin(all.cache!), true), null);
  // npm, agent-enforced: on by default once pinned.
  assert.equal(notRunnable(pin(all.npm!)), null);
});

test("job env overrides: a mirror that isn't running sends the package manager to its public upstream", () => {
  const cat = mirrorCatalog();
  // Default: npm off, pypi pinned and on.
  const env = jobEnvOverrides(cat);
  for (const k of ["NPM_CONFIG_REGISTRY", "YARN_REGISTRY", "YARN_NPM_REGISTRY_SERVER", "COREPACK_NPM_REGISTRY"]) {
    assert.equal(env[k], "https://registry.npmjs.org/", k);
    assert.ok(k in JOB_ENV, `${k} overrides a baked value`);
  }
  assert.equal(env.PIP_INDEX_URL, undefined, "pypi runs: keep the mirror");
  // Nothing running: both go upstream over TLS, and no host is exempt from TLS checks.
  const none = jobEnvOverrides(cat, () => false);
  assert.equal(none.PIP_INDEX_URL, "https://pypi.org/simple/");
  assert.equal(none.PIP_TRUSTED_HOST, "");
  // Everything running: no overrides.
  assert.deepEqual(jobEnvOverrides(cat, () => true), {});
  // Overrides go only to the fixed public upstreams the catalog lists.
  const upstreamHosts = new Set(cat.flatMap((m) => m.upstreams.map((u) => u.host)));
  for (const v of Object.values(none).filter(Boolean)) assert.ok(upstreamHosts.has(new URL(v).hostname), v);
});

test("catalog: pinned third-party images are by digest", () => {
  for (const m of mirrorCatalog()) {
    if (m.image.digest !== null) assert.match(m.image.digest, /^sha256:[0-9a-f]{64}$/);
    if (!m.image.dockerfile && m.name !== "cache") assert.notEqual(m.image.digest, null, `${m.name} is third-party and must be pinned`);
  }
});

test("job env: mirror URLs use the mirror names and ports", () => {
  assert.equal(JOB_ENV.NPM_CONFIG_REGISTRY, `http://${mirrorHost("npm")}:4873/`);
  assert.equal(JOB_ENV.PIP_INDEX_URL, `http://${mirrorHost("pypi")}:5000/index/`);
});
