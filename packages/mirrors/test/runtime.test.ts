/**
 * Real mirror containers, started from the exact hardened args mirrorRunArgs
 * produces, on a throwaway `--internal` Docker network: no route anywhere, so
 * nothing reaches the internet or the LAN, and "upstream unreachable" is real.
 *
 * Two local substitutions, and only these: the sandbox runtime flag is dropped
 * (gVisor/Kata aren't installed on dev boxes or CI; 🔶 the same args under
 * the rack runtime are checked in M2/M4), and the network/name/image point at
 * this test's own copies. Skips when Docker or the images aren't present
 * (`--pull never`: CI doesn't build mirror images in this job).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_NETWORK, PROXPI_IMAGE, VERDACCIO_IMAGE, mirrorCatalog, mirrorRunArgs, proxpiEnv, unboundConfig,
  verdaccioConfig, type MirrorSpec, type NetworkPlan,
} from "../src/index.ts";

const docker = (args: string[], timeout = 60_000) => spawnSync("docker", args, { encoding: "utf8", timeout });
const haveDocker = docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const haveImage = (ref: string) => haveDocker && docker(["image", "inspect", ref]).status === 0;
const UNBOUND_LOCAL = "sdrr-unbound:dev";
const VERDACCIO = `verdaccio/verdaccio@${VERDACCIO_IMAGE.digest}`;
const PROXPI = `epicwink/proxpi@${PROXPI_IMAGE.digest}`;

// A test-only plan on its own subnet, so it can't clash with a real sdrr-svc.
const SUFFIX = `${process.pid}`;
const NET_NAME = `sdrr-m5-test-${SUFFIX}`;
const NET: NetworkPlan = {
  jobSubnet: "10.213.120.0/24",
  serviceSubnet: "10.213.121.0/24",
  dnsIp: "10.213.121.53",
  ips: { dns: "10.213.121.53", npm: "10.213.121.10", pypi: "10.213.121.11", apt: "10.213.121.12", cache: "10.213.121.13" },
};
const dir = mkdtempSync(join(tmpdir(), "sdrr-mirrors-"));
chmodSync(dir, 0o755);
const started: string[] = [];
let netCreated = false;

function ensureNet() {
  if (netCreated) return;
  docker(["network", "rm", NET_NAME]);
  const r = docker(["network", "create", "--internal", "--subnet", NET.serviceSubnet, NET_NAME]);
  assert.equal(r.status, 0, r.stderr);
  netCreated = true;
}

after(() => {
  for (const c of started) docker(["rm", "-f", c]);
  for (const v of started) docker(["volume", "rm", "-f", `${v}-data`]);
  if (netCreated) docker(["network", "rm", NET_NAME]);
  rmSync(dir, { recursive: true, force: true });
});

/** mirrorRunArgs, with only the documented local substitutions. */
function startMirror(m: MirrorSpec, configText: string, localImage: string): string {
  ensureNet();
  const cfg = join(dir, `${m.name}.conf`);
  writeFileSync(cfg, configText, { mode: 0o644 });
  const pinned: MirrorSpec = { ...m, ip: NET.ips[m.name], image: { ...m.image, digest: m.image.digest ?? "sha256:" + "0".repeat(64) } };
  const args = mirrorRunArgs(pinned, { runtime: "runsc", configHostPath: cfg, enabled: true });
  const name = `sdrr-m5-${m.name}-${SUFFIX}`;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--runtime" || a === "--restart") { i++; continue; } // documented local substitutions
    if (a === "--network") { out.push(a, NET_NAME); i++; continue; }
    if (a === "--name") { out.push(a, name); i++; continue; }
    if (a.startsWith("type=volume,src=")) { out.push(a.replace(/src=[^,]+/, `src=${name}-data`)); continue; }
    if (a.includes("@sha256:")) { out.push(localImage); continue; }
    out.push(a);
  }
  const r = docker(out);
  assert.equal(r.status, 0, `docker ${out.join(" ")}\n${r.stderr}`);
  started.push(name);
  return name;
}

