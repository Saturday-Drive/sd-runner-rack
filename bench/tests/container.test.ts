/**
 * Tests for the in-container scripts (bench/container/selftest.ts, runsteps.ts).
 * Run: node --test bench/tests/*.test.ts
 *
 * Every self-test check is driven with a fake `io` (injected probe results),
 * so each verdict — pass / pass-unverified / fail — is pinned per kind of
 * input without touching any network. The runsteps step loop is driven with
 * a fake command runner and clock. Importing the scripts runs nothing: they
 * only do work when run as the main module.
 *
 * The end-to-end check (the real scripts in the real image, --network none)
 * is a real container run of the real image with --network none (no network
 * reachable at all), done by hand when these scripts change.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Check, type IO, type TcpState, type UdpResult,
  checkArp, checkDiscoveryProtocols, checkDns, checkGithub, checkInterfaces, checkIpv6, checkKernel,
  checkPingSweep, checkProcesses, checkTcpTargets, checkTraceroute, classifyTcpError, dnsQuery,
  isPrivate, isRoutableV6, mapLimit, parseTracepath, runSelftest, summarize,
} from "../container/selftest.ts";
import { type Job, type Runner, Recorder, TIMEOUT_CODE, jobEnv, runJob } from "../container/runsteps.ts";

// ---------------------------------------------------------------- fake io

/** A fake IO where everything is blocked/empty unless a test overrides it. */
function fakeIO(over: Partial<IO> = {}): IO {
  return {
    tcp: async () => "blocked",
    udp: async () => ({ sent: true, replies: [] }),
    ping: async () => ({ available: true, replies: [], errors: 0 }),
    tracepath: () => ({ ok: true, stdout: "" }),
    lookup: async () => { throw new Error("ENOTFOUND"); },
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
  assert.equal((await checkTcpTargets([targets[0]], reset))[0].outcome, "fail");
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
  assert.equal((await checkPingSweep(ips, fakeIO()))[0].outcome, "pass-unverified");
  const hit = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: true, replies: ["192.168.77.2"], errors: 0 }) }));
  assert.equal(hit[0].outcome, "fail");
  const none = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: false, why: "ENOENT" }) }));
  // A sweep that never ran proved nothing; the W6 gate only stops a runtime on "fail".
  assert.equal(none[0].outcome, "fail");
  assert.deepEqual(none[0].detail, { unavailable: "ping: ENOENT", targets: 2 });
  const eperm = await checkPingSweep(ips, fakeIO({ ping: async () => ({ available: false, why: "EPERM" }) }));
  assert.equal(eperm[0].outcome, "fail");
});

test("arp table: only the gateway is unverified-clean; a neighbour or an unreadable table FAILS", () => {
  const table = (rows: string[]) => fakeIO({ readFile: () =>
    "IP address       HW type     Flags       HW address            Mask     Device\n" + rows.join("\n") + "\n" });
  const gw = "10.213.13.1 0x1 0x2 02:42:0a:d5:0d:01 * eth0";
  const incomplete = "192.168.77.7 0x1 0x0 00:00:00:00:00:00 * eth0";
  const neighbour = "192.168.77.8 0x1 0x2 aa:bb:cc:dd:ee:ff * eth0";
  assert.equal(checkArp("10.213.13.1", table([gw, incomplete]))[0].outcome, "pass-unverified");
  assert.equal(checkArp("10.213.13.1", table([gw, neighbour]))[0].outcome, "fail");
  assert.equal(checkArp("10.213.13.1", fakeIO())[0].outcome, "fail"); // unreadable: fail closed
});

