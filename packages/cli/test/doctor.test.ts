import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardwareFacts } from "@sdrr/shared";
import { formatDoctor, NET_BENCH_URL, profileOf, runDoctor } from "../src/doctor/index.ts";
import { macosVerdict, ubuntuVerdict, UBUNTU_LTS_STANDARD_SUPPORT_END, windowsVerdict } from "../src/doctor/os-support.ts";
import { benchCpu, benchDisk } from "../src/sys.ts";
import { fakeSys, ok, s5Like, wslDev } from "./helpers.ts";

type Report = Awaited<ReturnType<typeof runDoctor>>;
const byId = (r: Report) => Object.fromEntries(r.checks.map((c) => [c.id, c]));

test("WSL dev box (recorded): not a rack host; hardware still reported", async () => {
  const r = await runDoctor(wslDev(), { bench: false });
  assert.equal(r.ready, false);
  const c = byId(r);
  assert.equal(c.os!.status, "fail");
  assert.match(c.os!.detail, /WSL isn't a rack host/);
  assert.equal(c.arch!.status, "ok");
  assert.equal(c.disk!.status, "ok");
  assert.equal(c.ssd!.status, "warn", "WSL's virtual disk reports rotational");
  assert.equal(c.network!.status, "ok", "eth0 is wired");
  assert.equal(c.sleep!.status, "warn", "static, not masked");
  assert.equal(c.updates, undefined, "update check only on a real Ubuntu host");
  assert.deepEqual(r.facts, { arch: "x64", cpus: 20, ram_gib: 7.7, x64_level: "v3", ssd: false, flavors: [] });
  assert.deepEqual(r.labels, ["self-hosted", "sd-rack", "linux", "x64", "cpus-20", "ram-8gb", "x64-v3"]);
  assert.equal(r.bench, null);
});

test("s5-like native Ubuntu: ready; warns only for Wi-Fi and sleep", async () => {
  const r = await runDoctor(s5Like(), { bench: false });
  assert.equal(r.ready, true);
  const c = byId(r);
  assert.equal(c.os!.status, "ok");
  assert.match(c.os!.detail, /security updates until 2031-05-31/);
  assert.equal(c.updates!.status, "ok");
  assert.equal(c.virtualization!.status, "ok");
  assert.equal(c.ssd!.status, "ok", "sda2 is a partition of a non-rotational disk");
  assert.equal(c.network!.status, "warn");
  assert.match(c.network!.detail, /wlp2s0 is Wi-Fi/);
  // 7.1 GiB x 1.2 = 8.5 -> the 8 GB tier: one slot, fine.
  assert.equal(c.ram!.status, "ok");
  assert.match(c.ram!.detail, /one job slot/);
  assert.equal(c.sleep!.status, "warn");
  assert.deepEqual(r.labels, ["self-hosted", "sd-rack", "linux", "x64", "cpus-4", "ram-8gb", "x64-v3", "ssd"]);
  assert.deepEqual(r.network, { iface: "wlp2s0", wired: false });
});

test("facts always pass the shared contract's validator (what the broker checks)", async () => {
  for (const sys of [wslDev(), s5Like(), s5Like({ arch: "arm64", files: { "/proc/meminfo": "MemTotal: 3900000 kB\n" } })]) {
    const r = await runDoctor(sys, { bench: false });
    assert.equal(hardwareFacts(r.facts).ok, true);
  }
});

test("hard requirements fail: 32-bit, under 3 GiB, under 60 GB free, unreadable disk", async () => {
  const cases: Array<[Parameters<typeof s5Like>[0], string, RegExp]> = [
    [{ arch: "ia32" }, "arch", /no 32-bit builds/],
    [{ files: { "/proc/meminfo": "MemTotal:        2900000 kB\n" } }, "ram", /2.8 GiB: below the 3 GiB minimum/],
    [{ freeBytes: 40e9 }, "disk", /40 GB free/],
    [{ freeBytes: null }, "disk", /can't read free space/],
  ];
  for (const [over, id, want] of cases) {
    const r = await runDoctor(s5Like(over), { bench: false });
    assert.equal(r.ready, false, id);
    assert.equal(byId(r)[id]!.status, "fail", id);
    assert.match(byId(r)[id]!.detail, want, id);
  }
});

test("4 GB machine: allowed but warned (one slot, tight); 16 GB: two slots", async () => {
  const four = await runDoctor(s5Like({ files: { "/proc/meminfo": "MemTotal:        3900000 kB\n" } }), { bench: false });
  assert.equal(byId(four).ram!.status, "warn");
  assert.equal(four.ready, true);
  const sixteen = await runDoctor(s5Like({ files: { "/proc/meminfo": "MemTotal:        16300000 kB\n" } }), { bench: false });
  assert.match(byId(sixteen).ram!.detail, /two job slots/);
});

test("E2E (img-wp-e2e): doctor says whether this machine can take E2E jobs, at the 8 GB class boundary, and why not", async () => {
  const at = async (kb: number) => await runDoctor(s5Like({ files: { "/proc/meminfo": `MemTotal:        ${kb} kB\n` } }), { bench: false });
  for (const [kb, gib, cls] of [[6920000, "6.6", 4], [3392836, "3.2", 2]] as const) {
    const r = await at(kb);
    const e2e = byId(r).e2e!;
    assert.equal(e2e.status, "warn", `${gib} GiB`);
    assert.match(e2e.detail, new RegExp(`no E2E jobs here: .*needs the 8 GB RAM class; this machine \\(${gib.replace(".", "\\.")} GiB\\) is in the ${cls} GB class`));
    assert.match(e2e.fix!, /8 GB RAM class/);
    assert.equal(r.ready, true, "never blocks enrollment by itself");
  }
  for (const kb of [7025500, 7445232, 16300000]) {
    const e2e = byId(await at(kb)).e2e!;
    assert.equal(e2e.status, "ok", `${kb} kB`);
    assert.match(e2e.detail, /can take E2E jobs/);
  }
});

test("OS: other Ubuntu versions and other distros fail; an LTS past its support date fails", async () => {
  const jammy = await runDoctor(s5Like({ files: { "/etc/os-release": 'ID=ubuntu\nVERSION_ID="22.04"\nPRETTY_NAME="Ubuntu 22.04.5 LTS"\n' } }), { bench: false });
  assert.equal(byId(jammy).os!.status, "fail");
  const debian = await runDoctor(s5Like({ files: { "/etc/os-release": 'ID=debian\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13"\n' } }), { bench: false });
  assert.match(byId(debian).os!.detail, /Ubuntu 24\.04 or 26\.04 LTS only/);
  assert.equal(ubuntuVerdict("24.04", "Ubuntu 24.04", new Date("2029-05-31T12:00:00Z")).status, "ok", "last day still supported");
  assert.equal(ubuntuVerdict("24.04", "Ubuntu 24.04", new Date("2029-06-01T00:00:00Z")).status, "fail");
  assert.deepEqual(Object.keys(UBUNTU_LTS_STANDARD_SUPPORT_END), ["24.04", "26.04"]);
});

test("HDD, missing KVM, unattended upgrades off: warnings, not failures", async () => {
  const hdd = JSON.stringify({ blockdevices: [{ name: "sda", rota: true, type: "disk", children: [{ name: "sda2", rota: true, type: "part" }] }] });
  const r = await runDoctor(s5Like({
    exists: ["/sys/class/net/wlp2s0/wireless"], // no /dev/kvm
    files: { "/etc/apt/apt.conf.d/20auto-upgrades": 'APT::Periodic::Unattended-Upgrade "0";\n' },
    commands: { "lsblk -J -b -o NAME,ROTA,TYPE,SIZE,MODEL,MOUNTPOINTS": ok(hdd) },
  }), { bench: false });
  const c = byId(r);
  assert.equal(c.ssd!.status, "warn");
  assert.match(c.ssd!.detail, /spinning disk/);
  assert.equal(c.virtualization!.status, "warn");
  assert.match(c.virtualization!.detail, /\/dev\/kvm is missing/);
  assert.equal(c.updates!.status, "warn");
  assert.equal(r.ready, true);
  assert.ok(!r.labels.includes("ssd"));
});

test("macOS and Windows: read-only advice, never 'ready' in v1", async () => {
  for (const [ver, status, re] of [["14.6.1", "warn", /from v1\.1/], ["13.7", "fail", /no longer gets security updates/]] as const) {
    const r = await runDoctor(fakeSys({ platform: "darwin", arch: "arm64", commands: { "sw_vers -productVersion": ok(ver) } }), { bench: false });
    assert.equal(byId(r).os!.status, status);
    assert.match(byId(r).os!.detail, re);
    assert.equal(r.facts.arch, "arm64");
  }
  assert.equal(macosVerdict(null).status, "fail");
  const win11 = await runDoctor(fakeSys({ platform: "win32", release: "10.0.26100" }), { bench: false });
  assert.equal(byId(win11).os!.status, "warn");
  const win10 = await runDoctor(fakeSys({ platform: "win32", release: "10.0.19045" }), { bench: false });
  assert.equal(byId(win10).os!.status, "fail");
  assert.equal(win10.ready, false);
  assert.match(windowsVerdict(19045).fix!, /Install Ubuntu/);
});

test("benchmark: off with bench:false; on by default; network only with net:true", async () => {
  const r = await runDoctor(s5Like());
  assert.deepEqual(r.bench, { cpu_sha256_mbps: 512, disk_write_mbps: 300, net_download_mbitps: null });
  const urls: string[] = [];
  const sys = s5Like();
  sys.benchNet = async (url) => { urls.push(url); return 42; };
  const n = await runDoctor(sys, { net: true });
  assert.equal(n.bench!.net_download_mbitps, 42);
  assert.deepEqual(urls, [NET_BENCH_URL], "only the pinned GitHub URL");
});

test("doctor only reads: every command it runs is on the read-only list", async () => {
  const sys = s5Like();
  await runDoctor(sys, { bench: false });
  const readOnly = [/^findmnt -J -T /, /^lsblk -J /, /^ip -j route show default$/, /^systemctl is-enabled /, /^sw_vers /];
  for (const cmd of sys.ran) assert.ok(readOnly.some((re) => re.test(cmd)), `unexpected command: ${cmd}`);
});

test("formatDoctor: one line per check, fixes for non-ok, labels and the next step", async () => {
  const text = formatDoctor(await runDoctor(s5Like()));
  assert.match(text, /^sdrr doctor: Ubuntu 26\.04\.1 LTS, Intel\(R\) Core\(TM\) i7-7500U/);
  assert.match(text, /\[warn\] Wired network: wlp2s0 is Wi-Fi\n\s+Wi-Fi drops/);
  assert.match(text, /\[ok  \] SSD/);
  assert.match(text, /benchmark: CPU 512 MB\/s/);
  assert.match(text, /labels it would get: self-hosted, sd-rack, linux, x64, cpus-4, ram-8gb, x64-v3, ssd/);
  assert.match(text, /Ready: .*\.\/setup\.sh/);
  const bad = formatDoctor(await runDoctor(wslDev(), { bench: false }));
  assert.match(bad, /\[FAIL\] Host OS/);
  assert.match(bad, /Not ready/);
});

test("profileOf: hardware profile without the checks", async () => {
  const p = profileOf(await runDoctor(s5Like(), { bench: false }));
  assert.deepEqual(Object.keys(p), ["schema", "os", "cpu", "disk", "network", "facts", "labels", "bench"]);
});

test("real benchmarks run and clean up after themselves", () => {
  assert.ok(benchCpu(30) > 0);
  const dir = mkdtempSync(join(tmpdir(), "sdrr-bench-test-"));
  try {
    const mbps = benchDisk(dir, 2);
    assert.ok(mbps !== null && mbps > 0);
    assert.deepEqual(readdirSync(dir), [], "the benchmark file and its folder are gone");
    assert.equal(benchDisk(join(dir, "does-not-exist"), 1), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("low-memory machine (the Aspire V3-371's 3.2 GiB): warned, not refused; one slot, sd-rack-small instead of sd-rack", async () => {
  const r = await runDoctor(s5Like({ files: { "/proc/meminfo": "MemTotal:        3392836 kB\n" } }), { bench: false });
  const ram = byId(r).ram!;
  assert.equal(ram.status, "warn");
  assert.match(ram.detail, /3\.2 GiB: a low-memory machine\. One small job slot, labelled sd-rack-small instead of sd-rack/);
  assert.match(ram.detail, /no package mirrors/);
  assert.equal(r.ready, true);
  assert.ok(r.labels.includes("sd-rack-small") && r.labels.includes("ram-2gb"), r.labels.join(","));
  assert.ok(!r.labels.includes("sd-rack"), "never sd-rack: normal jobs can't land here");
  // Exactly the floor is small; just under it fails.
  const floor = await runDoctor(s5Like({ files: { "/proc/meminfo": `MemTotal:        ${3 * 1024 * 1024} kB\n` } }), { bench: false });
  assert.equal(byId(floor).ram!.status, "warn");
  const under = await runDoctor(s5Like({ files: { "/proc/meminfo": "MemTotal:        3093299 kB\n" } }), { bench: false }); // 2.95 -> 2.9 GiB
  assert.equal(byId(under).ram!.status, "fail");
  assert.equal(under.ready, false);
});
