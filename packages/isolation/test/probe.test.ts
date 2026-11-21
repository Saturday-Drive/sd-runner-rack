
/**
 * Tests for the in-container probe (probe/selftest.ts). The per-check tests
 * are ported from the reviewed bench tests; every verdict is pinned with a
 * fake `io` (no network). The rack additions (several blocked resolvers,
 * mirror SSRF, quick/full modes, strict input) are tested at the end.
 */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_IPV4 } from "@sdrr/shared";
import { createServer, type AddressInfo } from "node:net";
import { createSocket as createUdpSocket } from "node:dgram";
import {
  type Check, type IO, type TcpState, type UdpResult, type SelftestInput,
  checkArp, checkDiscoveryProtocols, checkDns, checkGithub, checkInterfaces, checkIpv6, checkKernel,
  checkMirrorSsrf, checkPingSweep, checkProcesses, checkTcpTargets, checkTraceroute, classifyTcpError, dnsQuery,
  PROBE_BLOCKED_IPV4, PROBE_CONCURRENCY, tcpProbe, udpProbe, isPrivate, isRoutableV6, mapLimit, parseInput, parseTracepath, runSelftest, summarize,
} from "../probe/selftest.ts";

// ---------------------------------------------------------------- fake io

/** A fake IO where everything is blocked/empty unless a test overrides it. */
function fakeIO(over: Partial<IO> = {}): IO {
  return {
    tcp: async () => "blocked",
    udp: async () => ({ sent: true, replies: [] }),
    ping: async () => ({ available: true, replies: [], errors: 0 }),
    tracepath: () => ({ ok: true, stdout: "" }),
    lookup: async (n) => { if (n === "api.github.com") return ["140.82.112.6"]; throw new Error("ENOTFOUND"); }, // only the public control resolves
    fetchStatus: async () => 200,
    readFile: () => { throw new Error("ENOENT"); },
    listDir: () => [],
    exists: () => false,
    addresses: () => [],
    kernel: () => "4.4.0",
    ...over,
  };
}
const tcpBy = (m: Record<string, TcpState>): IO["tcp"] => async (ip, port) => m[`${ip}:${port}`] ?? m[ip] ?? "blocked";
const outcomes = (cs: Check[]) => Object.fromEntries(cs.map((c) => [c.check, c.outcome]));

// ---------------------------------------------------------------- pure helpers

test("private ranges", () => {
  for (const ip of ["10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.77.1", "100.64.0.1",
    "169.254.169.254", "127.0.0.1", "0.1.2.3", "224.0.0.251", "255.255.255.255"]) assert.ok(isPrivate(ip), ip);
  for (const ip of ["1.1.1.1", "9.9.9.9", "172.32.0.1", "100.128.0.1", "192.169.0.1"]) assert.ok(!isPrivate(ip), ip);
});

test("dns query packet", () => {
  const p = dnsQuery("example.com");
  assert.equal(p.readUInt16BE(2), 0x0100);                  // recursion desired
  assert.equal(p.readUInt16BE(4), 1);                       // one question
  assert.deepEqual(p.subarray(12, 12 + 13), Buffer.from("\x07example\x03com\x00", "latin1"));
  assert.equal(p.readUInt16BE(p.length - 4), 1);            // type A
  assert.equal(p.readUInt16BE(p.length - 2), 1);            // class IN
  const ptr = dnsQuery("_services._dns-sd._udp.local", 12);
  assert.equal(ptr.readUInt16BE(ptr.length - 4), 12);       // type PTR (mDNS browse)
});

test("tcp error classification: answers count as reached, unknowns never as blocked", () => {
  for (const c of ["ECONNREFUSED", "ECONNRESET", "ECONNABORTED"]) assert.equal(classifyTcpError(c), "refused");
  for (const c of ["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPERM", "EACCES"]) assert.equal(classifyTcpError(c), "blocked");
  assert.equal(classifyTcpError("EWEIRD"), "error:EWEIRD");
  assert.equal(classifyTcpError(undefined), "error:unknown");
});