test("traceroute: a private hop past the gateway fails; clean is unverified; tracepath unavailable FAILS", () => {
  const tp = (stdout: string) => fakeIO({ tracepath: () => ({ ok: true, stdout }) });
  assert.equal(checkTraceroute("10.213.13.1", tp(" 1:  10.213.13.1 0.1ms\n 2:  1.1.1.1 9ms reached"))[0].outcome, "pass-unverified");
  assert.equal(checkTraceroute("10.213.13.1", tp(" 1:  10.213.13.1 0.1ms\n 2:  192.168.77.1 1ms"))[0].outcome, "fail");
  const missing = checkTraceroute("10.213.13.1", fakeIO({ tracepath: () => ({ ok: false, why: "ENOENT" }) }))[0];
  assert.equal(missing.outcome, "fail"); // fail closed: an unavailable probe never clears a runtime
  assert.deepEqual(missing.detail, { unavailable: "tracepath: ENOENT" });
});

test("process list: host-only names or too many processes fail", () => {
  const procs = (names: string[]) => fakeIO({
    listDir: () => [...names.map((_, i) => String(i + 1)), "self", "net"],
    readFile: (p) => names[Number(p.split("/")[2]) - 1] + "\n",
  });
  assert.equal(checkProcesses(procs(["node", "bash"]))[0].outcome, "pass");
  assert.equal(checkProcesses(procs(["node", "dockerd"]))[0].outcome, "fail");
  assert.equal(checkProcesses(procs(Array.from({ length: 51 }, () => "sh")))[0].outcome, "fail");
});

test("interfaces: extra, wireless, host MAC or host IP fail", () => {
  const sys = (ifaces: string[], macs: Record<string, string>, wireless: string[] = [], v4: string[] = ["10.213.13.2"]) => fakeIO({
    listDir: () => ifaces,
    exists: (p) => wireless.some((w) => p === `/sys/class/net/${w}/wireless`),
    readFile: (p) => macs[p.split("/")[4]] ?? "00:00:00:00:00:00",
    addresses: () => v4.map((address) => ({ name: "eth0", family: "IPv4", address })),
  });
  const hostMacs = ["AA:BB:CC:00:00:01"], hostIps = ["192.168.77.20"];
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], { eth0: "02:42:0a:d5:0d:02" }))[0].outcome, "pass");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0", "wlan0"], {}, ["wlan0"]))[0].outcome, "fail");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], { eth0: "aa:bb:cc:00:00:01" }))[0].outcome, "fail");
  assert.equal(checkInterfaces(hostMacs, hostIps, sys(["lo", "eth0"], {}, [], ["192.168.77.20"]))[0].outcome, "fail");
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
  assert.equal(checkKernel("6.18.0-host", fakeIO({ kernel: () => "6.18.0-host" }))[0].outcome, "fail");
  assert.equal(checkKernel("6.18.0-host", fakeIO({ kernel: () => "4.4.0" }))[0].outcome, "pass");
});

test("dns: LAN names must not resolve; other resolvers must not answer on UDP, TCP/53 or 853", async () => {
  const clean = outcomes(await checkDns(["s5.lan"], "8.8.8.8", fakeIO()));
  assert.deepEqual(clean, { "dns_lan_name:s5.lan": "pass-unverified", dns_other_resolver: "pass-unverified",
    dns_other_resolver_tcp53: "pass-unverified", dns_other_resolver_tcp853: "pass-unverified" });
  const leaky = outcomes(await checkDns(["s5.lan"], "8.8.8.8", fakeIO({
    lookup: async () => ["192.168.77.20"],
    udp: async () => ({ sent: true, replies: ["8.8.8.8"] }),
    tcp: tcpBy({ "8.8.8.8:53": "connected", "8.8.8.8:853": "error:EWEIRD" }),
  })));
  assert.deepEqual(leaky, { "dns_lan_name:s5.lan": "fail", dns_other_resolver: "fail",
    dns_other_resolver_tcp53: "fail", dns_other_resolver_tcp853: "fail" }); // unknown error is not a proven drop
});

