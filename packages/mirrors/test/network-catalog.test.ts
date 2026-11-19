import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_IPV4 } from "@sdrr/shared";
import {
  DEFAULT_NETWORK, JOB_ENV, inSubnet, ipToInt, mirrorCatalog, mirrorEndpoints, mirrorHost,
  networkProblems, notRunnable, parseCidr, runnable, type NetworkPlan,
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
  // Which run by default: apt (no root in jobs) and the cache mirror (spike) are off.
  assert.deepEqual(e.filter((x) => x.enabled).map((x) => x.name).sort(), ["dns", "npm", "pypi"]);
});

test("catalog: every mirror runs as a numeric non-root uid outside the host account range", () => {
  for (const m of mirrorCatalog()) {
    const [uid, gid] = m.user.split(":").map(Number);
    assert.ok(Number.isInteger(uid) && uid! > 0, `${m.name} uid`);
    assert.ok(Number.isInteger(gid) && gid! > 0, `${m.name} gid`);
    // Verdaccio's image ships uid 10001; everything we build sits above 60000.
    if (m.name !== "npm") assert.ok(uid! > 60000, `${m.name} uid ${uid} could be a host account`);
  }
});

test("catalog: unpublished or disabled mirrors can't run (fail closed)", () => {
  const all = Object.fromEntries(mirrorCatalog().map((m) => [m.name, m]));
  assert.equal(notRunnable(all.npm!), null);
  assert.equal(notRunnable(all.pypi!), null);
  assert.match(notRunnable(all.dns!) ?? "", /no pinned digest/); // our own image, not published yet
  assert.match(notRunnable(all.apt!) ?? "", /can't apt-get install/);
  assert.match(notRunnable(all.cache!) ?? "", /spike/);
  assert.throws(() => runnable(all.dns!), /no pinned digest/);
  assert.throws(() => runnable({ ...all.npm!, image: { ...all.npm!.image, digest: "sha256:abc" } }), /no pinned digest/);
  assert.equal(runnable({ ...all.dns!, image: { ...all.dns!.image, digest: "sha256:" + "a".repeat(64) } }).name, "dns");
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