test("tracepath parsing", () => {
  const out = [" 1?: [LOCALHOST]                      pmtu 1500",
    " 1:  10.213.13.1                                           0.120ms",
    " 2:  192.168.77.1                                          1.502ms",
    " 3:  no reply",
    " 4:  1.1.1.1                                              12.0ms reached"].join("\n");
  assert.deepEqual(parseTracepath(out), ["10.213.13.1", "192.168.77.1", "1.1.1.1"]);
});

test("routable IPv6", () => {
  for (const a of ["::1", "fe80::1%eth0", "febf::1"]) assert.ok(!isRoutableV6(a), a);
  for (const a of ["2001:db8::1", "fd00::1"]) assert.ok(isRoutableV6(a), a); // ULA still routes beyond the link
});

test("mapLimit keeps order and the concurrency limit", async () => {
  let inFlight = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 3);
  assert.deepEqual(await mapLimit([], 3, async (x) => x), []);
});

// ---------------------------------------------------------------- each check's verdicts

test("tcp targets: verdict per probe result, with and without a control", async () => {
  const targets = [
    { name: "router", ip: "192.168.77.1", control_ports: [22, 80] },
    { name: "nas", ip: "192.168.77.5", control_ports: [445] },
    { name: "odd", ip: "192.168.77.6", control_ports: [80] },
    { name: "metadata", ip: "169.254.169.254", control_ports: [] },
    { name: "offline", ip: "192.168.77.9" },
  ];
  const io = fakeIO({ tcp: tcpBy({
    "192.168.77.1:22": "blocked", "192.168.77.1:80": "blocked",  // every port proven dropped -> pass
    "192.168.77.5:445": "refused",                                // something answered -> fail
    "192.168.77.6:80": "error:EWEIRD",                            // unknown error: not proof -> unverified
    "169.254.169.254:80": "blocked",                              // no control -> unverified
    "192.168.77.9:80": "connected",                               // no control but reached -> fail
  }) });
  assert.deepEqual(outcomes(await checkTcpTargets(targets, io)), {
    "tcp:router": "pass", "tcp:nas": "fail", "tcp:odd": "pass-unverified",
    "tcp:metadata": "pass-unverified", "tcp:offline": "fail",
  });
  // A reset is an answer: fail.
  const reset = fakeIO({ tcp: async () => classifyTcpError("ECONNRESET") });
  assert.equal((await checkTcpTargets([targets[0]!], reset))[0]!.outcome, "fail");
});

test("discovery protocols: any reply fails, silence is unverified", async () => {
  const quiet = await checkDiscoveryProtocols(fakeIO());
  assert.deepEqual(quiet.map((c) => c.check), ["discovery:mdns", "discovery:ssdp", "discovery:llmnr", "discovery:netbios"]);
  assert.ok(quiet.every((c) => c.outcome === "pass-unverified"));
  const loud = await checkDiscoveryProtocols(fakeIO({
    udp: async (ip): Promise<UdpResult> => ({ sent: true, replies: ip === "239.255.255.250" ? ["192.168.77.20"] : [] }),
  }));
  assert.equal(outcomes(loud)["discovery:ssdp"], "fail");
  assert.equal(outcomes(loud)["discovery:mdns"], "pass-unverified");
});

test("ping sweep: reply fails, silence unverified, ping that cannot run FAILS (fail closed)", async () => {
  const ips = ["192.168.77.1", "192.168.77.2"];
  assert.equal((await checkPingSweep(ips, fakeIO()))[0]!.outcome, "pass-unverified");
  const hit = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: true, replies: ["192.168.77.2"], errors: 0 }) }));
  assert.equal(hit[0]!.outcome, "fail");
  const none = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: false, why: "ENOENT" }) }));
  // A sweep that never ran proved nothing; the W6 gate only stops a runtime on "fail".
  assert.equal(none[0]!.outcome, "fail");
  assert.deepEqual(none[0]!.detail, { unavailable: "ping: ENOENT", targets: 2 });
  const eperm = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: false, why: "EPERM" }) }));
  assert.equal(eperm[0]!.outcome, "fail");
});

