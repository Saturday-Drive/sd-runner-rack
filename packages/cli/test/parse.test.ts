import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isWslKernel, macosMajor, parseCpuinfo, parseDefaultDev, parseFindmntSource, parseMeminfoGib, parseOsRelease, sleepDisabled,
  sourceIsRotational, unattendedUpgradesOn, windowsBuild, x86Level,
} from "../src/doctor/parse.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "wsl-dev");
const fx = (n: string) => readFileSync(join(FIX, n), "utf8");

test("cpuinfo (recorded): model, threads, flags", () => {
  const c = parseCpuinfo(fx("proc-cpuinfo.txt"));
  assert.equal(c.model, "13th Gen Intel(R) Core(TM) i7-13800H");
  assert.equal(c.threads, 20);
  assert.ok(c.flags.has("avx2"));
  assert.equal(x86Level(c.flags), "v3");
});

test("cpuinfo: arm64 'Features' line, and garbage", () => {
  const arm = parseCpuinfo("processor\t: 0\nFeatures\t: fp asimd evtstrm crc32\nprocessor\t: 1\nModel\t: Raspberry Pi 5 Model B Rev 1.0\n");
  assert.equal(arm.threads, 2);
  assert.ok(arm.flags.has("asimd"));
  assert.equal(arm.model, "Raspberry Pi 5 Model B Rev 1.0");
  assert.deepEqual(parseCpuinfo("garbage"), { model: "unknown", threads: 0, flags: new Set() });
});

test("x86Level: cumulative; a missing v2 flag stops at v1 even with v3 flags", () => {
  const v2 = ["cx16", "lahf_lm", "popcnt", "sse4_1", "sse4_2", "ssse3"];
  const v3 = ["avx", "avx2", "bmi1", "bmi2", "f16c", "fma", "abm", "movbe", "xsave"];
  assert.equal(x86Level(new Set()), "v1");
  assert.equal(x86Level(new Set(v2)), "v2");
  assert.equal(x86Level(new Set([...v2, ...v3])), "v3");
  assert.equal(x86Level(new Set(v3)), "v1");
  assert.equal(x86Level(new Set([...v2, ...v3, "avx512f", "avx512bw", "avx512cd", "avx512dq", "avx512vl"])), "v4");
});

test("meminfo (recorded) and garbage", () => {
  assert.equal(parseMeminfoGib(fx("proc-meminfo.txt")), 7.7);
  assert.equal(parseMeminfoGib("MemTotal:        7445232 kB\n"), 7.1);
  assert.equal(parseMeminfoGib("nope"), null);
});

test("os-release (recorded) with quotes", () => {
  const o = parseOsRelease(fx("os-release.txt"));
  assert.equal(o.id, "ubuntu");
  assert.equal(o.versionId, "26.04");
  assert.match(o.pretty, /^Ubuntu 26\.04/);
  assert.deepEqual(parseOsRelease(""), { id: "unknown", versionId: "", pretty: "unknown Linux" });
});

test("WSL detection: kernel string or WSL_DISTRO_NAME", () => {
  assert.equal(isWslKernel(fx("proc-version.txt"), {}), true);
  assert.equal(isWslKernel("Linux version 6.8.0-48-generic", {}), false);
  assert.equal(isWslKernel(null, { WSL_DISTRO_NAME: "Ubuntu" }), true);
});

test("disk: findmnt source + lsblk tree -> rotational, through partitions and LVM", () => {
  assert.equal(parseFindmntSource(fx("findmnt-varlib.json")), "/dev/sdd");
  assert.equal(sourceIsRotational(fx("lsblk.json"), "/dev/sdd"), true, "WSL's virtual disk reports ROTA=1");
  const tree = JSON.stringify({ blockdevices: [
    { name: "nvme0n1", rota: false, type: "disk", children: [{ name: "nvme0n1p3", rota: false, type: "part", children: [{ name: "ubuntu--vg-ubuntu--lv", rota: false, type: "lvm" }] }] },
    { name: "sdb", rota: "1", type: "disk", children: [{ name: "sdb1", rota: "1", type: "part" }] },
  ] });
  assert.equal(sourceIsRotational(tree, "/dev/nvme0n1p3"), false);
  assert.equal(sourceIsRotational(tree, "/dev/mapper/ubuntu--vg-ubuntu--lv"), false);
  assert.equal(sourceIsRotational(tree, "/dev/sdb1"), true, "string ROTA values from older lsblk");
  assert.equal(sourceIsRotational(tree, "/dev/sdz9"), null);
  assert.equal(sourceIsRotational("nope", "/dev/sda"), null);
  assert.equal(parseFindmntSource('{"filesystems":[{"source":"/dev/sda2[/@]"}]}'), "/dev/sda2", "btrfs subvolume suffix stripped");
  assert.equal(parseFindmntSource("nope"), null);
});

test("default route device (recorded) and garbage", () => {
  assert.equal(parseDefaultDev(fx("ip-route-default.json")), "eth0");
  assert.equal(parseDefaultDev("[]"), null);
  assert.equal(parseDefaultDev("nope"), null);
});

test("sleep is off only when all four targets are masked", () => {
  assert.equal(sleepDisabled("masked\nmasked\nmasked\nmasked\n"), true);
  assert.equal(sleepDisabled(fx("systemctl-sleep.txt")), false, "recorded: static on WSL");
  assert.equal(sleepDisabled("masked\nmasked\nenabled\nmasked\n"), false);
  assert.equal(sleepDisabled("masked\n"), false);
});

test("unattended upgrades (recorded) and variants", () => {
  assert.equal(unattendedUpgradesOn(fx("20auto-upgrades.txt")), true);
  assert.equal(unattendedUpgradesOn('APT::Periodic::Unattended-Upgrade "0";'), false);
  assert.equal(unattendedUpgradesOn(null), false);
});

test("macOS and Windows version parsing", () => {
  assert.equal(macosMajor("14.6.1\n"), 14);
  assert.equal(macosMajor("13"), 13);
  assert.equal(macosMajor("weird"), null);
  assert.equal(windowsBuild("10.0.26100"), 26100);
  assert.equal(windowsBuild("10.0.19045"), 19045);
  assert.equal(windowsBuild("6.1.7601"), null);
});
