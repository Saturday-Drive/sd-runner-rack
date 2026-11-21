/**
 * Issue #40 P1: the self-test's host-side controls (hostfacts.ts) are
 * measured all at once and cached for the current network only. Fakes only:
 * no socket is opened.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTROL_TTL_MS, ControlCache, HOST_CONTROLS, collectHostFacts, hostControlPorts, networkKey } from "../src/hostfacts.ts";
import type { Exec } from "../src/sys.ts";

/** A fake TCP control: `open` ports answer after 5 ms, the rest wait out the whole timeout (as a real drop does). */
function fakeProbe(open: (ip: string, port: number) => boolean) {
  const calls: Array<[string, number]> = [];
  let inFlight = 0, peak = 0;
  const probe = async (ip: string, port: number, timeoutMs = 1000) => {
    calls.push([ip, port]);
    inFlight++; peak = Math.max(peak, inFlight);
    const ok = open(ip, port);
    await new Promise((r) => setTimeout(r, ok ? 5 : Math.min(timeoutMs, 60)));
    inFlight--;
    return ok;
  };
  return { probe, calls, peak: () => peak };
}

test("P1: hostControlPorts tries every port at once and answers exactly what the one-by-one loop did", async () => {
  const ports = [22, 53, 80, 443, 139, 445, 8080, 5000];
  for (const openSet of [[], [22], [80, 443], [22, 53, 80, 443, 139], [5000, 8080, 445, 139, 443], [...ports]]) {
    for (const want of [1, 2, 4, 8]) {
      const f = fakeProbe((_ip, p) => openSet.includes(p));
      const got = await hostControlPorts("10.0.0.1", ports, f.probe, want, null);
      // The old sequential loop: in port order, stop at `want`.
      const old: number[] = [];
      for (const p of ports) { if (openSet.includes(p)) old.push(p); if (old.length >= want) break; }
      assert.deepEqual(got, old, `open ${openSet} want ${want}`);
      assert.equal(f.peak(), ports.length, "all ports in flight together");
    }
  }
  // Time: one timeout, not one per port (8 blocked ports at 60 ms each would be ~480 ms in a row).
  const f = fakeProbe(() => false);
  const t0 = Date.now();
  assert.deepEqual(await hostControlPorts("10.0.0.1", ports, f.probe, 4, null), []);
  assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
  // A probe that throws is not swallowed (the caller's self-test fails closed).
  await assert.rejects(hostControlPorts("10.0.0.1", [22], async () => { throw new Error("boom"); }, 4, null), /boom/);
});

test("P1: the control cache answers from memory on the same network, and measures again when the route or an address changes", async () => {
  let now = 1_000;
  const cache = new ControlCache(CONTROL_TTL_MS, () => now);
  const f = fakeProbe((_ip, p) => p === 22 || p === 443);
  const key = (over: Partial<Parameters<typeof networkKey>[0]> = {}) => networkKey({
    dev: "eth0", gw: "192.168.77.1", src: "192.168.77.20", hostIps: ["127.0.0.1", "192.168.77.20"], gatewayIp: "10.213.0.1", lanHosts: [], wan4: [], ...over,
  });
  // An empty answer (the host reached nothing just now) is never cached: measured again next time.
  {
    const c = new ControlCache(CONTROL_TTL_MS, () => now);
    c.setNetwork("n");
    let calls = 0;
    await c.get("10.213.0.1", [22], 4, async () => { calls++; return []; });
    await c.get("10.213.0.1", [22], 4, async () => { calls++; return [22]; });
    await c.get("10.213.0.1", [22], 4, async () => { calls++; return [99]; });
    assert.equal(calls, 2, "the empty result was measured again; the non-empty one was cached");
  }
  // No network known yet: never cached.
  await hostControlPorts("192.168.77.1", [22, 443], f.probe, 4, cache);
  assert.equal(cache.size, 0);
  cache.setNetwork(key());
  assert.deepEqual(await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache), [22, 443]);
  const n = f.calls.length;
  assert.deepEqual(await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache), [22, 443]);
  assert.equal(f.calls.length, n, "same network: answered from the cache");
  // A different port list or address is a different entry.
  await hostControlPorts("192.168.77.1", [22], f.probe, 4, cache);
  await hostControlPorts("192.168.77.20", [22, 80, 443], f.probe, 4, cache);
  assert.ok(f.calls.length > n);
  // Same key again (another preflight on the same network): kept.
  cache.setNetwork(key());
  const m = f.calls.length;
  await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
  assert.equal(f.calls.length, m);
  // Invalidation: each change of route or address measures again.
  for (const over of [{ dev: "wlan0" }, { gw: "192.168.1.1" }, { src: "192.168.77.21" }, { hostIps: ["192.168.77.20", "100.101.102.103"] },
    { gatewayIp: "10.213.1.1" }, { lanHosts: ["192.168.77.40"] }, { wan4: ["203.0.113.99"] }]) {
    cache.setNetwork(key(over));
    assert.equal(cache.size, 0, `${JSON.stringify(over)} empties the cache`);
    const before = f.calls.length;
    await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
    assert.ok(f.calls.length > before, `${JSON.stringify(over)} measures again`);
  }
  // Address order doesn't matter (the key sorts them).
  assert.equal(key({ hostIps: ["192.168.77.20", "127.0.0.1"] }), key());
  // TTL: after CONTROL_TTL_MS the control is measured again even on the same network.
  cache.setNetwork(key());
  await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
  const t = f.calls.length;
  now += CONTROL_TTL_MS - 1;
  await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
  assert.equal(f.calls.length, t);
  now += 2;
  await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
  assert.ok(f.calls.length > t, "expired");
  // A clock that jumps backwards never serves an entry from the "future".
  now -= 10 * CONTROL_TTL_MS;
  const u = f.calls.length;
  await hostControlPorts("192.168.77.1", [22, 80, 443], f.probe, 4, cache);
  assert.ok(f.calls.length > u);
});