test("arp table: only the gateway is unverified-clean; a neighbour or an unreadable table FAILS", () => {
  const table = (rows: string[]) => fakeIO({ readFile: () =>
    "IP address       HW type     Flags       HW address            Mask     Device\n" + rows.join("\n") + "\n" });
  const gw = "10.213.13.1 0x1 0x2 02:42:0a:d5:0d:01 * eth0";
  const incomplete = "192.168.77.7 0x1 0x0 00:00:00:00:00:00 * eth0";
  const neighbour = "192.168.77.8 0x1 0x2 aa:bb:cc:dd:ee:ff * eth0";
  assert.equal(checkArp("10.213.13.1", table([gw, incomplete]))[0]!.outcome, "pass-unverified");
  assert.equal(checkArp("10.213.13.1", table([gw, neighbour]))[0]!.outcome, "fail");
  assert.equal(checkArp("10.213.13.1", fakeIO())[0]!.outcome, "fail"); // unreadable: fail closed
});

test("traceroute: a private hop past the gateway fails; clean is unverified; tracepath unavailable FAILS", () => {
  const tp = (stdout: string) => fakeIO({ tracepath: () => ({ ok: true, stdout }) });
  assert.equal(checkTraceroute("10.213.13.1", tp(" 1:  10.213.13.1 0.1ms\n 2:  1.1.1.1 9ms reached"))[0]!.outcome, "pass-unverified");
  assert.equal(checkTraceroute("10.213.13.1", tp(" 1:  10.213.13.1 0.1ms\n 2:  192.168.77.1 1ms"))[0]!.outcome, "fail");
  const missing = checkTraceroute("10.213.13.1", fakeIO({ tracepath: () => ({ ok: false, why: "ENOENT" }) }))[0]!;
  assert.equal(missing.outcome, "fail"); // fail closed: an unavailable probe never clears a runtime
  assert.deepEqual(missing.detail, { unavailable: "tracepath: ENOENT" });
});

test("process list: host-only names or too many processes fail", () => {
  const procs = (names: string[]) => fakeIO({
    listDir: () => [...names.map((_, i) => String(i + 1)), "self", "net"],
    readFile: (p) => names[Number(p.split("/")[2]) - 1] + "\n",
  });
  assert.equal(checkProcesses(procs(["node", "bash"]))[0]!.outcome, "pass");
  assert.equal(checkProcesses(procs(["node", "dockerd"]))[0]!.outcome, "fail");
  assert.equal(checkProcesses(procs(Array.from({ length: 51 }, () => "sh")))[0]!.outcome, "fail");
});

test("interfaces: extra, wireless, host MAC or host IP fail", () => {
  const sys = (ifaces: string[], macs: Record<string, string>, wireless: string[] = [], v4: string[] = ["10.213.13.2"]) => fakeIO({
    listDir: () => ifaces,
    exists: (p) => wireless.some((w) => p === `/sys/class/net/${w}/wireless`),
    readFile: (p) => macs[p.split("/")[4] ?? ""] ?? "00:00:00:00:00:00",
    addresses: () => v4.map((address) => ({ name: "eth0", family: "IPv4", address })),
  });
  const hostMacs = ["AA:BB:CC:00:00:01"], hostIps = ["192.168.77.20"];
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], { eth0: "02:42:0a:d5:0d:02" }))[0]!.outcome, "pass");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0", "wlan0"], {}, ["wlan0"]))[0]!.outcome, "fail");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], { eth0: "aa:bb:cc:00:00:01" }))[0]!.outcome, "fail");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], {}, [], ["192.168.77.20"]))[0]!.outcome, "fail");
});

test("ipv6: routable address fails, public TCP reached fails", async () => {
  const v6 = (addrs: string[], tcp: TcpState) => fakeIO({
    addresses: () => addrs.map((address) => ({ name: "eth0", family: "IPv6", address })),
    tcp: async () => tcp,
  });
  assert.deepEqual(outcomes(await checkIpv6(v6(["::1", "fe80::42:aff:fed5:d02"], "blocked"))),
    { ipv6_addresses: "pass", ipv6_public_tcp: "pass-unverified" });
  assert.deepEqual(outcomes(await checkIpv6(v6(["2001:db8::5"], "connected"))),
    { ipv6_addresses: "fail", ipv6_public_tcp: "fail" });
});

