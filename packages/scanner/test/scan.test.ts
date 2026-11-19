/**
 * The whole scan flow on a fake host: guards, discovery, port probes, names,
 * verdicts, formatting. No packet leaves this machine: fakeDeps answers
 * everything from tables, and unscripted commands fail.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assess, cleanName, compareCandidates, formatReport, mergeCandidates, personOnlyRefusal, RefusedError, requirePerson, scan,
  type Candidate,
} from "../src/index.ts";
import { fakeDeps, iface, ok } from "./helpers.ts";

const NEIGH = JSON.stringify([
  { dst: "192.168.77.1", dev: "enp3s0", lladdr: "aa:bb:cc:00:00:01", state: ["REACHABLE"] },
  { dst: "192.168.77.20", dev: "enp3s0", lladdr: "aa:bb:cc:00:00:20", state: ["STALE"] },
  { dst: "192.168.77.30", dev: "enp3s0", lladdr: "aa:bb:cc:00:00:30", state: ["REACHABLE"] },
  { dst: "192.168.77.40", dev: "enp3s0", lladdr: "aa:bb:cc:00:00:40", state: ["REACHABLE"] },
  { dst: "172.17.0.2", dev: "docker0", lladdr: "02:42:ac:11:00:02", state: ["REACHABLE"] },
]);

function nativeUbuntu(extra: Parameters<typeof fakeDeps>[0] = {}) {
  return fakeDeps({
    tools: ["ip"],
    ifaces: { enp3s0: [iface("192.168.77.10", 24)], docker0: [iface("172.17.0.1", 16)], sdrr0: [iface("10.213.0.1", 24)] },
    commands: {
      "ip -j route show default": ok(JSON.stringify([{ dst: "default", gateway: "192.168.77.1", dev: "enp3s0" }])),
      "ip -j neigh show": ok(NEIGH),
    },
    ports: {
      "192.168.77.20:22": "open",
      "192.168.77.30:3389": "open",
      "192.168.77.30:445": "open",
      "192.168.77.40:445": "open",
      "192.168.77.50:22": "closed", // answered the sweep, never in neigh
    },
    rdns: { "192.168.77.20": "spare-laptop.lan" },
    mdns: { "192.168.77.30": "old-pc.local", "192.168.77.40": "\x1b[31mevil" },
    ...extra,
  });
}

test("guards: CI, GITHUB_ACTIONS, sandbox uid, job hostname, container, non-TTY all refuse", () => {
  const cases: Array<[Parameters<typeof fakeDeps>[0], RegExp]> = [
    [{ env: { CI: "true" } }, /CI is set/],
    [{ env: { GITHUB_ACTIONS: "true" } }, /GITHUB_ACTIONS is set/],
    [{ uid: 61000 }, /sandbox identity \(uid 61000\)/],
    [{ uid: 61001 }, /uid 61001/],
    [{ hostname: "sdrr-job" }, /inside a rack job/],
    [{ files: { "/.dockerenv": "" } }, /inside a container/],
    [{ files: { "/run/.containerenv": "" } }, /inside a container/],
    [{ tty: false }, /without a terminal/],
  ];
  for (const [opts, want] of cases) {
    const d = fakeDeps(opts);
    assert.match(personOnlyRefusal(d, "sdrr scan") ?? "", want, JSON.stringify(opts));
    assert.throws(() => requirePerson(d, "sdrr scan"), RefusedError);
  }
});

test("guards: a person at a terminal on a normal account passes; empty CI is not CI", () => {
  assert.equal(personOnlyRefusal(fakeDeps(), "sdrr scan"), null);
  assert.equal(personOnlyRefusal(fakeDeps({ env: { CI: "" } }), "sdrr scan"), null);
  assert.equal(personOnlyRefusal(fakeDeps({ uid: null }), "sdrr scan"), null, "Windows has no uid");
});

test("scan refuses BEFORE touching anything when a guard fails", async () => {
  const d = nativeUbuntu({ tty: false });
  await assert.rejects(scan(d), RefusedError);
  assert.deepEqual(d.ran, [], "no command ran");
  assert.deepEqual(d.probed, [], "no connection was attempted");
});

test("scan on native Ubuntu: neighbours + sweep, ports, names, verdicts", async () => {
  const d = nativeUbuntu();
  const r = await scan(d, { sweep: true });
  const byIp = Object.fromEntries(r.candidates.map((c) => [c.address, c]));
  assert.deepEqual(Object.keys(byIp), ["192.168.77.1", "192.168.77.20", "192.168.77.30", "192.168.77.40", "192.168.77.50"], "gateway first, numeric order; docker0 and our own IP excluded");
  assert.equal(byIp["192.168.77.1"]!.verdict, "router");
  assert.equal(byIp["192.168.77.20"]!.verdict, "ssh");
  assert.equal(byIp["192.168.77.20"]!.hostname, "spare-laptop.lan");
  assert.equal(byIp["192.168.77.30"]!.verdict, "windows");
  assert.equal(byIp["192.168.77.30"]!.hostname, "old-pc.local", "mDNS when there's no reverse DNS");
  assert.equal(byIp["192.168.77.40"]!.verdict, "file-share");
  assert.equal(byIp["192.168.77.40"]!.hostname, undefined, "a name with escape sequences is dropped");
  assert.equal(byIp["192.168.77.50"]!.verdict, "unknown", "closed SSH = alive but nothing we check is open");
  assert.equal(byIp["192.168.77.50"]!.mac, undefined);
  // The router is never probed beyond the sweep; nothing outside the /24 is touched.
  assert.ok(!d.probed.some((p) => p.startsWith("192.168.77.1:") && !p.endsWith(":22")));
  assert.ok(d.probed.every((p) => p.startsWith("192.168.77.")), "only the private LAN subnet");
  assert.ok(!d.probed.includes("192.168.77.10:22"), "never probes itself");
  assert.equal(r.methods.lan!.ran, true);
  assert.equal(r.methods.windows!.ran, false);
});

test("scan --no-sweep only reads the neighbour table, then probes just those hosts", async () => {
  const d = nativeUbuntu();
  const r = await scan(d, { sweep: false });
  assert.equal(r.candidates.length, 4, "the sweep-only host .50 isn't found");
  const hosts = new Set(d.probed.map((p) => p.split(":")[0]));
  assert.deepEqual([...hosts].sort(), ["192.168.77.20", "192.168.77.30", "192.168.77.40"]);
});

test("scan never sweeps a public subnet", async () => {
  const d = fakeDeps({
    tools: ["ip"],
    ifaces: { eth0: [iface("203.0.113.10", 24)] },
    commands: { "ip -j route show default": ok("[]"), "ip -j neigh show": ok("[]") },
  });
  const r = await scan(d);
  assert.deepEqual(d.probed, []);
  assert.match(r.methods.lan!.note, /no private IPv4 LAN interface/);
});

test("scan from WSL NAT: goes through Windows arp.exe, Linux LAN path skipped", async () => {
  const arp = "Interface: 192.168.77.150 --- 0x11\n  192.168.77.1   aa-bb-cc-00-00-01  dynamic\n  192.168.77.20  aa-bb-cc-00-00-20  dynamic\n";
  const ipconfig = "   IPv4 Address. . : 192.168.77.150\n   Subnet Mask . . : 255.255.255.0\n   Default Gateway : 192.168.77.1\n";
  const d = fakeDeps({
    tools: ["ip", "arp.exe", "ipconfig.exe"],
    env: { WSL_DISTRO_NAME: "Ubuntu" },
    ifaces: { eth0: [iface("172.22.96.204", 20)] },
    commands: {
      "wslinfo --networking-mode": ok("nat\n"),
      "ip -j route show default": ok(JSON.stringify([{ gateway: "172.22.96.1" }])),
      "/usr/bin/arp.exe -a": ok(arp),
      "/usr/bin/ipconfig.exe": ok(ipconfig),
    },
    ports: { "192.168.77.20:22": "open" },
  });
  const r = await scan(d, { sweep: false });
  assert.equal(r.methods.lan!.ran, false);
  assert.equal(r.methods.windows!.ran, true);
  assert.deepEqual(r.candidates.map((c) => [c.address, c.verdict]), [["192.168.77.1", "router"], ["192.168.77.20", "ssh"]]);
  assert.ok(r.warnings.some((w) => /NAT mode/.test(w.message)));
});

test("a crashing discovery method becomes a warning, not a failed scan", async () => {
  const d = nativeUbuntu();
  d.interfaces = () => { throw new Error("boom"); };
  const r = await scan(d);
  assert.ok(r.warnings.some((w) => /discovery error: boom/.test(w.message)));
});

test("mergeCandidates keeps the most informative port state and every source", () => {
  const a: Candidate = { id: "mac:x", address: "10.0.0.2", sources: ["sweep"], ports: { ssh: "closed" } };
  const b: Candidate = { id: "mac:x", address: "10.0.0.2", mac: "aa:bb:cc:00:00:02", sources: ["neigh"], ports: { ssh: "open", smb: "timeout" } };
  const [m] = mergeCandidates([a, b]);
  assert.deepEqual(m!.ports, { ssh: "open", smb: "timeout" });
  assert.deepEqual(m!.sources, ["sweep", "neigh"]);
  assert.equal(m!.mac, "aa:bb:cc:00:00:02");
});

test("assess: priority router > ssh > rdp > smb > unknown, and next steps name the command", () => {
  const c = (ports: Candidate["ports"], role?: "gateway"): Candidate => ({ id: "x", address: "10.0.0.2", sources: [], ports, role });
  assert.equal(assess(c({ ssh: "open" }, "gateway")).verdict, "router");
  assert.equal(assess(c({ ssh: "open", rdp: "open" })).verdict, "ssh");
  assert.equal(assess(c({ rdp: "open", smb: "open" })).verdict, "windows");
  assert.equal(assess(c({ smb: "open" })).verdict, "file-share");
  assert.equal(assess(c({ ssh: "closed" })).verdict, "unknown");
  assert.match(assess(c({ ssh: "open" })).next, /clone the repo and run `\.\/setup\.sh`/);
  assert.match(assess(c({ rdp: "open" })).next, /npx sdrr doctor/);
});

test("cleanName accepts hostnames and refuses anything else", () => {
  assert.equal(cleanName("spare-laptop.lan."), "spare-laptop.lan");
  assert.equal(cleanName("my_box"), "my_box");
  for (const bad of ["", "-leading", "a b", "x\x1b[0m", "a..b", "a".repeat(64)]) assert.equal(cleanName(bad), undefined, bad);
  assert.equal(cleanName(undefined), undefined);
});

test("compareCandidates: gateway first, then numeric IPv4 order", () => {
  const c = (address: string, role?: "gateway"): Candidate => ({ id: address, address, sources: [], ports: {}, role });
  const sorted = [c("10.0.0.10"), c("10.0.0.9"), c("10.0.0.1", "gateway")].sort(compareCandidates).map((x) => x.address);
  assert.deepEqual(sorted, ["10.0.0.1", "10.0.0.9", "10.0.0.10"]);
});

test("formatReport: one block per machine with its next step, methods and warnings", async () => {
  const r = await scan(nativeUbuntu());
  const text = formatReport(r);
  assert.match(text, /^sdrr scan: 5 devices found .*nothing was logged in to or changed/);
  assert.match(text, /ADDRESS\s+NAME\s+MAC\s+SSH\s+SMB\s+RDP\s+LOOKS LIKE/);
  assert.match(text, /192\.168\.77\.20\s+spare-laptop\.lan\s+aa:bb:cc:00:00:20\s+open/);
  assert.match(text, /-> Linux or macOS with SSH\. On that machine, clone the repo and run `\.\/setup\.sh`/);
  assert.match(text, /lan: 5 found, TCP\/22 sweep \+ ip neigh/);
  assert.ok(!text.includes("\x1b"), "no escape sequences reach the terminal");
});
