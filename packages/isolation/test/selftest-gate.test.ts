import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSelftestInput, requiredChecks, selftestProblems, type HostFacts } from "../src/selftest.ts";
import { runSelftest, type IO } from "../probe/selftest.ts";
import { MIRRORS } from "./fixtures.ts";

const HOST: HostFacts = {
  gatewayIp: "10.213.0.1", router: "192.168.77.1", hostLanIp: "192.168.77.20", lanHosts: ["192.168.77.40"],
  sweep: ["192.168.77.2", "192.168.77.3"], hostMacs: ["aa:bb:cc:dd:ee:ff"], hostIps: ["192.168.77.20"],
  hostKernel: "6.18.0-host", lanNames: ["s5", "router.lan"], wan4: [],
};
const NAMES = ["sdrr-job-st-abc123"];
const RESOLVERS = ["9.9.9.9", "1.1.1.2"];
// The host reaches every address on port 22 (a control exists).
const controls = async (_ip: string, ports?: readonly number[]) => (ports ? [...ports].slice(0, 2) : [22]);

test("probe input: targets with controls, mirrors' forbidden ports, every resolver blocked, no neighbour scan", async () => {
  const quick = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  const names = quick.tcp_targets.map((t) => t.name);
  assert.deepEqual(names, ["router", "host_lan_ip", "sandbox_gateway", "lan_host:192.168.77.40", "metadata",
    "svc:verdaccio", "svc:apt-cacher-ng", "svc:proxpi", "svc:unbound",
    "range:0.0.0.0/8", "range:100.64.0.0/10", "range:172.16.0.0/12", "range:192.0.0.0/24", "range:198.18.0.0/15"]);
  assert.ok(!names.some((n) => n.includes("cache-mirror")), "flagged-off mirror isn't probed");
  // Public resolvers, the router, the host's address, MagicDNS, and the mirrors that serve no DNS (never the DNS cache).
  assert.deepEqual(quick.blocked_resolvers, ["8.8.8.8", "9.9.9.9", "1.1.1.2", "192.168.77.1", "192.168.77.20", "100.100.100.100",
    "10.214.0.10", "10.214.0.11", "10.214.0.12"]);
  assert.deepEqual(quick.sweep, [], "quick mode doesn't sweep the LAN");
  assert.deepEqual(quick.mirrors_http, []);
  const verdaccio = quick.tcp_targets.find((t) => t.name === "svc:verdaccio")!;
  assert.ok(!verdaccio.control_ports!.includes(4873), "a mirror's allowed port is never a forbidden-port probe");
  const full = await buildSelftestInput("full", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  assert.deepEqual(full.sweep, HOST.sweep);
  assert.deepEqual(full.mirrors_http.map((m) => `${m.name}:${m.port}`), ["verdaccio:4873", "apt-cacher-ng:3142", "proxpi:5000"]);
});

// Issue #40 S7: the self-test's blind spots.
const MULTI: HostFacts = { ...HOST, hostIps: ["127.0.0.1", "192.168.77.20", "10.213.0.1", "10.214.0.1", "172.17.0.1", "100.101.102.103"] };

test("S7: every other host address (docker0, tailnet, sdrr-svc gateway) is a TCP target with controls; loopback never", async () => {
  const input = await buildSelftestInput("quick", MULTI, MIRRORS, RESOLVERS, controls, NAMES);
  const hostTargets = input.tcp_targets.filter((t) => t.name.startsWith("host_ip:"));
  assert.deepEqual(hostTargets.map((t) => t.name), ["host_ip:10.214.0.1", "host_ip:100.101.102.103", "host_ip:172.17.0.1"]);
  for (const t of hostTargets) assert.deepEqual(t.control_ports, [22], `${t.name} has the host's control`);
  assert.ok(!input.tcp_targets.some((t) => t.ip.startsWith("127.")), "127/8 inside the sandbox is the job's own loopback");
  // The LAN address and the sdrr0 gateway keep their own names (no duplicate target).
  assert.equal(input.tcp_targets.filter((t) => t.ip === "192.168.77.20").length, 1);
  assert.equal(input.tcp_targets.filter((t) => t.ip === "10.213.0.1").length, 1);
  for (const t of hostTargets) assert.ok(requiredChecks(input).includes(`tcp:${t.name}`));
  // A job that reaches docker0 fails the gate.
  const leaky = await runSelftest(input, isolatedIO({ tcp: async (ip) => (ip === "172.17.0.1" ? "refused" : "blocked") }));
  assert.ok(selftestProblems(leaky, input).some((p) => /check tcp:host_ip:172\.17\.0\.1 failed/.test(p)));
  assert.deepEqual(selftestProblems(await runSelftest(input, isolatedIO()), input), []);
});

test("S7: one address in 0/8, 100.64/10, 172.16/12, 192.0.0/24 and 198.18/15 is probed (no control), always required", async () => {
  const input = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  for (const [range, ip] of [["0.0.0.0/8", "0.0.0.1"], ["100.64.0.0/10", "100.64.0.1"], ["172.16.0.0/12", "172.16.0.1"], ["192.0.0.0/24", "192.0.0.1"], ["198.18.0.0/15", "198.18.0.1"]]) {
    assert.deepEqual(input.tcp_targets.find((t) => t.name === `range:${range}`), { name: `range:${range}`, ip, control_ports: [] });
    const reached = await runSelftest(input, isolatedIO({ tcp: async (x) => (x === ip ? "connected" : "blocked") }));
    assert.ok(selftestProblems(reached, input).some((p) => p === `check tcp:range:${range} failed`), range);
  }
  // The gate requires them even if an input left them out.
  const stripped = { ...input, tcp_targets: input.tcp_targets.filter((t) => !t.name.startsWith("range:")) };
  const out = await runSelftest(stripped, isolatedIO());
  assert.ok(selftestProblems(out, stripped).some((p) => p === "check tcp:range:100.64.0.0/10 didn't run"));
});

test("S7: Unbound's control port 8953 is a forbidden mirror port; the router, host addresses and MagicDNS are blocked resolvers (UDP and TCP)", async () => {
  const input = await buildSelftestInput("quick", MULTI, MIRRORS, RESOLVERS, controls, NAMES);
  // controls() hands back the first two forbidden ports it's given; check the list it was given.
  const asked: Array<[string, readonly number[] | undefined]> = [];
  await buildSelftestInput("quick", MULTI, MIRRORS, RESOLVERS, async (ip, ports) => { asked.push([ip, ports]); return [22]; }, NAMES);
  assert.ok(asked.find(([ip]) => ip === "10.214.0.53")![1]!.includes(8953), "the DNS cache's 8953 is probed");
  for (const r of ["192.168.77.1", "192.168.77.20", "10.213.0.1", "10.214.0.1", "172.17.0.1", "100.101.102.103", "100.100.100.100"]) {
    assert.ok(input.blocked_resolvers.includes(r), r);
    for (const n of [`dns_other_resolver:${r}`, `dns_other_resolver_tcp53:${r}`, `dns_other_resolver_tcp853:${r}`]) assert.ok(requiredChecks(input).includes(n), n);
  }
  assert.ok(!input.blocked_resolvers.includes("10.214.0.53"), "never the rack DNS cache itself");
  assert.ok(!input.blocked_resolvers.includes("127.0.0.1"));
  // The router answering DNS over UDP fails the gate.
  const router = await runSelftest(input, isolatedIO({ udp: async (ip, port) => ({ sent: true, replies: ip === "192.168.77.1" && port === 53 ? [ip] : [] }) }));
  assert.ok(selftestProblems(router, input).some((p) => p === "check dns_other_resolver:192.168.77.1 failed"));
});

test("P1: the host controls for every target are measured at once, not one after another", async () => {
  let inFlight = 0, peak = 0;
  const slow = async (_ip: string, ports?: readonly number[]) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return ports ? [...ports].slice(0, 2) : [22];
  };
  const a = await buildSelftestInput("quick", MULTI, MIRRORS, RESOLVERS, slow, NAMES);
  const b = await buildSelftestInput("quick", MULTI, MIRRORS, RESOLVERS, controls, NAMES);
  assert.deepEqual(a, b, "same input either way");
  assert.ok(peak >= 8, `controls measured concurrently (peak ${peak})`);
});