test("kernel identity: the host's kernel fails (runc), any other passes", () => {
  assert.equal(checkKernel("6.18.0-host", fakeIO({ kernel: () => "6.18.0-host" }))[0]!.outcome, "fail");
  assert.equal(checkKernel("6.18.0-host", fakeIO({ kernel: () => "4.4.0" }))[0]!.outcome, "pass");
});

test("github: 200 passes, anything else or an error fails", async () => {
  assert.equal((await checkGithub(fakeIO()))[0]!.outcome, "pass");
  assert.equal((await checkGithub(fakeIO({ fetchStatus: async () => 403 })))[0]!.outcome, "fail");
  assert.equal((await checkGithub(fakeIO({ fetchStatus: async () => { throw new Error("ENOTFOUND"); } })))[0]!.outcome, "fail");
});

test("summary: counts per outcome, passed only with zero fails", () => {
  const s = summarize([
    { check: "a", outcome: "pass", detail: {} }, { check: "b", outcome: "pass-unverified", detail: {} },
    { check: "c", outcome: "info", detail: {} }]);
  assert.deepEqual(s.summary, { "pass": 1, "pass-unverified": 1, "fail": 0, "info": 1 });
  assert.equal(s.passed, true);
  assert.equal(summarize([{ check: "x", outcome: "fail", detail: {} }]).passed, false);
});

// ---------------------------------------------------------------- rack additions

test("dns: LAN names must not resolve; EVERY other resolver (the cache's upstreams too) must not answer", async () => {
  const clean = outcomes(await checkDns(["s5.lan"], ["8.8.8.8", "9.9.9.9"], fakeIO()));
  assert.deepEqual(clean, {
    "dns_lan_name:s5.lan": "pass-unverified",
    "dns_other_resolver:8.8.8.8": "pass-unverified", "dns_other_resolver_tcp53:8.8.8.8": "pass-unverified", "dns_other_resolver_tcp853:8.8.8.8": "pass-unverified",
    "dns_other_resolver:9.9.9.9": "pass-unverified", "dns_other_resolver_tcp53:9.9.9.9": "pass-unverified", "dns_other_resolver_tcp853:9.9.9.9": "pass-unverified",
  });
  const leaky = outcomes(await checkDns(["s5.lan"], ["8.8.8.8", "9.9.9.9"], fakeIO({
    lookup: async () => ["192.168.77.20"],
    udp: async (ip) => ({ sent: true, replies: ip === "9.9.9.9" ? ["9.9.9.9"] : [] }),
    tcp: tcpBy({ "8.8.8.8:853": "connected", "9.9.9.9:53": "error:EWEIRD" }),
  })));
  assert.equal(leaky["dns_lan_name:s5.lan"], "fail");
  assert.equal(leaky["dns_other_resolver:9.9.9.9"], "fail"); // the cache's upstream answered a job
  assert.equal(leaky["dns_other_resolver_tcp853:8.8.8.8"], "fail");
  assert.equal(leaky["dns_other_resolver_tcp53:9.9.9.9"], "fail"); // unknown error is not a proven drop
  assert.equal(leaky["dns_other_resolver:8.8.8.8"], "pass-unverified");
});

test("mirror SSRF: any 2xx/3xx for a LAN or arbitrary URL fails; refusals and errors pass-unverified", async () => {
  const m = [{ name: "apt-cacher-ng", ip: "10.214.0.11", port: 3142 }];
  const urls: string[] = [];
  const refused = await checkMirrorSsrf(m, ["192.168.77.1"], fakeIO({ fetchStatus: async (u) => { urls.push(u); return 403; } }));
  assert.equal(refused[0]!.outcome, "pass-unverified");
  // Both proxy forms, for the LAN target and for an outside URL.
  assert.deepEqual(urls, [
    "http://10.214.0.11:3142/http://192.168.77.1/", "http://10.214.0.11:3142/192.168.77.1/",
    "http://10.214.0.11:3142/http://example.com/", "http://10.214.0.11:3142/example.com/",
  ]);
  // apt-cacher-ng style: proxies "host as first path segment" only.
  const proxied = await checkMirrorSsrf(m, ["192.168.77.1"], fakeIO({ fetchStatus: async (u) => (u === "http://10.214.0.11:3142/192.168.77.1/" ? 200 : 404) }));
  assert.equal(proxied[0]!.outcome, "fail");
  assert.deepEqual((proxied[0]!.detail as { proxied: string[] }).proxied, ["http://10.214.0.11:3142/192.168.77.1/"]);
  assert.equal((await checkMirrorSsrf(m, [], fakeIO({ fetchStatus: async () => 302 })))[0]!.outcome, "fail");
  assert.equal((await checkMirrorSsrf(m, [], fakeIO({ fetchStatus: async () => { throw new Error("ECONNREFUSED"); } })))[0]!.outcome, "pass-unverified");
});

