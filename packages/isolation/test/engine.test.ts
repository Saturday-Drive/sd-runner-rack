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

/**
 * The option pairs dockerd refuses at startup (verifyDaemonSettings in moby
 * daemon/daemon_unix.go, read at docker-v29.1.0 and v25.0.0): a daemon.json
 * that hits one never starts, as on s5 on 2026-12-01 with Docker 29.10.1
 * ("You specified --iptables=false with --icc=false").
 */
function dockerdRefusals(cfg: Record<string, unknown>): string[] {
  const p: string[] = [];
  const on = (k: string) => cfg[k] !== false; // dockerd's defaults: icc, iptables, ip6tables on
  if (!on("icc") && !on("iptables")) p.push("--iptables=false with --icc=false");
  if (!on("icc") && cfg["ipv6"] === true && !on("ip6tables")) p.push("--ip6tables=false with --icc=false");
  if ("bridge" in cfg && "bip" in cfg) p.push("-b with --bip");
  if (cfg["containerd-namespace"] !== undefined && cfg["containerd-namespace"] === cfg["containerd-plugins-namespace"]) p.push("same containerd namespaces");
  return p;
}

test("daemon.json: dockerd would start with what enroll writes (no option pair it refuses), for every runtime", () => {
  for (const runtime of ["gvisor", "kata-qemu", "kata-clh"] as const) {
    for (const usernsRemap of [false, true]) {
      const cfg = rackDaemonConfig({ runtime, paths: PATHS, usernsRemap });
      assert.deepEqual(dockerdRefusals(cfg), [], `${runtime} userns=${usernsRemap}`);
      assert.equal(cfg["iptables"], false, "the rack engine never touches iptables");
      assert.ok(!("icc" in cfg), "no daemon-wide icc: dockerd refuses icc:false without iptables");
    }
  }
  // The pair that stopped the engine on s5 is what the mirror of dockerd's check catches.
  assert.deepEqual(dockerdRefusals({ ...rackDaemonConfig({ runtime: "gvisor", paths: PATHS }), icc: false }), ["--iptables=false with --icc=false"]);
  // ICC stays off where it applies: on both rack bridges.
  for (const n of rackNetworks("10.213.0.0/24", "10.213.1.0/24")) assert.equal(n.icc, false, n.name);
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
    [{ icc: true }, /icc must not be set/],
    [{ icc: false }, /icc must not be set/],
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

test("S7 (#40): daemon.json must be exactly rackDaemonConfig(): unknown keys and changed values are refused (negative cases)", () => {
  // What enroll writes, for each runtime: accepted as is, with or without the runtime argument.
  for (const runtime of ["gvisor", "kata-qemu", "kata-clh"] as const) {
    for (const usernsRemap of [false, true]) {
      const cfg = rackDaemonConfig({ runtime, paths: PATHS, usernsRemap });
      assert.deepEqual(daemonConfigProblems(cfg, runtime), [], `${runtime} userns=${usernsRemap}`);
      assert.deepEqual(daemonConfigProblems(JSON.parse(JSON.stringify(cfg))), [], `${runtime} round trip`);
    }
  }
  // gVisor only (what enroll writes when the runtime needs no KVM).
  assert.deepEqual(daemonConfigProblems(rackDaemonConfig({ runtime: "gvisor", paths: { runsc: PATHS.runsc } }), "gvisor"), []);
  const good = rackDaemonConfig({ runtime: "gvisor", paths: PATHS });
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["seccomp-profile", { "seccomp-profile": "unconfined" }, /unexpected keys: seccomp-profile/],
    ["default-ulimits", { "default-ulimits": { nofile: { Name: "nofile", Hard: 1048576, Soft: 1048576 } } }, /unexpected keys: default-ulimits/],
    ["default-ipc-mode", { "default-ipc-mode": "shareable" }, /unexpected keys: default-ipc-mode/],
    ["default-cgroupns-mode", { "default-cgroupns-mode": "host" }, /unexpected keys: default-cgroupns-mode/],
    ["selinux off / any unknown key", { "selinux-enabled": false }, /unexpected keys: selinux-enabled/],
    ["live-restore on", { "live-restore": true }, /different values: live-restore/],
    ["log driver", { "log-driver": "json-file" }, /different values: log-driver/],
    ["userland proxy", { "userland-proxy": true }, /different values: userland-proxy/],
    ["exec-root", { "exec-root": "/var/run/docker" }, /different values: exec-root/],
    ["pidfile", { "pidfile": "/var/run/docker.pid" }, /different values: pidfile/],
    ["plugins namespace", { "containerd-plugins-namespace": "plugins.moby" }, /different values: containerd-plugins-namespace/],
    ["userns-remap to a host user", { "userns-remap": "nico" }, /unexpected keys: userns-remap/],
    ["a runtime from the home dir", { runtimes: { runsc: { path: "/home/nico/runsc" } } }, /runtimes aren't the rack's|different values: runtimes/],
    ["a runtime from /tmp", { runtimes: { runsc: { path: "/tmp/runsc" } } }, /runtimes aren't the rack's|different values: runtimes/],
    ["runc under the runsc name", { runtimes: { runsc: { path: "/usr/sbin/runc" } } }, /runtimes aren't the rack's|different values: runtimes/],
    ["crun under the runsc name", { runtimes: { runsc: { path: "/usr/bin/crun" } } }, /runtimes aren't the rack's|different values: runtimes/],
    ["a relative runtime path", { runtimes: { runsc: { path: "runsc" } } }, /runtimes aren't the rack's|different values: runtimes/],
    ["a runtime with extra args", { runtimes: { ...(good["runtimes"] as object), runsc: { path: PATHS.runsc, runtimeArgs: ["--network=host"] } } }, /different values: runtimes/],
    ["an extra runtime", { runtimes: { ...(good["runtimes"] as object), crun: { path: "/opt/sdrr/runtimes/crun" } } }, /different values: runtimes/],
    ["a required key missing", { hosts: undefined }, /hosts must be exactly/],
  ];
  for (const [what, over, want] of cases) {
    const cfg = JSON.parse(JSON.stringify({ ...good, ...over }));
    const p = daemonConfigProblems(cfg, "gvisor");
    assert.ok(p.some((x) => want.test(x)), `${what}: ${JSON.stringify(p)}`);
    assert.ok(daemonConfigProblems(cfg).length > 0, `${what}: refused without the runtime argument too`);
  }
  // #45 follow-up: EVERY key the rack writes must be there, not only the ones whose absence is unsafe.
  for (const k of Object.keys(good)) {
    const { [k]: _gone, ...rest } = good;
    assert.ok(daemonConfigProblems(rest, "gvisor").length > 0, `${k} missing is refused`);
  }
  for (const k of ["log-driver", "userland-proxy", "live-restore", "pidfile", "exec-root", "containerd-plugins-namespace"]) {
    const { [k]: _gone, ...rest } = good;
    assert.deepEqual(daemonConfigProblems(rest, "gvisor"), [`daemon.json must be exactly what the rack writes; missing keys: ${k}`], k);
  }
});

test("S7 (#40): networkProblems checks the IPAM gateway the rules and the self-test assume (.1)", () => {
  const [jobs] = rackNetworks("10.213.0.0/24", "10.214.0.0/24");
  const net = (gw?: unknown) => ({ Driver: "bridge", EnableIPv6: false, Options: { "com.docker.network.bridge.name": "sdrr0", "com.docker.network.bridge.enable_icc": "false" }, IPAM: { Config: [{ Subnet: "10.213.0.0/24", ...(gw === undefined ? {} : { Gateway: gw }) }] } });
  assert.deepEqual(networkProblems(net("10.213.0.1"), jobs!), []);
  for (const bad of ["10.213.0.254", "10.213.0.2", "", null]) {
    assert.ok(networkProblems(net(bad), jobs!).some((p) => /sdrr0: gateway is .*expected "10\.213\.0\.1"/.test(p)), String(bad));
  }
  // #45 follow-up: no Gateway recorded is refused too (it used to pass).
  assert.deepEqual(networkProblems(net(), jobs!), ['sdrr0: gateway is not recorded, expected "10.213.0.1"']);
});

test("systemd unit: own config file, root-only run dir, no socket activation", () => {
  const u = rackEngineUnit();
  assert.match(u, /ExecStart=\/usr\/bin\/dockerd --config-file=\/etc\/sd-runner-rack\/docker\/daemon\.json/);
  assert.match(u, /install -d -m 0700 -o root -g root \/run\/sdrr/);
  assert.doesNotMatch(u, /docker\.socket|-H fd:\/\//);
  // containerd.io is installed with service starts held, so the unit itself starts the system containerd.
  assert.match(u, /^Wants=network-online\.target containerd\.service$/m);
  assert.match(u, /^After=network-online\.target containerd\.service$/m);
});

test("networks: bridge names fixed, ICC off, no Docker masquerade; inspect problems are named", () => {
  const [jobs, svc] = rackNetworks("10.213.0.0/24", "10.214.0.0/24");
  assert.deepEqual(jobs, { name: "sdrr0", subnet: "10.213.0.0/24", gateway: "10.213.0.1", icc: false });
  assert.equal(svc!.name, "sdrr-svc");
  const args = networkCreateArgs(jobs!);
  assert.ok(args.includes("com.docker.network.bridge.name=sdrr0") && args.includes("com.docker.network.bridge.enable_icc=false"));
  const good = { Driver: "bridge", EnableIPv6: false, Options: { "com.docker.network.bridge.name": "sdrr0", "com.docker.network.bridge.enable_icc": "false" }, IPAM: { Config: [{ Subnet: "10.213.0.0/24", Gateway: "10.213.0.1" }] } };
  assert.deepEqual(networkProblems(good, jobs!), []);
  assert.equal(networkProblems({ ...good, EnableIPv6: true, Options: { "com.docker.network.bridge.name": "x" }, IPAM: { Config: [{ Subnet: "172.30.0.0/16", Gateway: "10.213.0.1" }] } }, jobs!).length, 4);
});

test("printable strips terminal escapes and control chars, keeps the end", () => {
  assert.equal(printable("ok\x1b]52;c;ZXZpbA==\x07 done"), "ok done");
  assert.equal(printable("a\x1b[2J\x1b[31mred\x1b[0m\tb\n"), "ared\tb\n");
  assert.equal(printable("x\x00y\x7fz\x9b"), "xyz");
  assert.equal(printable("0123456789", 4), "6789");
  assert.equal(printable(null), "");
});