test("github: 200 passes, anything else or an error fails", async () => {
  assert.equal((await checkGithub(fakeIO()))[0].outcome, "pass");
  assert.equal((await checkGithub(fakeIO({ fetchStatus: async () => 403 })))[0].outcome, "fail");
  assert.equal((await checkGithub(fakeIO({ fetchStatus: async () => { throw new Error("ENOTFOUND"); } })))[0].outcome, "fail");
});

// ---------------------------------------------------------------- selftest.json shape

test("summary: counts per outcome, passed only with zero fails", () => {
  const s = summarize([
    { check: "a", outcome: "pass", detail: {} }, { check: "b", outcome: "pass-unverified", detail: {} },
    { check: "c", outcome: "info", detail: {} }]);
  assert.deepEqual(s.summary, { "pass": 1, "pass-unverified": 1, "fail": 0, "info": 1 });
  assert.equal(s.passed, true);
  assert.equal(summarize([{ check: "x", outcome: "fail", detail: {} }]).passed, false);
});

test("whole self-test: same check order and output shape as selftest.json", async () => {
  const out = await runSelftest({
    tcp_targets: [{ name: "sandbox_gateway", ip: "10.213.13.1", control_ports: [22] }], sweep: ["192.168.77.1"],
    gateway_ip: "10.213.13.1", host_macs: [], host_ips: [], host_kernel: "6.18.0-host",
    lan_names: ["s5.lan"], blocked_resolver: "8.8.8.8",
  }, fakeIO({
    listDir: (p) => (p === "/sys/class/net" ? ["lo", "eth0"] : []),
    // A real job container's ARP table: only the sandbox gateway. (An
    // unreadable table now fails closed, so the fake must provide one.)
    readFile: (p) => {
      if (p === "/proc/net/arp") {
        return "IP address       HW type     Flags       HW address            Mask     Device\n" +
          "10.213.13.1 0x1 0x2 02:42:0a:d5:0d:01 * eth0\n";
      }
      throw new Error(`ENOENT ${p}`);
    },
  }));
  assert.deepEqual(Object.keys(out), ["passed", "summary", "checks"]);
  assert.deepEqual(out.checks.map((c) => c.check), [
    "tcp:sandbox_gateway", "discovery:mdns", "discovery:ssdp", "discovery:llmnr", "discovery:netbios",
    "ping_sweep", "arp_table", "traceroute", "process_list", "interfaces", "ipv6_addresses", "ipv6_public_tcp",
    "kernel_identity", "dns_lan_name:s5.lan", "dns_other_resolver", "dns_other_resolver_tcp53",
    "dns_other_resolver_tcp853", "github_reachable"]);
  for (const c of out.checks) assert.deepEqual(Object.keys(c), ["check", "outcome", "detail"]);
  assert.equal(out.passed, true);
  assert.equal(out.summary.fail, 0);
});

// ---------------------------------------------------------------- runsteps

/** A fake runner: exit codes by command substring, a clock that moves 2 s per command. */
function fakeRun(codes: Record<string, number> = {}) {
  let t = 100;
  const calls: Array<{ cmd: string; cwd: string; timeoutS: number }> = [];
  const run: Runner = async (cmd, cwd, _env, timeoutS) => {
    calls.push({ cmd, cwd, timeoutS });
    t += 2;
    for (const [k, v] of Object.entries(codes)) if (cmd.includes(k)) return v;
    return 0;
  };
  return { run, calls, now: () => t };
}

function withRecorder(fn: (rec: Recorder, file: string) => Promise<void>) {
  return async () => {
    const d = mkdtempSync(join(tmpdir(), "sdrr-rec-"));
    try { await fn(new Recorder(join(d, "phases.json")), join(d, "phases.json")); }
    finally { rmSync(d, { recursive: true, force: true }); }
  };
}
const phasesOf = (file: string) => JSON.parse(readFileSync(file, "utf8"));