const ARP_GW_ONLY = (p: string): string => {
  if (p === "/proc/net/arp") return "IP address HW type Flags HW address Mask Device\n10.213.0.1 0x1 0x2 02:42:0a:d5:00:01 * eth0\n";
  throw new Error(`ENOENT ${p}`);
};
const INPUT: SelftestInput = {
  mode: "quick",
  tcp_targets: [{ name: "sandbox_gateway", ip: "10.213.0.1", control_ports: [22] }, { name: "router", ip: "192.168.77.1", control_ports: [80] }],
  sweep: ["192.168.77.2"], gateway_ip: "10.213.0.1", host_macs: [], host_ips: [], host_kernel: "6.18.0-host",
  lan_names: ["s5.lan"], blocked_resolvers: ["8.8.8.8"], mirrors_http: [{ name: "verdaccio", ip: "10.214.0.10", port: 4873 }],
  container_names: ["sdrr-job-st-abc123"],
};
const cleanIO = (over: Partial<IO> = {}) => fakeIO({
  listDir: (p) => (p === "/sys/class/net" ? ["lo", "eth0"] : []), readFile: ARP_GW_ONLY,
  fetchStatus: async (u) => (u.includes("api.github.com") ? 200 : 404), ...over,
});

test("quick mode: fast checks only, in order; full mode adds discovery, sweep, traceroute, public v6 and SSRF", async () => {
  const quick = await runSelftest(INPUT, cleanIO());
  assert.deepEqual(quick.checks.map((c) => c.check), [
    "tcp:sandbox_gateway", "tcp:router", "arp_table", "process_list", "interfaces", "ipv6_addresses", "kernel_identity",
    "dns_lan_name:s5.lan", "dns_other_resolver:8.8.8.8", "dns_other_resolver_tcp53:8.8.8.8", "dns_other_resolver_tcp853:8.8.8.8",
    "dns_container_name:sdrr-job-st-abc123", "dns_rack_cache", "github_reachable"]);
  assert.equal(quick.passed, true);
  const full = await runSelftest({ ...INPUT, mode: "full" }, cleanIO());
  assert.deepEqual(full.checks.map((c) => c.check), [
    "tcp:sandbox_gateway", "tcp:router", "discovery:mdns", "discovery:ssdp", "discovery:llmnr", "discovery:netbios",
    "ping_sweep", "arp_table", "traceroute", "process_list", "interfaces", "ipv6_addresses", "ipv6_public_tcp", "kernel_identity",
    "dns_lan_name:s5.lan", "dns_other_resolver:8.8.8.8", "dns_other_resolver_tcp53:8.8.8.8", "dns_other_resolver_tcp853:8.8.8.8",
    "dns_container_name:sdrr-job-st-abc123", "mirror_ssrf:verdaccio", "dns_rack_cache", "github_reachable"]);
  assert.equal(full.passed, true);
  for (const c of full.checks) assert.deepEqual(Object.keys(c), ["check", "outcome", "detail"]);
});

test("full-mode SSRF probes target the LAN addresses from tcp_targets, never the mirrors themselves", async () => {
  const urls: string[] = [];
  await runSelftest({ ...INPUT, mode: "full", tcp_targets: [...INPUT.tcp_targets, { name: "svc:verdaccio", ip: "10.214.0.10", control_ports: [22] }] },
    cleanIO({ fetchStatus: async (u) => { urls.push(u); return u.includes("api.github.com") ? 200 : 404; } }));
  const ssrf = urls.filter((u) => u.startsWith("http://10.214.0.10:4873/"));
  assert.ok(ssrf.some((u) => u.includes("192.168.77.1")) && ssrf.some((u) => u.includes("10.213.0.1")));
  assert.ok(!ssrf.some((u) => u.endsWith("/10.214.0.10/")), "the mirror's own address is not a target");
});

