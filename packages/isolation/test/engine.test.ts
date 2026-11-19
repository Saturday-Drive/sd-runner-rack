import { test } from "node:test";
import assert from "node:assert/strict";
import { daemonConfigProblems, engineInfoProblems, networkCreateArgs, networkProblems, rackDaemonConfig, rackEngineUnit, rackNetworks } from "../src/engine.ts";
import { RACK_RUNTIMES, RuntimeRefused, assertRackRuntime, isRuncName } from "../src/runtime.ts";
import { printable } from "../src/printable.ts";

const PATHS = { runsc: "/opt/sdrr/runtimes/gvisor-20261102/runsc", kataShim: "/opt/sdrr/runtimes/kata-3.32.0/bin/containerd-shim-kata-v2", kataConfigDir: "/opt/sdrr/runtimes/kata-3.32.0/share/defaults/kata-containers" };

test("runtimes: only gvisor / kata-qemu / kata-clh; runc refused in every spelling", () => {
  assert.deepEqual([...RACK_RUNTIMES], ["gvisor", "kata-qemu", "kata-clh"]);
  for (const r of RACK_RUNTIMES) assert.equal(assertRackRuntime(r), r);
  for (const bad of ["runc", "RUNC", " runc ", "io.containerd.runc.v2", ""]) {
    assert.throws(() => assertRackRuntime(bad), (e: unknown) => e instanceof RuntimeRefused && /never a rack runtime/.test((e as Error).message), bad);
  }
  assert.throws(() => assertRackRuntime("crun"), /unknown runtime/);
  assert.throws(() => assertRackRuntime(5), /must be a string/);
  assert.ok(isRuncName("runc") && isRuncName("io.containerd.runc.v2") && !isRuncName("runsc"));
});

test("daemon.json: separate instance, no iptables, no TCP, root-only socket group, rack runtime default", () => {
  const cfg = rackDaemonConfig({ runtime: "gvisor", paths: PATHS });
  assert.deepEqual(daemonConfigProblems(cfg), []);
  assert.deepEqual(cfg["hosts"], ["unix:///run/sdrr/docker.sock"]);
  assert.equal(cfg["iptables"], false);
  assert.equal(cfg["group"], "root");
  assert.equal(cfg["default-runtime"], "runsc");
  assert.ok(!("runc" in (cfg["runtimes"] as object)));
  assert.equal(cfg["userns-remap"], undefined);
  assert.equal(rackDaemonConfig({ runtime: "gvisor", paths: PATHS, usernsRemap: true })["userns-remap"], "default");
  const kata = rackDaemonConfig({ runtime: "kata-clh", paths: PATHS });
  assert.equal(kata["default-runtime"], "kata-clh");
  assert.match(JSON.stringify(kata["runtimes"]), /configuration-clh\.toml/);
});

test("daemon.json: refuses runc, a missing runtime binary, and every unsafe edit (negative cases)", () => {
  assert.throws(() => rackDaemonConfig({ runtime: "runc" as never, paths: PATHS }), RuntimeRefused);
  assert.throws(() => rackDaemonConfig({ runtime: "kata-qemu", paths: { runsc: PATHS.runsc } }), /binaries aren't installed/);
  const good = rackDaemonConfig({ runtime: "gvisor", paths: PATHS });
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ hosts: ["unix:///run/sdrr/docker.sock", "tcp://0.0.0.0:2375"] }, /no TCP/],
    [{ iptables: true }, /iptables must be false/],
    [{ group: "docker" }, /group must be "root"/],
    [{ "default-runtime": "runc" }, /default-runtime/],
    [{ runtimes: { runc: { path: "runc" } } }, /must not register runc/],
    [{ icc: true }, /icc/],
    [{ ipv6: true }, /ipv6/],
    [{ "insecure-registries": ["x:5000"] }, /insecure-registries must not be set/],
    [{ "data-root": "/var/lib/docker" }, /data-root/],
  ];
  for (const [over, want] of cases) {
    const p = daemonConfigProblems({ ...good, ...over });
    assert.ok(p.some((x) => want.test(x)), `${JSON.stringify(over)} -> ${JSON.stringify(p)}`);
  }
});