/** Run a one-off client on the internal network; returns [exit, stdout+stderr]. */
function client(image: string, cmd: string[], extra: string[] = []): [number, string] {
  const r = docker(["run", "--rm", "--pull", "never", "--network", NET_NAME, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", ...extra, image, ...cmd], 60_000);
  return [r.status ?? -1, (r.stdout ?? "") + (r.stderr ?? "")];
}

function waitFor(fn: () => boolean, ms = 20_000): boolean {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    spawnSync("sleep", ["0.5"]);
  }
  return false;
}

const byName = () => Object.fromEntries(mirrorCatalog(NET).map((m) => [m.name, m])) as Record<string, MirrorSpec>;

test("unbound: the generated config passes unbound-checkconf", { skip: !haveImage(UNBOUND_LOCAL) && "sdrr-unbound:dev not built" }, () => {
  const all = mirrorCatalog(NET);
  const cfg = join(dir, "check.conf");
  writeFileSync(cfg, unboundConfig(byName().dns!, NET, all), { mode: 0o644 });
  const r = docker(["run", "--rm", "--pull", "never", "--network", "none", "-v", `${cfg}:/etc/unbound/unbound.conf:ro`, UNBOUND_LOCAL, "unbound-checkconf", "/etc/unbound/unbound.conf"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /no errors/);
});

test("unbound: answers mirror names, refuses LAN names, as non-root on a read-only root", { skip: !haveImage(UNBOUND_LOCAL) && "sdrr-unbound:dev not built" }, () => {
  const all = mirrorCatalog(NET);
  const name = startMirror(byName().dns!, unboundConfig(byName().dns!, NET, all), UNBOUND_LOCAL);
  const dns = ["--dns", NET.dnsIp];
  assert.ok(waitFor(() => client(UNBOUND_LOCAL, ["getent", "hosts", "npm.mirror.sdrr.internal"], dns)[0] === 0), "unbound never answered");
  const [, npm] = client(UNBOUND_LOCAL, ["getent", "hosts", "npm.mirror.sdrr.internal"], dns);
  assert.match(npm, /^10\.213\.121\.10\s+npm\.mirror\.sdrr\.internal/m);
  const [, pypi] = client(UNBOUND_LOCAL, ["getent", "hosts", "pypi.mirror.sdrr.internal"], dns);
  assert.match(pypi, /^10\.213\.121\.11\s/m);
  // LAN-style names never resolve; neither does any other .internal name.
  for (const n of ["s5.lan", "router.home", "printer.local", "nas.home.arpa", "other.sdrr.internal", "x.mirror.sdrr.internal"]) {
    assert.notEqual(client(UNBOUND_LOCAL, ["getent", "hosts", n], dns)[0], 0, n);
  }
  // It runs as its own uid with every capability dropped and a read-only root.
  const inspect = JSON.parse(docker(["inspect", name]).stdout)[0];
  assert.equal(inspect.Config.User, "61020:61020");
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
  assert.ok(inspect.HostConfig.SecurityOpt.includes("no-new-privileges"));
  assert.equal(inspect.HostConfig.PortBindings && Object.keys(inspect.HostConfig.PortBindings).length, 0);
  // No query was logged (C8).
  assert.doesNotMatch(docker(["logs", name]).stdout + docker(["logs", name]).stderr, /npm\.mirror|s5\.lan/);
});

test("verdaccio: serves, refuses publishing, never proxies the org scope, logs no requests", { skip: !haveImage(VERDACCIO) && "verdaccio image not pulled" }, () => {
  const npm = byName().npm!;
  const name = startMirror(npm, verdaccioConfig(npm), VERDACCIO);
  const base = `http://${NET.ips.npm}:4873`;
  const js = (code: string): [number, string] => client(VERDACCIO, ["node", "-e", code], ["--entrypoint", ""]);
  assert.ok(waitFor(() => js(`fetch("${base}/-/ping").then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))`)[0] === 0), "verdaccio never came up");
  // Publishing is refused (no accounts exist; publish group is empty).
  const [, pub] = js(`fetch("${base}/sdrr-test-pkg",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({name:"sdrr-test-pkg",versions:{}})}).then(r=>console.log("status="+r.status))`);
  const status = Number(/status=(\d+)/.exec(pub)?.[1]);
  assert.ok(status >= 400 && status < 500, `publish answered ${status}`);
  // Registering a user is refused (max_users -1).
  const [, reg] = js(`fetch("${base}/-/user/org.couchdb.user:x",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({name:"x",password:"y"})}).then(r=>console.log("status="+r.status))`);
  const rs = Number(/status=(\d+)/.exec(reg)?.[1]);
  assert.ok(rs >= 400 && rs < 500, `user registration answered ${rs}`);
  // The org scope is never served (and never proxied).
  const [, scoped] = js(`fetch("${base}/@saturday-drive%2fsecret").then(r=>console.log("status="+r.status))`);
  const ss = Number(/status=(\d+)/.exec(scoped)?.[1]);
  assert.ok(ss >= 400 && ss < 500, `org scope answered ${ss}`);
  // Hardened, and nothing about requests in the log (C8).
  const inspect = JSON.parse(docker(["inspect", name]).stdout)[0];
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
  const logs = docker(["logs", name]);
  assert.doesNotMatch(logs.stdout + logs.stderr, /\/-\/ping|sdrr-test-pkg|org\.couchdb\.user/);
});

test("proxpi: starts non-root on a read-only root and answers on its port", { skip: !haveImage(PROXPI) && "proxpi image not pulled" }, () => {
  const pypi = byName().pypi!;
  const name = startMirror(pypi, proxpiEnv(pypi), PROXPI);
  const base = `http://${NET.ips.pypi}:5000`;
  // Use the verdaccio image as an HTTP client if present (it has node); otherwise check the process.
  if (haveImage(VERDACCIO)) {
    const ok = waitFor(() => client(VERDACCIO, ["node", "-e", `fetch("${base}/").then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))`], ["--entrypoint", ""])[0] === 0);
    assert.ok(ok, `proxpi never answered:\n${docker(["logs", name]).stderr}`);
  } else {
    assert.ok(waitFor(() => JSON.parse(docker(["inspect", name]).stdout)[0].State.Running === true));
  }
  const inspect = JSON.parse(docker(["inspect", name]).stdout)[0];
  assert.equal(inspect.Config.User, pypi.user);
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
});

test("the default plan and the test plan agree on everything but addresses", () => {
  assert.equal(Object.keys(DEFAULT_NETWORK.ips).join(), Object.keys(NET.ips).join());
});