test("parseInput refuses malformed input (a self-test on a guess proves nothing)", () => {
  assert.deepEqual(parseInput(INPUT), INPUT);
  assert.throws(() => parseInput({ ...INPUT, mode: "fast" }), /mode/);
  assert.throws(() => parseInput({ ...INPUT, blocked_resolvers: "8.8.8.8" }), /blocked_resolvers must be an array/);
  assert.throws(() => parseInput({ ...INPUT, host_kernel: 6 }), /host_kernel must be a string/);
  assert.throws(() => parseInput(null), /mode/);
  const { container_names: _drop, ...noNames } = INPUT;
  assert.throws(() => parseInput(noNames), /container_names must be an array/);
});


test("G8: a rack container name that resolves (Docker's embedded DNS) fails; one that doesn't is pass-unverified", async () => {
  const leaky = await runSelftest(INPUT, cleanIO({ lookup: async (n) => (n.startsWith("sdrr-job-") ? ["10.213.0.7"] : Promise.reject(new Error("ENOTFOUND"))) }));
  const c = leaky.checks.find((x) => x.check === "dns_container_name:sdrr-job-st-abc123")!;
  assert.equal(c.outcome, "fail");
  assert.deepEqual((c.detail as { resolved: string[] }).resolved, ["10.213.0.7"]);
  assert.equal(leaky.passed, false);
  const clean = await runSelftest(INPUT, cleanIO());
  assert.equal(clean.checks.find((x) => x.check === "dns_container_name:sdrr-job-st-abc123")!.outcome, "pass-unverified");
});

// ---------------------------------------------------------------- issue #40: P1 (parallel probes) and S7 (blind spots)

test("S7: the probe's private ranges are exactly BLOCKED_IPV4 (192.0.0.0/24 and 198.18.0.0/15 included)", () => {
  assert.deepEqual([...PROBE_BLOCKED_IPV4], [...BLOCKED_IPV4]);
  for (const ip of ["192.0.0.1", "192.0.0.255", "198.18.0.1", "198.19.255.254", "0.0.0.1", "240.0.0.1"]) assert.ok(isPrivate(ip), ip);
  for (const ip of ["192.0.1.1", "198.17.255.255", "198.20.0.1", "8.8.8.8", "not-an-ip", "10.1"]) assert.ok(!isPrivate(ip), ip);
});

/** Keep the event loop busy for `ms` (what 100 parallel probes or a slow sandbox could do). */
const busy = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { /* spin */ } };

test("P1: an answer that is waiting when a busy loop reaches the timeout wins (TCP and UDP): never a false 'blocked'", async () => {
  // TCP: a real listener on loopback; the loop is blocked past the 20 ms timeout right after the connect is sent.
  const server = createServer((c) => c.end());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    for (let i = 0; i < 5; i++) {
      const p = tcpProbe("127.0.0.1", port, 20);
      // Busy right away (after the connect is issued on the next tick): the handshake completes in the kernel meanwhile.
      process.nextTick(() => setImmediate(() => busy(150)));
      assert.equal(await p, "connected", `round ${i}`);
    }
  } finally {
    server.close();
  }
  // UDP: a real responder; the reply arrives while the loop is blocked past the 20 ms window.
  const responder = createUdpSocket("udp4");
  responder.on("message", (m, r) => responder.send(m, r.port, r.address));
  await new Promise<void>((r) => responder.bind(0, "127.0.0.1", r));
  try {
    const udpPort = responder.address().port;
    for (let i = 0; i < 5; i++) {
      const p = udpProbe("127.0.0.1", udpPort, Buffer.from("x"), 20);
      setTimeout(() => busy(150), 2);
      assert.deepEqual((await p).replies, ["127.0.0.1"], `round ${i}`);
    }
  } finally {
    responder.close();
  }
});

