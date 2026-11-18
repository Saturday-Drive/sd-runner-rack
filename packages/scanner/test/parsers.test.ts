/**
 * Parser tests. The arp.exe / ipconfig.exe samples keep the exact shape of
 * real output from a French Windows 11 host (CP850, read as latin1, with the
 * non-breaking space before ":" decoding to "\xff"), as captured in
 * deviceRack; the addresses and MACs are replaced with neutral ones.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArpExe, parseDefaultGateways, parseIpconfig, parseIpNeigh, parseWslNetworkingMode } from "../src/index.ts";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli", "test", "fixtures", "wsl-dev");

test("ip neigh: keeps live IPv4 neighbours with a MAC", () => {
  const json = JSON.stringify([
    { dst: "192.168.77.1", dev: "eth0", lladdr: "AA:BB:CC:00:00:01", state: ["REACHABLE"] },
    { dst: "192.168.77.20", dev: "eth0", lladdr: "aa:bb:cc:00:00:20", state: ["STALE"] },
    { dst: "192.168.77.21", dev: "eth0", state: ["FAILED"] },
    { dst: "192.168.77.22", dev: "eth0", lladdr: "aa:bb:cc:00:00:22", state: ["INCOMPLETE"] },
    { dst: "fe80::1", dev: "eth0", lladdr: "aa:bb:cc:00:00:02", state: ["REACHABLE"] },
    { dst: "224.0.0.251", dev: "eth0", lladdr: "01:00:5e:00:00:fb", state: ["PERMANENT"] },
  ]);
  assert.deepEqual(parseIpNeigh(json), [
    { ip: "192.168.77.1", mac: "aa:bb:cc:00:00:01", dev: "eth0" },
    { ip: "192.168.77.20", mac: "aa:bb:cc:00:00:20", dev: "eth0" },
  ]);
});

test("ip neigh: garbage, non-arrays and wrong types give nothing (untrusted input)", () => {
  assert.deepEqual(parseIpNeigh("not json"), []);
  assert.deepEqual(parseIpNeigh('{"dst":"1.2.3.4"}'), []);
  assert.deepEqual(parseIpNeigh('[{"dst":5,"dev":"eth0","lladdr":"aa:bb:cc:00:00:01"}]'), []);
});

test("ip neigh: the real output captured on the dev box parses", () => {
  const rows = parseIpNeigh(readFileSync(join(FIX, "ip-neigh.json"), "utf8"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.dev, "eth0");
});

const ARP_FR = [
  "",
  "Interface\xff: 192.168.77.150 --- 0x11",
  "  Adresse Internet      Adresse physique      Type",
  "  192.168.77.1          aa-bb-cc-00-00-01     dynamique ",
  "  192.168.77.106        aa-bb-cc-00-01-06     dynamique ",
  "  192.168.77.255        ff-ff-ff-ff-ff-ff     statique  ",
  "  224.0.0.22            01-00-5e-00-00-16     statique  ",
  "  224.0.0.251           01-00-5e-00-00-fb     statique  ",
  "  255.255.255.255       ff-ff-ff-ff-ff-ff     statique  ",
  "",
  "Interface\xff: 172.22.96.1 --- 0x1a",
  "  Adresse Internet      Adresse physique      Type",
  "  172.22.96.204         00-15-5d-00-00-04     dynamique ",
  "  172.22.111.255        ff-ff-ff-ff-ff-ff     statique  ",
  "  239.255.255.250       01-00-5e-7f-ff-fa     statique  ",
].join("\n");

test("arp.exe: localized output, drops multicast and broadcast", () => {
  assert.deepEqual(parseArpExe(ARP_FR), [
    { ifaceIp: "192.168.77.150", ip: "192.168.77.1", mac: "aa:bb:cc:00:00:01" },
    { ifaceIp: "192.168.77.150", ip: "192.168.77.106", mac: "aa:bb:cc:00:01:06" },
    { ifaceIp: "172.22.96.1", ip: "172.22.96.204", mac: "00:15:5d:00:00:04" },
  ]);
});

test("arp.exe: English output parses the same way; rows before any interface are ignored", () => {
  const en = "  10.0.0.9   00-11-22-33-44-99   dynamic\nInterface: 10.0.0.5 --- 0x7\n  Internet Address      Physical Address      Type\n  10.0.0.1              00-11-22-33-44-55     dynamic   \n";
  assert.deepEqual(parseArpExe(en), [{ ifaceIp: "10.0.0.5", ip: "10.0.0.1", mac: "00:11:22:33:44:55" }]);
});

test("ipconfig.exe: address/mask/gateway triples, French and IPv6-first gateway", () => {
  const fr = [
    "Carte Ethernet vEthernet (WSL (Hyper-V firewall)) :",
    "   Adresse IPv6 de liaison locale. . . . .: fe80::5d1:2c3:4d5:6e7%26",
    "   Adresse IPv4. . . . . . . . . . . . . .: 172.22.96.1",
    "   Masque de sous-réseau. . . . . . . . . : 255.255.240.0",
    "   Passerelle par défaut. . . . . . . . . :",
    "",
    "Carte réseau sans fil Wi-Fi :",
    "   Adresse IPv4. . . . . . . . . . . . . .: 192.168.77.150",
    "   Masque de sous-réseau. . . . . . . . . : 255.255.255.0",
    "   Passerelle par défaut. . . . . . . . . : 192.168.77.1",
    "",
    "Ethernet adapter Ethernet 2:",
    "   IPv4 Address. . . . . . . . . . . : 10.1.2.3(Preferred)",
    "   Subnet Mask . . . . . . . . . . . : 255.255.252.0",
    "   Default Gateway . . . . . . . . . : fe80::1%12",
    "                                       10.1.0.1",
  ].join("\n");
  assert.deepEqual(parseIpconfig(fr), [
    { ip: "172.22.96.1", prefix: 20, gateway: undefined },
    { ip: "192.168.77.150", prefix: 24, gateway: "192.168.77.1" },
    { ip: "10.1.2.3", prefix: 22, gateway: "10.1.0.1" },
  ]);
  assert.deepEqual(parseIpconfig("   IPv4: 10.0.0.2\n   Mask: 255.0.255.0\n"), [], "non-contiguous mask is skipped");
});

test("default gateways and WSL networking mode", () => {
  assert.deepEqual(parseDefaultGateways(readFileSync(join(FIX, "ip-route-default.json"), "utf8")), ["172.22.96.1"]);
  assert.deepEqual(parseDefaultGateways("[{}]"), []);
  assert.deepEqual(parseDefaultGateways("nope"), []);
  assert.deepEqual(parseDefaultGateways('{"gateway":"1.2.3.4"}'), []);
  assert.equal(parseWslNetworkingMode("NAT\n"), "nat");
  assert.equal(parseWslNetworkingMode("mirrored"), "mirrored");
  assert.equal(parseWslNetworkingMode("something new"), "unknown");
});
