import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import {
  intToIpv4, ipv4ToInt, isIpv4, isNonDeviceIpv4, isPrivateIpv4, mapLimit, maskToPrefix, normalizeMac, probeTcp,
  subnetHosts, sweep, sweepTargets,
} from "../src/index.ts";

test("ipv4 parsing round-trips and rejects garbage", () => {
  assert.equal(intToIpv4(ipv4ToInt("192.168.77.20")), "192.168.77.20");
  assert.equal(ipv4ToInt("255.255.255.255"), 0xffffffff);
  assert.throws(() => ipv4ToInt("300.1.1.1"));
  assert.ok(isIpv4("10.0.0.1"));
  assert.ok(!isIpv4("10.0.0"));
  assert.ok(!isIpv4("10.0.0.256"));
});

test("maskToPrefix", () => {
  assert.equal(maskToPrefix("255.255.255.0"), 24);
  assert.equal(maskToPrefix("255.255.240.0"), 20);
  assert.equal(maskToPrefix("255.255.255.252"), 30);
  assert.equal(maskToPrefix("0.0.0.0"), 0);
  assert.equal(maskToPrefix("255.0.255.0"), null, "non-contiguous");
  assert.equal(maskToPrefix("nope"), null);
});

test("subnetHosts excludes network/broadcast; /31 and /32 edge cases", () => {
  const h24 = subnetHosts("192.168.77.150", 24);
  assert.equal(h24.length, 254);
  assert.equal(h24[0], "192.168.77.1");
  assert.equal(h24.at(-1), "192.168.77.254");
  assert.deepEqual(subnetHosts("10.0.0.1", 30), ["10.0.0.1", "10.0.0.2"]);
  assert.deepEqual(subnetHosts("10.0.0.1", 31), ["10.0.0.0", "10.0.0.1"]);
  assert.deepEqual(subnetHosts("10.0.0.1", 32), []);
});

test("sweepTargets narrows big subnets to the local /24", () => {
  assert.equal(sweepTargets("10.1.2.3", 22).hosts.length, 1022);
  assert.equal(sweepTargets("10.1.2.3", 22).narrowed, false);
  const big = sweepTargets("10.1.2.3", 16);
  assert.equal(big.narrowed, true);
  assert.equal(big.hosts[0], "10.1.2.1");
  assert.equal(big.hosts.length, 254);
});

test("normalizeMac drops multicast, broadcast and zero", () => {
  assert.equal(normalizeMac("AA-BB-CC-00-11-22"), "aa:bb:cc:00:11:22");
  assert.equal(normalizeMac("01-00-5e-00-00-fb"), null);
  assert.equal(normalizeMac("ff:ff:ff:ff:ff:ff"), null);
  assert.equal(normalizeMac("00:00:00:00:00:00"), null);
  assert.equal(normalizeMac("garbage"), null);
  assert.equal(normalizeMac(undefined), null);
});

test("isPrivateIpv4: only RFC 1918", () => {
  assert.ok(isPrivateIpv4("192.168.77.1"));
  assert.ok(isPrivateIpv4("172.22.96.1"));
  assert.ok(isPrivateIpv4("10.255.0.1"));
  assert.ok(!isPrivateIpv4("172.32.0.1"));
  assert.ok(!isPrivateIpv4("100.64.0.1"));
  assert.ok(!isPrivateIpv4("8.8.8.8"));
});

test("isNonDeviceIpv4: multicast, broadcast, link-local, 0/8", () => {
  for (const ip of ["224.0.0.251", "239.255.255.250", "255.255.255.255", "169.254.1.1", "0.0.0.0", "nope"]) {
    assert.ok(isNonDeviceIpv4(ip), ip);
  }
  assert.ok(!isNonDeviceIpv4("192.168.77.20"));
});

test("mapLimit keeps order and never exceeds the limit", async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, n));
    inFlight--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.ok(peak <= 2);
  assert.deepEqual(await mapLimit([], 4, async (n: number) => n), []);
});

test("sweep keeps only hosts that answered (open or closed)", async () => {
  const states: Record<string, "open" | "closed" | "timeout" | "unreachable"> = { a: "open", b: "closed", c: "timeout", d: "unreachable" };
  const alive = await sweep(["a", "b", "c", "d"], { timeoutMs: 1, concurrency: 2, probe: async (h) => states[h]! });
  assert.deepEqual([...alive], [["a", "open"], ["b", "closed"]]);
});

test("probeTcp distinguishes open and closed, and NEVER sends a byte", async () => {
  // The scanner's promise: it connects, nothing more. A server that records
  // whatever it receives must get zero bytes (no banner request, no login).
  let received = 0;
  const sockets: Socket[] = [];
  const server = createServer((s) => {
    sockets.push(s);
    s.on("data", (d) => { received += d.length; });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  assert.equal(await probeTcp("127.0.0.1", port, 1000), "open");
  // Give any (buggy) write time to arrive before checking.
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(received, 0);
  for (const s of sockets) s.destroy();
  server.close();
  await new Promise((r) => server.once("close", r));
  assert.equal(await probeTcp("127.0.0.1", port, 1000), "closed");
});