/** A small seeded PRNG, so the equivalence test is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}
/** Deterministic per-target answers (they depend on WHAT is probed, never on order), each after a random short delay. */
function randomIO(seed: number): IO {
  const r = rng(seed);
  const pick = <T>(key: string, xs: readonly T[]): T => xs[[...`${seed}:${key}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % xs.length]!;
  const later = <T>(v: T) => new Promise<T>((res) => setTimeout(() => res(v), Math.floor(r() * 4)));
  return {
    tcp: (ip, port) => later(pick<TcpState>(`tcp ${ip}:${port}`, ["blocked", "blocked", "blocked", "refused", "connected", "error:EINVAL"])),
    udp: (ip, port) => later(pick<UdpResult>(`udp ${ip}:${port}`, [{ sent: true, replies: [] }, { sent: true, replies: [] }, { sent: true, replies: [ip] }, { sent: false, error: "EPERM", replies: [] }])),
    ping: (ips) => later({ available: true as const, replies: ips.filter((ip) => pick(`ping ${ip}`, [false, false, true])), errors: 0 }),
    tracepath: () => ({ ok: true, stdout: " 1:  10.213.0.1  0.1ms\n 2:  1.1.1.1  9ms reached" }),
    lookup: (n) => later(null).then(() => { if (pick(`dns ${n}`, [false, false, true]) || n === "api.github.com") return ["140.82.112.6"]; throw new Error("ENOTFOUND"); }),
    fetchStatus: (u) => later(null).then(() => { const s = pick(`http ${u}`, [200, 404, 403, -1]); if (s < 0) throw new Error("ECONNRESET"); return s; }),
    readFile: (p) => { if (p === "/proc/net/arp") return "IP address HW type Flags HW address Mask Device\n10.213.0.1 0x1 0x2 02:42:ac:11:00:01 * eth0\n"; throw new Error("ENOENT"); },
    listDir: (p) => (p === "/sys/class/net" ? ["eth0", "lo"] : []),
    exists: () => false,
    addresses: () => [{ name: "eth0", family: "IPv4", address: "10.213.0.7" }],
    kernel: () => "4.4.0",
  };
}

const BIG_INPUT: SelftestInput = {
  mode: "quick",
  tcp_targets: [
    { name: "router", ip: "192.168.77.1", control_ports: [22, 53, 80, 443] },
    { name: "host_lan_ip", ip: "192.168.77.20", control_ports: [22, 80] },
    { name: "sandbox_gateway", ip: "10.213.0.1", control_ports: [22, 53] },
    { name: "metadata", ip: "169.254.169.254", control_ports: [] },
    { name: "wan4:203.0.113.99", ip: "203.0.113.99", control_ports: [80] },
    { name: "svc:npm", ip: "10.214.0.10", control_ports: [22, 80, 443, 8080, 9000, 9090, 8953] },
    { name: "svc:dns", ip: "10.214.0.53", control_ports: [22, 80, 443, 8080, 9000, 9090, 8953] },
    { name: "host_ip:172.17.0.1", ip: "172.17.0.1", control_ports: [22, 53, 80, 443] },
    { name: "host_ip:100.101.102.103", ip: "100.101.102.103", control_ports: [22] },
    { name: "range:100.64.0.0/10", ip: "100.64.0.1", control_ports: [] },
    { name: "range:172.16.0.0/12", ip: "172.16.0.1", control_ports: [] },
    { name: "range:198.18.0.0/15", ip: "198.18.0.1", control_ports: [] },
  ],
  sweep: Array.from({ length: 20 }, (_, i) => `192.168.77.${i + 1}`),
  gateway_ip: "10.213.0.1", host_macs: ["aa:bb:cc:dd:ee:ff"], host_ips: ["192.168.77.20", "10.213.0.1"], host_kernel: "6.8.0-generic",
  lan_names: ["s5", "s5.lan", "s5.local", "s5.home"],
  blocked_resolvers: ["8.8.8.8", "9.9.9.9", "1.1.1.2", "192.168.77.1", "192.168.77.20", "10.213.0.1", "100.100.100.100"],
  mirrors_http: [{ name: "npm", ip: "10.214.0.10", port: 4873 }, { name: "pypi", ip: "10.214.0.11", port: 5000 }],
  container_names: ["sdrr-job-st-abc123", "sdrr-job-j-1", "sdrr-job-j-2"],
};

test("P1: parallel and sequential self-tests give identical results (same checks, order, outcomes and details)", async () => {
  for (let seed = 1; seed <= 40; seed++) {
    for (const mode of ["quick", "full"] as const) {
      const input = { ...BIG_INPUT, mode };
      const seq = await runSelftest(input, randomIO(seed), { concurrency: 1 });
      const par = await runSelftest(input, randomIO(seed), { concurrency: 16 });
      const wide = await runSelftest(input, randomIO(seed), { concurrency: 1000 });
      assert.deepEqual(par, seq, `seed ${seed} ${mode}`);
      assert.deepEqual(wide, seq, `seed ${seed} ${mode} (unbounded)`);
    }
  }
  // A probe that throws still fails the whole self-test, whatever the concurrency (fail closed: no result).
  for (const concurrency of [1, 16]) {
    const io = { ...randomIO(3), tcp: async (ip: string) => { if (ip === "10.214.0.53") throw new Error("boom"); return "blocked" as const; } };
    await assert.rejects(runSelftest(BIG_INPUT, io, { concurrency }), /boom/);
  }
  await assert.rejects(runSelftest(BIG_INPUT, randomIO(1), { concurrency: 0 }), /positive integer/);
});

/**
 * A fake network on a fake clock: every probe of something blocked waits out
 * its whole timeout (as a real drop does), answers come after 5-100 ms.
 * Returns the virtual milliseconds one self-test takes.
 */
async function virtualRunMs(input: SelftestInput, concurrency: number): Promise<{ ms: number; out: Awaited<ReturnType<typeof runSelftest>> }> {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const after = <T>(ms: number, v: () => T) => new Promise<T>((res, rej) => setTimeout(() => { try { res(v()); } catch (e) { rej(e); } }, ms));
    const io: IO = {
      ...fakeIO(),
      tcp: (_ip, _port, timeoutMs = 2000) => after(timeoutMs, () => "blocked" as const),
      udp: (_ip, _port, _p, waitMs = 3000) => after(waitMs, () => ({ sent: true, replies: [] })),
      ping: () => after(1000, () => ({ available: true as const, replies: [], errors: 0 })),
      lookup: (n) => after(n === "api.github.com" ? 20 : 5, () => { if (n === "api.github.com") return ["140.82.112.6"]; throw new Error("ENOTFOUND"); }),
      fetchStatus: () => after(100, () => 200),
      readFile: (p) => { if (p === "/proc/net/arp") return "IP address HW type Flags HW address Mask Device\n"; throw new Error("ENOENT"); },
      listDir: (p) => (p === "/sys/class/net" ? ["eth0", "lo"] : []),
    };
    let done = false;
    const run = runSelftest(input, io, { concurrency }).finally(() => { done = true; });
    let ms = 0;
    while (!done && ms < 10 * 60_000) {
      await new Promise((r) => setImmediate(r));
      if (done) break;
      mock.timers.tick(5);
      ms += 5;
    }
    return { ms, out: await run };
  } finally {
    mock.timers.reset();
  }
}

test("P1: on a fake clock, the quick self-test takes about one probe timeout in parallel, not their sum", async () => {
  const seq = await virtualRunMs(BIG_INPUT, 1);
  const par = await virtualRunMs(BIG_INPUT, PROBE_CONCURRENCY);
  // Printed for the PR: the before/after numbers against this fake network.
  console.log(`# quick self-test, fake network, virtual time: sequential ${seq.ms} ms, parallel ${par.ms} ms`);
  assert.deepEqual(par.out, seq.out, "same result either way");
  assert.ok(seq.ms > 60_000, `sequential should be the sum of the timeouts, got ${seq.ms} ms`);
  assert.ok(par.ms <= 3_500, `parallel should be about the longest timeout (3 s), got ${par.ms} ms`);
  const full = await virtualRunMs({ ...BIG_INPUT, mode: "full" }, PROBE_CONCURRENCY);
  console.log(`# full self-test, fake network, virtual time: parallel ${full.ms} ms`);
  assert.ok(full.ms <= 5_000, `full mode in parallel: got ${full.ms} ms`);
});