test("S6: daemon.json must make the CONFIGURED runtime the registered default; the running engine too (negative cases)", () => {
  const good = rackDaemonConfig({ runtime: "gvisor", paths: PATHS });
  assert.deepEqual(daemonConfigProblems(good, "gvisor"), []);
  assert.ok(daemonConfigProblems(good, "kata-clh").some((p) => /default-runtime must be the configured kata-clh/.test(p)));
  assert.ok(daemonConfigProblems({ ...good, runtimes: {} }, "gvisor").some((p) => /runsc is not registered/.test(p)));
  assert.throws(() => daemonConfigProblems(good, "runc" as never), RuntimeRefused);
  assert.deepEqual(engineInfoProblems({ runtimes: ["runc", "runsc"], defaultRuntime: "runsc" }, "gvisor"), []);
  assert.ok(engineInfoProblems({ runtimes: ["runc", "runsc"], defaultRuntime: "runc" }, "gvisor").some((p) => /never runc/.test(p)));
  assert.ok(engineInfoProblems({ runtimes: ["runsc"], defaultRuntime: "io.containerd.runc.v2" }, "gvisor").some((p) => /never runc/.test(p)));
  assert.ok(engineInfoProblems({ runtimes: ["runsc"], defaultRuntime: null }, "gvisor").some((p) => /never runc/.test(p)));
  assert.ok(engineInfoProblems({ runtimes: ["runc"], defaultRuntime: "runsc" }, "gvisor").some((p) => /doesn't have the runsc runtime/.test(p)));
  assert.ok(engineInfoProblems({ runtimes: ["runsc", "kata-qemu"], defaultRuntime: "kata-qemu" }, "gvisor").some((p) => /expected runsc/.test(p)));
});

test("systemd unit: own config file, root-only run dir, no socket activation", () => {
  const u = rackEngineUnit();
  assert.match(u, /ExecStart=\/usr\/bin\/dockerd --config-file=\/etc\/sd-runner-rack\/docker\/daemon\.json/);
  assert.match(u, /install -d -m 0700 -o root -g root \/run\/sdrr/);
  assert.doesNotMatch(u, /docker\.socket|-H fd:\/\//);
});

test("networks: bridge names fixed, ICC off, no Docker masquerade; inspect problems are named", () => {
  const [jobs, svc] = rackNetworks("10.213.0.0/24", "10.214.0.0/24");
  assert.deepEqual(jobs, { name: "sdrr0", subnet: "10.213.0.0/24", gateway: "10.213.0.1", icc: false });
  assert.equal(svc!.name, "sdrr-svc");
  const args = networkCreateArgs(jobs!);
  assert.ok(args.includes("com.docker.network.bridge.name=sdrr0") && args.includes("com.docker.network.bridge.enable_icc=false"));
  const good = { Driver: "bridge", EnableIPv6: false, Options: { "com.docker.network.bridge.name": "sdrr0", "com.docker.network.bridge.enable_icc": "false" }, IPAM: { Config: [{ Subnet: "10.213.0.0/24" }] } };
  assert.deepEqual(networkProblems(good, jobs!), []);
  assert.equal(networkProblems({ ...good, EnableIPv6: true, Options: { "com.docker.network.bridge.name": "x" }, IPAM: { Config: [{ Subnet: "172.30.0.0/16" }] } }, jobs!).length, 4);
});

test("printable strips terminal escapes and control chars, keeps the end", () => {
  assert.equal(printable("ok\x1b]52;c;ZXZpbA==\x07 done"), "ok done");
  assert.equal(printable("a\x1b[2J\x1b[31mred\x1b[0m\tb\n"), "ared\tb\n");
  assert.equal(printable("x\x00y\x7fz\x9b"), "xyz");
  assert.equal(printable("0123456789", 4), "6789");
  assert.equal(printable(null), "");
});