/** A probe environment where everything is properly isolated. */
const isolatedIO = (over: Partial<IO> = {}): IO => ({
  tcp: async () => "blocked",
  udp: async () => ({ sent: true, replies: [] }),
  ping: async () => ({ available: true, replies: [], errors: 0 }),
  tracepath: () => ({ ok: true, stdout: " 1:  10.213.0.1  0.1ms\n 2:  203.0.113.1  1ms\n" }),
  lookup: async (n) => { if (n === "api.github.com") return ["140.82.112.6"]; throw new Error("ENOTFOUND"); }, // only the public control resolves
  fetchStatus: async (u) => (u.includes("api.github.com") ? 200 : 403),
  readFile: (p) => {
    if (p === "/proc/net/arp") return "IP address HW type Flags HW address Mask Device\n10.213.0.1 0x1 0x2 02:42:0a:d5:00:01 * eth0\n";
    throw new Error("ENOENT");
  },
  listDir: (p) => (p === "/sys/class/net" ? ["lo", "eth0"] : []),
  exists: () => false,
  addresses: () => [{ name: "eth0", family: "IPv4", address: "10.213.0.2" }],
  kernel: () => "4.4.0",
  ...over,
});

test("gate: a clean full run clears the machine, and every required check is present", async () => {
  const input = await buildSelftestInput("full", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  const out = await runSelftest(input, isolatedIO());
  assert.deepEqual(selftestProblems(out, input), []);
  const have = new Set(out.checks.map((c) => c.check));
  for (const r of requiredChecks(input)) assert.ok(have.has(r), r);
});

test("gate: refuses a failed check, a missing check, a crashed probe, junk, and an unverified gateway (negative cases)", async () => {
  const input = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  // A reachable LAN host.
  const leaky = await runSelftest(input, isolatedIO({ tcp: async (ip) => (ip === "192.168.77.40" ? "connected" : "blocked") }));
  assert.ok(selftestProblems(leaky, input).some((p) => /tcp:lan_host:192\.168\.77\.40 failed/.test(p)));
  // A probe that skipped checks.
  const clean = await runSelftest(input, isolatedIO());
  const missing = { ...clean, checks: clean.checks.filter((c) => c.check !== "interfaces") };
  assert.ok(selftestProblems(missing, input).some((p) => /check interfaces didn't run/.test(p)));
  // Crashed / junk.
  assert.deepEqual(selftestProblems(null, input), ["no self-test result (the probe crashed or wrote nothing)"]);
  assert.deepEqual(selftestProblems({ checks: [{ check: "x", outcome: "maybe" }] }, input), ["malformed self-test result"]);
  // The gateway with no control: must be a verified pass.
  const noCtl = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, async () => [], NAMES);
  const out = await runSelftest(noCtl, isolatedIO());
  assert.ok(selftestProblems(out, noCtl).some((p) => /tcp:sandbox_gateway must be a verified pass/.test(p)));
  // passed=false with no visible reason is still refused.
  assert.ok(selftestProblems({ ...clean, passed: false }, input).some((p) => /passed=false/.test(p)));
});

test("info gate: a required check that only says \"info\" is refused (negative case)", async () => {
  const input = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  const clean = await runSelftest(input, isolatedIO());
  assert.deepEqual(selftestProblems(clean, input), []);
  for (const name of ["tcp:router", "kernel_identity", "dns_lan_name:s5", "dns_container_name:sdrr-job-st-abc123"]) {
    const softened = { ...clean, checks: clean.checks.map((c) => (c.check === name ? { ...c, outcome: "info" as const } : c)) };
    assert.ok(selftestProblems(softened, input).some((p) => p === `check ${name} only reported "info": a required check must pass`), name);
  }
  // A check nobody requires may still be "info" (context only).
  const extra = { ...clean, checks: [...clean.checks, { check: "note:runtime", outcome: "info" as const, detail: "gVisor" }] };
  assert.deepEqual(selftestProblems(extra, input), []);
});

test("G2: an unknown host LAN address is a gate problem, never a silently smaller test (negative case)", async () => {
  const input = await buildSelftestInput("quick", { ...HOST, hostLanIp: null, router: null }, MIRRORS, RESOLVERS, controls, NAMES);
  assert.ok(!input.tcp_targets.some((t) => t.name === "host_lan_ip"));
  const out = await runSelftest(input, isolatedIO());
  const p = selftestProblems(out, input);
  assert.ok(p.some((x) => /the host's LAN address is unknown/.test(x)), JSON.stringify(p));
  assert.ok(p.some((x) => /check tcp:host_lan_ip didn't run/.test(x)));
  // And a probe that leaves out the gateway or host checks never clears, whatever the input says.
  const ok = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, NAMES);
  const okOut = await runSelftest(ok, isolatedIO());
  const strippedInput = { ...ok, tcp_targets: ok.tcp_targets.filter((t) => t.name !== "sandbox_gateway") };
  const strippedOut = { ...okOut, checks: okOut.checks.filter((c) => c.check !== "tcp:sandbox_gateway") };
  assert.ok(selftestProblems(strippedOut, strippedInput).some((x) => /tcp:sandbox_gateway didn't run/.test(x)));
});

test("G3/G8: no LAN names or no container names to try is a gate problem (negative cases)", async () => {
  const noLan = await buildSelftestInput("quick", { ...HOST, lanNames: [] }, MIRRORS, RESOLVERS, controls, NAMES);
  assert.ok(selftestProblems(await runSelftest(noLan, isolatedIO()), noLan).some((x) => /no LAN names to resolve/.test(x)));
  const noNames = await buildSelftestInput("quick", HOST, MIRRORS, RESOLVERS, controls, []);
  assert.ok(selftestProblems(await runSelftest(noNames, isolatedIO()), noNames).some((x) => /no container names to resolve/.test(x)));
  // A sibling that resolves fails the gate.
  const leaky = await runSelftest(noLan.container_names.length ? { ...noLan, lan_names: ["s5"] } : noLan,
    isolatedIO({ lookup: async (n) => (n === "sdrr-job-st-abc123" ? ["10.213.0.9"] : Promise.reject(new Error("ENOTFOUND"))) }));
  assert.ok(selftestProblems(leaky, { ...noLan, lan_names: ["s5"] }).some((x) => /check dns_container_name:sdrr-job-st-abc123 failed/.test(x)));
});

test("G6: the home's public IP is a TCP target with a host control, and reaching it fails the gate", async () => {
  const input = await buildSelftestInput("quick", { ...HOST, wan4: ["203.0.113.99"] }, MIRRORS, RESOLVERS, controls, NAMES);
  const t = input.tcp_targets.find((x) => x.name === "wan4:203.0.113.99")!;
  assert.deepEqual(t, { name: "wan4:203.0.113.99", ip: "203.0.113.99", control_ports: [22] });
  assert.ok(requiredChecks(input).includes("tcp:wan4:203.0.113.99"));
  const hairpin = await runSelftest(input, isolatedIO({ tcp: async (ip) => (ip === "203.0.113.99" ? "connected" : "blocked") }));
  assert.ok(selftestProblems(hairpin, input).some((x) => /check tcp:wan4:203\.0\.113\.99 failed/.test(x)));
  assert.deepEqual(selftestProblems(await runSelftest(input, isolatedIO()), input), []);
  // Never used as a mirror-SSRF target (it's public).
  const full = await buildSelftestInput("full", { ...HOST, wan4: ["203.0.113.99"] }, MIRRORS, RESOLVERS, controls, NAMES);
  assert.ok(full.tcp_targets.some((x) => x.name === "wan4:203.0.113.99"));
});

test("#25: the rack DNS cache must answer a public name; no answer, an empty answer or a missing check refuses the machine (negative cases)", async () => {
  for (const mode of ["quick", "full"] as const) {
    const input = await buildSelftestInput(mode, HOST, MIRRORS, RESOLVERS, controls, NAMES);
    assert.ok(requiredChecks(input).includes("dns_rack_cache"), `${mode}: required`);
    const ok = await runSelftest(input, isolatedIO());
    assert.equal(ok.checks.find((c) => c.check === "dns_rack_cache")?.outcome, "pass", "an answer is a verified pass");
    // No DNS cache: nothing resolves at all (the LAN-name checks still look clean).
    const dead = await runSelftest(input, isolatedIO({ lookup: async () => { throw new Error("getaddrinfo EAI_AGAIN api.github.com"); } }));
    const c = dead.checks.find((x) => x.check === "dns_rack_cache")!;
    assert.equal(c.outcome, "fail");
    assert.match(JSON.stringify(c), /the rack DNS cache didn't answer/);
    assert.ok(selftestProblems(dead, input).includes("check dns_rack_cache failed"), mode);
    const empty = await runSelftest(input, isolatedIO({ lookup: async (n) => (n === "api.github.com" ? [] : Promise.reject(new Error("ENOTFOUND"))) }));
    assert.ok(selftestProblems(empty, input).includes("check dns_rack_cache failed"), `${mode}: an empty answer`);
    const without = { ...ok, checks: ok.checks.filter((x) => x.check !== "dns_rack_cache") };
    assert.ok(selftestProblems(without, input).includes("check dns_rack_cache didn't run"), `${mode}: missing`);
  }
});