test("P1: a measurement that throws is never cached, and one that finishes after the network changed isn't stored", async () => {
  const cache = new ControlCache();
  cache.setNetwork("a");
  await assert.rejects(cache.get("10.0.0.1", [22], 4, async () => { throw new Error("boom"); }), /boom/);
  assert.equal(cache.size, 0);
  const p = cache.get("10.0.0.1", [22], 4, async () => { cache.setNetwork("b"); return [22]; });
  assert.deepEqual(await p, [22]);
  assert.equal(cache.size, 0, "measured on network a, now on b: not stored");
});

test("P1: collectHostFacts keys the cache on the route and addresses it found (and only the real probe uses the shared cache)", async () => {
  const routes: Record<string, string> = {
    "-j -4 route show default": JSON.stringify([{ dev: "eth0", gateway: "192.168.77.1", prefsrc: "192.168.77.20" }]),
    "-j -4 addr show dev eth0": JSON.stringify([{ addr_info: [{ family: "inet", local: "192.168.77.20", prefixlen: 24 }] }]),
    "-j -4 addr": JSON.stringify([{ addr_info: [{ local: "127.0.0.1" }] }, { addr_info: [{ local: "192.168.77.20" }] }]),
  };
  const exec = (table: Record<string, string>): Exec => ({ run: async (_c: string, a: string[]) => ({ code: 0, stdout: table[a.join(" ")] ?? "", stderr: "" }) }) as unknown as Exec;
  const cache = new ControlCache();
  await collectHostFacts(exec(routes), "10.213.0.1", { hosts: [], names: [] }, { hostname: "s5", controlCache: cache });
  await cache.get("192.168.77.1", [22], 4, async () => [22]);
  assert.equal(cache.size, 1);
  // Same network on the next preflight: kept.
  await collectHostFacts(exec(routes), "10.213.0.1", { hosts: [], names: [] }, { hostname: "s5", controlCache: cache });
  assert.equal(cache.size, 1);
  // A new address (docker0 came up): dropped.
  await collectHostFacts(exec({ ...routes, "-j -4 addr": JSON.stringify([{ addr_info: [{ local: "192.168.77.20" }] }, { addr_info: [{ local: "172.17.0.1" }] }]) }),
    "10.213.0.1", { hosts: [], names: [] }, { hostname: "s5", controlCache: cache });
  assert.equal(cache.size, 0);
  // Another default route (Wi-Fi instead of Ethernet): dropped.
  await cache.get("192.168.77.1", [22], 4, async () => [22]);
  await collectHostFacts(exec({ ...routes, "-j -4 route show default": JSON.stringify([{ dev: "wlan0", gateway: "192.168.77.1", prefsrc: "192.168.77.20" }]) }),
    "10.213.0.1", { hosts: [], names: [] }, { hostname: "s5", controlCache: cache });
  assert.equal(cache.size, 0);
  // Only the real probe defaults to the shared cache: a fake one never touches it.
  HOST_CONTROLS.clear();
  HOST_CONTROLS.setNetwork("test");
  await hostControlPorts("10.0.0.1", [22], async () => true);
  assert.equal(HOST_CONTROLS.size, 0);
  HOST_CONTROLS.clear();
});
