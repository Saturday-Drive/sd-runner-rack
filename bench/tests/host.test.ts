/** Tests for bench/lib/host.ts: the parsing helpers, the profile id, the sampler. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as host from "../lib/host.ts";

const BENCH = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (n: string) => join(BENCH, "tests", "fixtures", n);

function tmp(t: { after: (fn: () => void) => void }): string {
  const d = mkdtempSync(join(tmpdir(), "sdrr-host-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test("x86 levels are cumulative", () => {
  const v2 = ["cx16", "lahf_lm", "popcnt", "sse4_1", "sse4_2", "ssse3"];
  const v3 = [...v2, "avx", "avx2", "bmi1", "bmi2", "f16c", "fma", "abm", "movbe", "xsave"];
  assert.equal(host.x86Level(new Set()), "v1");
  assert.equal(host.x86Level(new Set(v2)), "v2");
  assert.equal(host.x86Level(new Set(v3)), "v3");
  // v4 flags without v3 don't count.
  assert.equal(host.x86Level(new Set([...v2, "avx512f", "avx512bw", "avx512cd", "avx512dq", "avx512vl"])), "v2");
});

test("cpuInfo from lscpu text", () => {
  const text = "Model name:            Intel(R) Core(TM) i7-7500U CPU @ 2.70GHz\nThread(s) per core:    2\n" +
    "CPU max MHz:           3500.0000\nFlags:                 fpu vmx cx16 lahf_lm popcnt sse4_1 sse4_2 ssse3\n";
  const c = host.cpuInfo(text, "x86_64", 4);
  assert.deepEqual(c, { model: "Intel(R) Core(TM) i7-7500U CPU @ 2.70GHz", arch: "x86_64", threads: 4, threads_per_core: 2,
    max_mhz: "3500.0000", x86_level: "v2", virtualization: true });
  assert.equal(host.cpuInfo("Flags: svm\n", "aarch64", 8).x86_level, "n/a");
  assert.equal(host.cpuInfo("Flags: svm\n", "aarch64", 8).virtualization, true);
});

test("meminfo, io.stat and cpu.stat parsing", () => {
  assert.deepEqual(host.parseMeminfo("MemTotal:  8000 kB\nMemAvailable: 4000 kB\nbogus\n"), { MemTotal: 8000, MemAvailable: 4000 });
  assert.deepEqual(host.parseIoStat("8:0 rbytes=100 wbytes=200 rios=1 wios=2\n8:16 rbytes=5 wbytes=7 rios=0 wios=1\n"), [105, 207]);
  assert.deepEqual(host.parseKv("usage_usec 10\nuser_usec 7\nsystem_usec 3\nbad line here\n"), { usage_usec: 10, user_usec: 7, system_usec: 3 });
});

test("disk kind from lsblk -J -s (the deepest disk)", () => {
  const ssd = JSON.stringify({ blockdevices: [{ name: "sda2", type: "part", children: [{ name: "sda", type: "disk", rota: false, model: " Samsung SSD ", tran: "sata" }] }] });
  assert.deepEqual(host.diskFromLsblk(ssd), { model: "Samsung SSD", transport: "sata", kind: "ssd" });
  const hdd = JSON.stringify({ blockdevices: [{ name: "sdb", type: "disk", rota: "1", model: "WD", tran: "sata" }] });
  assert.equal(host.diskFromLsblk(hdd).kind, "hdd");
  const nvme = JSON.stringify({ blockdevices: [{ name: "nvme0n1", type: "disk", rota: false, model: "x", tran: null }] });
  assert.equal(host.diskFromLsblk(nvme).kind, "nvme");
  assert.deepEqual(host.diskFromLsblk("not json"), { kind: "unknown" });
  assert.deepEqual(host.diskFromLsblk(""), { kind: "unknown" });
});

test("default route: prefsrc, address fallback, nothing", () => {
  assert.deepEqual(host.parseDefaultRoute('[{"dev":"wlp2s0","gateway":"192.168.77.1","prefsrc":"192.168.77.20"}]', () => "[]"),
    ["wlp2s0", "192.168.77.1", "192.168.77.20"]);
  assert.deepEqual(host.parseDefaultRoute('[{"dev":"eth0","gateway":"10.0.0.1"}]', () => '[{"addr_info":[{"local":"10.0.0.5"}]}]'),
    ["eth0", "10.0.0.1", "10.0.0.5"]);
  assert.deepEqual(host.parseDefaultRoute("[]", () => "[]"), [null, null, null]);
  assert.deepEqual(host.parseDefaultRoute("garbage", () => "[]"), [null, null, null]);
});

test("link speed parsing", () => {
  assert.equal(host.parseIwBitrate("Connected\n\ttx bitrate: 433.3 MBit/s VHT-MCS 9"), 433.3);
  assert.equal(host.parseIwBitrate("Not connected."), null);
  assert.equal(host.parseSysSpeed("1000"), 1000);
  assert.equal(host.parseSysSpeed("-1"), null);
  assert.equal(host.parseSysSpeed(""), null);
  assert.deepEqual(host.linkInfo(null), { type: "unknown" });
});

test("fio numbers, os-release, neighbours, host IPs", () => {
  assert.deepEqual(host.fioNumbers(JSON.stringify({ jobs: [{ read: { iops: 10.5, bw: 2048 }, write: { iops: 3.5, bw: 1536 } }] })),
    { read_iops: 10, write_iops: 4, read_mbps: 2, write_mbps: 1.5 });
  assert.equal(host.fioNumbers("{}"), null);
  assert.deepEqual(host.parseOsRelease('NAME="Ubuntu"\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04.1 LTS"\nID=ubuntu\n'),
    { NAME: "Ubuntu", VERSION_ID: "26.04", PRETTY_NAME: "Ubuntu 26.04.1 LTS", ID: "ubuntu" });
  assert.deepEqual(host.parseNeighbors(JSON.stringify([
    { dst: "192.168.77.1", state: ["REACHABLE"] }, { dst: "192.168.77.9", state: ["FAILED"] }, { dst: "192.168.77.5", state: ["STALE"] },
  ])), ["192.168.77.1", "192.168.77.5"]);
  assert.deepEqual(host.parseNeighbors("x"), []);
  assert.deepEqual(host.parseHostIps(JSON.stringify([{ addr_info: [{ local: "127.0.0.1" }] }, { addr_info: [{ local: "10.0.0.5" }] }])), ["10.0.0.5"]);
});

test("sweep list: the host's subnet, capped at a /24", () => {
  assert.equal(host.sweepList("192.168.77.20", 16).length, 254);
  assert.equal(host.sweepList("192.168.77.20", 24)[0], "192.168.77.1");
  assert.equal(host.sweepList("192.168.77.20", 24).at(-1), "192.168.77.254");
  assert.deepEqual(host.sweepList("10.0.0.5", 30), ["10.0.0.5", "10.0.0.6"]);
  assert.deepEqual(host.sweepList("10.0.0.5", 31), ["10.0.0.4", "10.0.0.5"]);
  assert.deepEqual(host.sweepList("10.0.0.5", 32), ["10.0.0.5"]);
  assert.deepEqual(host.sweepList(null, 24), []);
});

test("profile id ignores software and speed, changes with hardware", () => {
  const p = { cpu: { model: "i7", threads: 4 }, ram_gib: 7.1, disk: { model: "SSD", kind: "ssd" },
    net: { type: "wifi", github_download_mbps: 50 }, software: { kernel: "a" } };
  const q = { ...p, net: { type: "wifi", github_download_mbps: 90 }, software: { kernel: "b" } };
  assert.equal(host.profileId(p), host.profileId(q));
  assert.notEqual(host.profileId(p), host.profileId({ ...p, disk: { model: "NVMe", kind: "nvme" } }));
});

test("profile id is byte-compatible with the Python harness", () => {
  // The real WSL dev profile: results before and after the port group under one id.
  const real = JSON.parse(readFileSync(join(BENCH, "tests", "fixtures", "results", "wsl-dev", "618c64e1e795", "profile.json"), "utf8"));
  assert.equal(host.profileId(real), "618c64e1e795");
  // Ids Python computed for edge inputs: non-ASCII model, quotes and
  // backslashes, ties in round(ram_gib) (14.5 -> 14, 15.5 -> 16), missing fields.
  for (const [profile, id] of JSON.parse(readFileSync(fixture("python-profile-ids.json"), "utf8"))) {
    assert.equal(host.profileId(profile), id, JSON.stringify(profile));
  }
});

test("power supply, cgroup dir, MACs, throttle and temperature from sysfs-like trees", (t) => {
  const d = tmp(t);
  mkdirSync(join(d, "ps", "AC0"), { recursive: true });
  writeFileSync(join(d, "ps", "AC0", "online"), "1\n");
  assert.equal(host.onAc(join(d, "ps")), true);
  writeFileSync(join(d, "ps", "AC0", "online"), "0\n");
  assert.equal(host.onAc(join(d, "ps")), null); // Python: any(...) or None
  assert.equal(host.onAc(join(d, "missing")), null);

  mkdirSync(join(d, "cg", "system.slice", "docker-abc.scope"), { recursive: true });
  assert.equal(host.cgroupDirFromProc("0::/system.slice/docker-abc.scope\n", join(d, "cg")), join(d, "cg", "system.slice", "docker-abc.scope"));
  assert.equal(host.cgroupDirFromProc("0::/gone\n", join(d, "cg")), null);
  assert.equal(host.cgroupDirFromProc("1:name=systemd:/x\n", join(d, "cg")), null);

  for (const [i, mac] of [["eth0", "aa:bb:cc:dd:ee:ff"], ["lo", "00:00:00:00:00:00"]]) {
    mkdirSync(join(d, "net", i), { recursive: true });
    writeFileSync(join(d, "net", i, "address"), `${mac}\n`);
  }
  assert.deepEqual(host.hostMacs(join(d, "net")), ["aa:bb:cc:dd:ee:ff"]);

  mkdirSync(join(d, "cpu", "cpu0", "thermal_throttle"), { recursive: true });
  writeFileSync(join(d, "cpu", "cpu0", "thermal_throttle", "core_throttle_count"), "3\n");
  writeFileSync(join(d, "cpu", "cpu0", "thermal_throttle", "package_throttle_count"), "2\n");
  assert.equal(host.throttleCount(join(d, "cpu")), 5);
  assert.equal(host.throttleCount(join(d, "nope")), 0);

  for (const [z, v] of [["thermal_zone0", "45000"], ["thermal_zone1", "61500"]]) {
    mkdirSync(join(d, "th", z), { recursive: true });
    writeFileSync(join(d, "th", z, "temp"), v);
  }
  assert.equal(host.maxTempC(join(d, "th")), 61.5);
  assert.equal(host.maxTempC(join(d, "nope")), null);
  assert.deepEqual(host.netBytes(null), [0, 0]);
});

test("host control ports: answered ports only, stops after `want`", async () => {
  const answering = new Set([22, 80, 443, 8080, 5000]);
  const tried: number[] = [];
  const probe = async (_ip: string, p: number) => { tried.push(p); return answering.has(p); };
  assert.deepEqual(await host.hostControlPorts("10.0.0.1", undefined, 1, 4, probe), [22, 80, 443, 8080]);
  assert.deepEqual(tried, [22, 53, 80, 443, 139, 445, 8080]); // stopped once it had 4
  assert.deepEqual(await host.hostControlPorts("10.0.0.1", [1, 2], 1, 4, async () => false), []);
});

test("tcpAnswers: a listener and a refusal both count as answered", async (t) => {
  const srv = createServer((s) => s.end()).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  t.after(() => srv.close());
  const port = (srv.address() as { port: number }).port;
  assert.equal(await host.tcpAnswers("127.0.0.1", port), true);
  // A port nobody listens on: the kernel refuses, which means "reachable".
  const free = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => free.once("listening", r));
  const freePort = (free.address() as { port: number }).port;
  await new Promise((r) => free.close(r));
  assert.equal(await host.tcpAnswers("127.0.0.1", freePort), true);
});

test("Sampler reads a cgroup and returns the same metric names as before", (t) => {
  const d = tmp(t);
  writeFileSync(join(d, "memory.peak"), String(512 * 1024 * 1024));
  writeFileSync(join(d, "cpu.stat"), "usage_usec 3000000\nuser_usec 2500000\nsystem_usec 500000\n");
  writeFileSync(join(d, "io.stat"), "8:0 rbytes=1048576 wbytes=2097152 rios=1 wios=1\n");
  const s = new host.Sampler(null);
  s.attach(d);
  s.sample();
  const m = s.finish();
  assert.deepEqual(Object.keys(m).sort(), ["cgroup_found", "cpu_sys_s", "cpu_user_s", "disk_read_mib", "disk_write_mib",
    "host_mem_delta_peak_mib", "max_temp_c", "mem_peak_mib", "net_in_mib", "net_out_mib", "throttle_events"]);
  assert.equal(m.cgroup_found, true);
  assert.equal(m.mem_peak_mib, 512);
  assert.equal(m.cpu_user_s, 2.5);
  assert.equal(m.cpu_sys_s, 0.5);
  assert.equal(m.disk_read_mib, 1);
  assert.equal(m.disk_write_mib, 2);
  // Without a cgroup: nulls, not zeros, for what wasn't measured.
  const e = new host.Sampler(null).finish();
  assert.equal(e.cgroup_found, false);
  assert.equal(e.mem_peak_mib, null);
  assert.equal(e.cpu_user_s, null);
});

test("Sampler start/finish stops its timer (the process can exit)", () => {
  const s = new host.Sampler(null);
  s.start();
  assert.notEqual(s.timer, null);
  s.finish();
  assert.equal(s.timer, null);
});

// ------------------------------------------------------------------ the parts that read the real machine (read-only)

import { createServer as createHttpServer } from "node:http";
import { isRoot } from "../lib/util.ts";

test("parseLscpu", () => {
  assert.deepEqual(host.parseLscpu("Architecture:  x86_64\nModel name: X: Y\nno colon\n"), { Architecture: "x86_64", "Model name": "X: Y" });
});

test("defaultRoute, ifacePrefix, diskInfo, toolVersion, cgroupDirForPid on this machine", () => {
  const [dev, gw, src] = host.defaultRoute();
  for (const v of [dev, gw, src]) assert.ok(v === null || typeof v === "string");
  if (dev && src) assert.ok(host.ifacePrefix(dev, src) >= 0 && host.ifacePrefix(dev, src) <= 32);
  assert.equal(host.ifacePrefix("sdrr-no-such-iface", "1.2.3.4"), 24);
  const d = host.diskInfo(tmpdir());
  assert.equal(d.path, tmpdir());
  assert.ok(["hdd", "ssd", "nvme", "unknown"].includes(String(d.kind)));
  assert.equal(host.toolVersion(["sdrr-no-such-tool"]), null);
  assert.equal(host.toolVersion(["sh", "-c", "printf 'v1\\nv2\\n'"]), "v1");
  const cg = host.cgroupDirForPid(String(process.pid));
  assert.ok(cg === null || cg.startsWith("/sys/fs/cgroup"));
  assert.equal(host.cgroupDirForPid("999999999"), null);
});

test("githubDownloadMbps: measures a download, null when unreachable", async (t) => {
  const srv = createHttpServer((_q, r) => { r.end(Buffer.alloc(256 * 1024)); }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/x`;
  const mbps = await host.githubDownloadMbps(url);
  assert.ok(typeof mbps === "number" && mbps > 0, String(mbps));
  assert.equal(await host.githubDownloadMbps("http://127.0.0.1:1/x"), null);
});

test("fioBaseline is null without fio; dropPageCache needs root", () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try { assert.equal(host.fioBaseline(tmpdir()), null); } finally { process.env.PATH = path; }
  if (!isRoot()) assert.equal(host.dropPageCache(), false);
});

test("collectProfile (no fio): every field, and the id is computed from it", async (t) => {
  const srv = createHttpServer((_q, r) => { r.end("x"); }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  t.after(() => srv.close());
  const p = await host.collectProfile(tmpdir(), `http://127.0.0.1:${(srv.address() as { port: number }).port}/`, false);
  assert.deepEqual(Object.keys(p).sort(), ["cpu", "disk", "hostname", "net", "power", "profile_id", "ram_gib", "software", "swap_gib"]);
  assert.equal(p.profile_id, host.profileId(p));
  assert.ok(p.ram_gib > 0);
  assert.equal(p.disk.fio_host, undefined);
  assert.deepEqual(Object.keys(p.software).sort(), ["docker", "kata", "kernel", "os", "runsc"]);
});