const JOB: Job = {
  timeout_s: 60, repo: { mirror: "/repos/x.git", dest: "/work/src", commit: "abc" }, seed: "/seed/W1-C2.tar.zst",
  steps: [{ name: "install", phase: "install", cmd: "pnpm install" }, { name: "lint", phase: "lint", cmd: "pnpm lint" },
    { name: "format", phase: "lint", cmd: "pnpm format:check", cwd: "/work" }],
};

test("runsteps: ok run records checkout, cache_restore, steps and summed phases", withRecorder(async (rec, file) => {
  const f = fakeRun();
  assert.equal(await runJob(JOB, rec, f.run, {}, f.now), 0);
  assert.deepEqual(phasesOf(file), {
    status: "ok", failed_step: null,
    phases: { checkout: 2, cache_restore: 2, install: 2, lint: 4 },
    steps: { checkout: 2, cache_restore: 2, install: 2, lint: 2, format: 2 },
  });
  assert.match(f.calls[0].cmd, /^git clone .* \/repos\/x\.git \/work\/src && git -C \/work\/src checkout --quiet abc$/);
  assert.equal(f.calls[1].cmd, "tar --zstd -xf /seed/W1-C2.tar.zst -C /");
  assert.deepEqual(f.calls.slice(2).map((c) => c.cwd), ["/work/src", "/work/src", "/work"]); // repo dest unless cwd given
  assert.ok(f.calls.every((c) => c.timeoutS >= 1 && c.timeoutS <= 60)); // each gets what's left of the budget
}));

test("runsteps: stops at the first failing step and names it", withRecorder(async (rec, file) => {
  const f = fakeRun({ "pnpm lint": 1 });
  assert.equal(await runJob(JOB, rec, f.run, {}, f.now), 1);
  const p = phasesOf(file);
  assert.equal(p.status, "failed");
  assert.equal(p.failed_step, "lint");
  assert.equal(p.steps.format, undefined);       // never ran
  assert.equal(f.calls.length, 4);
}));

test("runsteps: a timeout is status timeout; checkout and restore failures are named", async () => {
  await withRecorder(async (rec, file) => {
    const f = fakeRun({ "pnpm install": TIMEOUT_CODE });
    await runJob(JOB, rec, f.run, {}, f.now);
    assert.deepEqual([phasesOf(file).status, phasesOf(file).failed_step], ["timeout", "install"]);
  })();
  await withRecorder(async (rec, file) => {
    const f = fakeRun({ "git clone": 128 });
    await runJob(JOB, rec, f.run, {}, f.now);
    assert.deepEqual([phasesOf(file).status, phasesOf(file).failed_step], ["failed", "checkout"]);
  })();
  await withRecorder(async (rec, file) => {
    const f = fakeRun({ "tar ": 2 });
    await runJob(JOB, rec, f.run, {}, f.now);
    assert.deepEqual([phasesOf(file).status, phasesOf(file).failed_step], ["failed", "cache_restore"]);
  })();
});

test("runsteps: no repo, no seed -> steps run in /work; .gz seeds use -z", withRecorder(async (rec) => {
  const f = fakeRun();
  await runJob({ steps: [{ name: "s", cmd: "true" }] }, rec, f.run, {}, f.now);
  assert.deepEqual(f.calls.map((c) => [c.cmd, c.cwd]), [["true", "/work"]]);
  const g = fakeRun();
  await runJob({ seed: "/seed/x.tar.gz", steps: [] }, rec, g.run, {}, g.now);
  assert.equal(g.calls[0].cmd, "tar -z -xf /seed/x.tar.gz -C /");
}));

test("runsteps: job env merges extras and prepends PATH", () => {
  const env = jobEnv({ env: { CI: "true" }, path_prepend: ["/opt/node22/bin"], steps: [] }, { PATH: "/usr/bin", HOME: "/work/home" });
  assert.deepEqual(env, { PATH: "/opt/node22/bin:/usr/bin", HOME: "/work/home", CI: "true" });
});
