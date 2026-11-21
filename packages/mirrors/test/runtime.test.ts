/**
 * Real mirror containers, started from the exact hardened args mirrorRunArgs
 * produces, on a throwaway `--internal` Docker network: no route anywhere, so
 * nothing reaches the internet or the LAN, and "upstream unreachable" is real.
 *
 * Three local substitutions, and only these: the sandbox runtime flag is dropped
 * (gVisor/Kata aren't installed on dev boxes or CI; 🔶 the same args under
 * the rack runtime are checked in M2/M4), the network/name/image point at
 * this test's own copies, and `--log-driver none` becomes `json-file` so the
 * tests can read what a mirror WOULD log (C8: no request lines, no tokens;
 * on the rack nothing is logged at all, issue #40 S5). The restart policy is
 * dropped too (it is "no" anyway). Skips when Docker or the images aren't present
 * (`--pull never`; images.yml builds them before this runs).
 *
 * Negative checks assert the exact refusal, each with a positive control, so
 * an unreachable upstream (this network has none) can't pass for a refusal.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NETWORK } from "@sdrr/shared";
import {
  DEFAULT_NETWORK, PROXPI_IMAGE, cacheMirrorConfig, mirrorCatalog, mirrorRunArgs, proxpiEnv, unboundConfig,
  verdaccioConfig, type MirrorSpec, type NetworkPlan,
} from "../src/index.ts";

const docker = (args: string[], timeout = 60_000) => spawnSync("docker", args, { encoding: "utf8", timeout });
const haveDocker = docker(["version", "--format", "{{.Server.Version}}"]).status === 0;
const haveImage = (ref: string) => haveDocker && docker(["image", "inspect", ref]).status === 0;
const UNBOUND_LOCAL = "sdrr-unbound:dev";
/** Ours (images/mirrors/verdaccio.Dockerfile): upstream, pinned, as uid 61024. */
const VERDACCIO = "sdrr-verdaccio:dev";
const PROXPI = `epicwink/proxpi@${PROXPI_IMAGE.digest}`;
/** Ours (images/mirrors/cache-mirror.Dockerfile): the GitHub cache mirror, built from the repo root. */
const CACHE_MIRROR = "sdrr-cache-mirror:dev";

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
function startMirror(m: MirrorSpec, configText: string, localImage: string, opts: { ip?: string; tag?: string; net?: string } = {}): string {
  if (!opts.net) ensureNet();
  const tag = opts.tag ?? m.name;
  const cfg = join(dir, `${tag}.conf`);
  writeFileSync(cfg, configText, { mode: 0o644 });
  const pinned: MirrorSpec = { ...m, ip: opts.ip ?? NET.ips[m.name], image: { ...m.image, digest: m.image.digest ?? "sha256:" + "0".repeat(64) } };
  const args = mirrorRunArgs(pinned, { runtime: "runsc", configHostPath: cfg, enabled: true, resolvers: [...NETWORK.upstreamResolvers] });
  const name = `sdrr-m5-${tag}-${SUFFIX}`;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--runtime" || a === "--restart") { i++; continue; } // documented local substitutions
    if (a === "--log-driver") { out.push(a, "json-file"); i++; continue; } // so the tests can read what it would log
    if (a === "--network") { out.push(a, opts.net ?? NET_NAME); i++; continue; }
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
  // The DNS cache itself gets no --dns: it forwards to fixed IPs over TLS.
  assert.ok(!inspect.HostConfig.Dns || inspect.HostConfig.Dns.length === 0);
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
  assert.ok(inspect.HostConfig.SecurityOpt.includes("no-new-privileges"));
  assert.equal(inspect.HostConfig.PortBindings && Object.keys(inspect.HostConfig.PortBindings).length, 0);
  // No query was logged (C8).
  assert.doesNotMatch(docker(["logs", name]).stdout + docker(["logs", name]).stderr, /npm\.mirror|s5\.lan/);
});

test("unbound: drops private and IPv4-embedding answers from upstream (DNS rebinding), passes public ones", { skip: !(haveImage(UNBOUND_LOCAL) && haveImage(VERDACCIO)) && "sdrr-unbound:dev or sdrr-verdaccio:dev (the node client) not built" }, () => {
  // A stand-in "upstream" on the same internal network: a plain Unbound that
  // answers a test zone with LAN, 6to4, NAT64 and public addresses. The real
  // upstreams (9.9.9.9 / 1.1.1.2 over TLS) can't be reached here; the
  // private-address filter applies to any upstream answer, so this exercises
  // the generated list itself. Test-only additions to the generated config:
  // forward rebind.example. to the stand-in without TLS, and mark it insecure
  // (it's unsigned, and the root can't be reached to prove that). Not
  // under test.: Unbound answers that reserved name itself (RFC 6761).
  ensureNet();
  const stubIp = "10.213.121.60";
  const stubCfg = join(dir, "stub.conf");
  writeFileSync(stubCfg, [
    "server:",
    "    interface: 0.0.0.0", "    port: 53", "    do-ip6: no", "    username: \"\"", "    chroot: \"\"", "    pidfile: \"\"",
    "    do-daemonize: no", "    use-syslog: no", "    directory: \"/var/lib/unbound\"",
    `    access-control: ${NET.serviceSubnet} allow`,
    "    local-zone: \"rebind.example.\" static",
    "    local-data: \"lan.rebind.example. 60 IN A 192.168.1.1\"",
    "    local-data: \"cgnat.rebind.example. 60 IN A 100.64.0.1\"",
    "    local-data: \"meta.rebind.example. 60 IN A 169.254.169.254\"",
    "    local-data: \"pub.rebind.example. 60 IN A 93.184.215.14\"",
    "    local-data: \"six2four.rebind.example. 60 IN AAAA 2002:c0a8:101::1\"",
    "    local-data: \"nat64local.rebind.example. 60 IN AAAA 64:ff9b:1::c0a8:101\"",
    "    local-data: \"nat64.rebind.example. 60 IN AAAA 64:ff9b::c0a8:101\"",
    "    local-data: \"ula.rebind.example. 60 IN AAAA fd00::1\"",
    "    local-data: \"pub6.rebind.example. 60 IN AAAA 2606:4700:4700::1111\"",
    "remote-control:", "    control-enable: no", "",
  ].join("\n"), { mode: 0o644 });
  const stub = `sdrr-m5-dns-stub-${SUFFIX}`;
  const r = docker(["run", "-d", "--name", stub, "--network", NET_NAME, "--ip", stubIp, "--read-only", "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges", "--user", "61020:61020", "--sysctl", "net.ipv4.ip_unprivileged_port_start=53",
    "--tmpfs", "/var/lib/unbound:rw,size=8m,uid=61020,gid=61020", "-v", `${stubCfg}:/etc/unbound/unbound.conf:ro`, "--pull", "never", UNBOUND_LOCAL]);
  assert.equal(r.status, 0, r.stderr);
  started.push(stub);

  const dnsSpec = byName().dns!;
  const testOnly = `
server:
    domain-insecure: "rebind.example."
forward-zone:
    name: "rebind.example."
    forward-tls-upstream: no
    forward-addr: ${stubIp}@53
`;
  const rackIp = "10.213.121.54";
  startMirror(dnsSpec, unboundConfig(dnsSpec, NET, mirrorCatalog(NET)) + testOnly, UNBOUND_LOCAL, { ip: rackIp, tag: "dns-rebind" });
  // Ask the rack resolver directly over UDP (node:dns with only that server),
  // not through Docker's embedded resolver, which may not forward AAAA
  // queries on an IPv4-only network. Prints the addresses, one per line, or
  // the error code; exits 0 only with an answer.
  const v6 = new Set(["pub6", "six2four", "nat64local", "nat64", "ula"]);
  const lookup = (n: string): [number, string] => {
    const rr = v6.has(n.split(".")[0]!) ? "resolve6" : "resolve4";
    const code = `const {Resolver}=require("node:dns").promises;const r=new Resolver({timeout:3000,tries:2});r.setServers(["${rackIp}"]);r.${rr}(${JSON.stringify(n)}).then(a=>{console.log(a.join("\\n"));process.exit(a.length?0:1)},e=>{console.log(e.code);process.exit(1)})`;
    return client(VERDACCIO, ["node", "-e", code], ["--entrypoint", ""]);
  };
  // Positive controls first: public answers pass through the filter.
  assert.ok(waitFor(() => lookup("pub.rebind.example")[0] === 0), `the public A never resolved: ${lookup("pub.rebind.example")[1]}`);
  assert.match(lookup("pub.rebind.example")[1], /^93\.184\.215\.14\s/m);
  assert.match(lookup("pub6.rebind.example")[1], /^2606:4700:4700::1111\s/m);
  // Private, CGNAT, metadata, 6to4 (embeds 192.168.1.1), NAT64 (both
  // prefixes) and ULA answers never come back.
  for (const n of ["lan", "cgnat", "meta", "six2four", "nat64local", "nat64", "ula"]) {
    const [code, out] = lookup(`${n}.rebind.example`);
    assert.notEqual(code, 0, `${n}.rebind.example resolved: ${out}`);
    assert.doesNotMatch(out, /192\.168|100\.64|169\.254|2002:|64:ff9b|fd00/, n);
  }
});

/** One HTTP request from a client container on the test network: [status, body]. */
function http(base: string, method: string, path: string, body?: unknown): [number, string] {
  const code = `fetch(${JSON.stringify(base + path)},{method:${JSON.stringify(method)},headers:{"content-type":"application/json"}${body === undefined ? "" : `,body:${JSON.stringify(JSON.stringify(body))}`}}).then(async r=>console.log("status="+r.status+" "+(await r.text()).slice(0,300)),e=>console.log("status=0 "+e))`;
  const [, out] = client(VERDACCIO, ["node", "-e", code], ["--entrypoint", ""]);
  const m = /status=(\d+) ?([\s\S]*)/.exec(out);
  return [Number(m?.[1] ?? -1), m?.[2]?.trim() ?? out];
}

/** A real npm package tarball: gzip'd ustar holding package/package.json. */
function npmTarball(pkg: string, version: string): Buffer {
  const content = Buffer.from(JSON.stringify({ name: pkg, version }) + "\n");
  const header = Buffer.alloc(512);
  const put = (s: string, at: number, len: number) => header.write(s.slice(0, len), at, "ascii");
  put("package/package.json", 0, 100);
  put("0000644\0", 100, 8); put("0000000\0", 108, 8); put("0000000\0", 116, 8);
  put(content.length.toString(8).padStart(11, "0") + "\0", 124, 12);
  put(Math.floor(Date.UTC(2026, 0, 1) / 1000).toString(8).padStart(11, "0") + "\0", 136, 12);
  put("        ", 148, 8); put("0", 156, 1); put("ustar\0", 257, 6); put("00", 263, 2);
  const sum = header.reduce((a, b) => a + b, 0);
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  const body = Buffer.concat([content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc(1024)]));
}

/** A well-formed `npm publish` document: what the npm CLI PUTs, real tarball and hashes included. */
function publishDoc(base: string, pkg: string): unknown {
  const version = "1.0.0";
  const tgz = npmTarball(pkg, version);
  const file = `${pkg.replace(/^@[^/]+\//, "")}-${version}.tgz`;
  return {
    _id: pkg, name: pkg, description: "sdrr publish probe",
    "dist-tags": { latest: version },
    versions: { [version]: {
      _id: `${pkg}@${version}`, name: pkg, version,
      dist: {
        shasum: createHash("sha1").update(tgz).digest("hex"),
        integrity: "sha512-" + createHash("sha512").update(tgz).digest("base64"),
        tarball: `${base}/${pkg}/-/${file}`,
      },
    } },
    _attachments: { [file]: { content_type: "application/octet-stream", data: tgz.toString("base64"), length: tgz.length } },
  };
}

test("verdaccio: runs as 61024 with storage it owns, refuses publishing, never serves the org scope, logs no requests", { skip: !haveImage(VERDACCIO) && "sdrr-verdaccio:dev not built" }, () => {
  const npm = byName().npm!;
  const name = startMirror(npm, verdaccioConfig(npm), VERDACCIO);
  const base = `http://${NET.ips.npm}:4873`;
  assert.ok(waitFor(() => http(base, "GET", "/-/ping")[0] === 200), `verdaccio never came up:\n${docker(["logs", name]).stderr}`);

  // Positive control: the SAME publish document and the SAME sign-up are
  // accepted by a Verdaccio whose only changes are `publish: $anonymous`,
  // `allow_offline: true` (this network has no upstream, and Verdaccio checks
  // it before accepting a new package) and `max_users: 10`. So the refusals
  // below come from our rules, not from a malformed request.
  const controlCfg = verdaccioConfig(npm)
    .replace(/^    max_users: -1$/m, "    max_users: 10")
    .replace(/^(  '\*\*':\n(?:    .*\n)*?)    publish: sdrr-nobody$/m, "$1    publish: $anonymous")
    .replace(/^  allow_offline: false$/m, "  allow_offline: true");
  assert.notEqual(controlCfg, verdaccioConfig(npm), "control config changed nothing");
  startMirror(npm, controlCfg, VERDACCIO, { ip: "10.213.121.20", tag: "npm-control" });
  const control = "http://10.213.121.20:4873";
  assert.ok(waitFor(() => http(control, "GET", "/-/ping")[0] === 200), "control verdaccio never came up");
  const [cs, cb] = http(control, "PUT", "/sdrr-test-pkg", publishDoc(control, "sdrr-test-pkg"));
  assert.equal(cs, 201, `control publish should succeed: ${cs} ${cb}`);
  const signup = { name: "sdrr-probe", password: "sdrr-probe-Passw0rd-long-enough" };
  const [cr, crb] = http(control, "PUT", "/-/user/org.couchdb.user:sdrr-probe", signup);
  assert.equal(cr, 201, `control sign-up should succeed: ${cr} ${crb}`);

  // The mirror refuses the identical publish: 401, Verdaccio's "authorization
  // required to publish" (nobody can sign in, and the publish group is empty).
  const [ps, pb] = http(base, "PUT", "/sdrr-test-pkg", publishDoc(base, "sdrr-test-pkg"));
  assert.equal(ps, 401, `publish answered ${ps} ${pb}`);
  assert.match(pb, /authorization required to publish package sdrr-test-pkg/);
  // ...and nothing was stored: the package doesn't exist afterwards (no upstream here, so not 200).
  assert.notEqual(http(base, "GET", "/sdrr-test-pkg")[0], 200);

  // The identical sign-up is refused (max_users -1): Verdaccio's "registration disabled".
  const [rs, rb] = http(base, "PUT", "/-/user/org.couchdb.user:sdrr-probe", signup);
  assert.equal(rs, 409, `user registration answered ${rs} ${rb}`);
  assert.match(rb, /user registration disabled/);

  // The org scope is refused by its access rule: 401 "authorization required
  // to access package", decided before any upstream is asked.
  const [ss, sb] = http(base, "GET", "/@saturday-drive%2fsecret");
  assert.equal(ss, 401, `org scope answered ${ss} ${sb}`);
  assert.match(sb, /authorization required to access package @saturday-drive\/secret/);
  // Positive controls: an unscoped name and another scope ARE proxied, so
  // with no upstream reachable they get Verdaccio's 404 "no such package
  // available", not the access refusal. An unreachable upstream can't pass
  // for the scope rule.
  for (const other of ["/sdrr-unscoped-probe", "/@other-scope%2fsecret"]) {
    const [os, ob] = http(base, "GET", other);
    assert.equal(os, 404, `${other} answered ${os} ${ob}`);
    assert.match(ob, /no such package available/);
  }

  // Hardened, as its own uid above the host account range, owning its storage volume.
  const inspect = JSON.parse(docker(["inspect", name]).stdout)[0];
  assert.equal(inspect.Config.User, "61024:61024");
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
  assert.deepEqual(inspect.HostConfig.Dns, [...NETWORK.upstreamResolvers], "resolves only through the pinned public resolvers, never the host's");
  const own = docker(["exec", name, "sh", "-c", "id -u; stat -c %u /verdaccio/storage; touch /verdaccio/storage/probe && echo writable; touch /verdaccio/x 2>/dev/null || echo ro"]);
  assert.equal(own.stdout.trim(), "61024\n61024\nwritable\nro", own.stdout + own.stderr);
  // Nothing about requests in the log (C8).
  const logs = docker(["logs", name]);
  assert.doesNotMatch(logs.stdout + logs.stderr, /\/-\/ping|sdrr-test-pkg|org\.couchdb\.user|saturday-drive/);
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
  assert.deepEqual(inspect.HostConfig.Dns, [...NETWORK.upstreamResolvers], "resolves only through the pinned public resolvers, never the host's");
  assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
});

/**
 * The GitHub cache mirror's container, on its own plan (CACHE_NET) and its
 * own throwaway `--internal` network spanning both of that plan's subnets
 * (10.213.122.0/23): a client at 10.213.122.x stands in for a job on sdrr0
 * (on the rack the host routes sdrr0 to sdrr-svc; here they share one
 * bridge), one at 10.213.123.x for another mirror. GitHub can't be reached here, so an authorized download
 * can't be shown for real (the unit tests do that against a fake GitHub);
 * what this proves is the container: hardened, its own uid, listening on its
 * sdrr-svc address only, answering jobs only, refusing a bad config.
 */
test("cache mirror: hardened as 61023, listens on its sdrr-svc address only, answers jobs only, refuses a bad config", { skip: !haveImage(CACHE_MIRROR) && "sdrr-cache-mirror:dev not built" }, () => {
  const net = `sdrr-m5-cachenet-${SUFFIX}`;
  docker(["network", "rm", net]);
  const made = docker(["network", "create", "--internal", "--subnet", "10.213.122.0/23", net]);
  assert.equal(made.status, 0, made.stderr);
  try {
    const cache = byName().cache!;
    const CACHE_NET: NetworkPlan = { ...NET, jobSubnet: "10.213.122.0/24", serviceSubnet: "10.213.123.0/24", dnsIp: "10.213.123.53", ips: { ...NET.ips, dns: "10.213.123.53", cache: "10.213.123.13" } };
    const config = cacheMirrorConfig({ ...cache, ip: CACHE_NET.ips.cache }, true, CACHE_NET);
    const ip = CACHE_NET.ips.cache;
    const name = startMirror(cache, config, CACHE_MIRROR, { net, ip });
    const logs = () => { const l = docker(["logs", name]); return l.stdout + l.stderr; };
    assert.ok(waitFor(() => logs().includes(`cache mirror listening on ${ip}:8088 (enabled`)), `never started:\n${logs()}`);

    /** One request from a client container at `from` (bodyJs: a JS expression for the body): [status, body]. */
    const TOKEN = "Bearer job-token-runtime-SECRET";
    const call = (from: string, method: string, path: string, bodyJs = '""'): [number, string] => {
      const code = `fetch(${JSON.stringify(`http://${ip}:8088${path}`)},{method:${JSON.stringify(method)},headers:{authorization:${JSON.stringify(TOKEN)},"content-type":"application/json"}${method === "GET" ? "" : `,body:${bodyJs}`}}).then(async r=>console.log("status="+r.status+" "+(await r.text()).slice(0,200)),e=>console.log("status=0 "+e))`;
      const r = docker(["run", "--rm", "--pull", "never", "--network", net, "--ip", from, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "61000:61000", CACHE_MIRROR, "node", "-e", code], 90_000);
      const m = /status=(\d+) ?([\s\S]*)/.exec(r.stdout);
      return [Number(m?.[1] ?? -1), m?.[2]?.trim() ?? r.stdout + r.stderr];
    };
    const JOB = "10.213.122.50", OTHER_MIRROR = "10.213.123.60";
    const lookup = "/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL";

    // A job: the lookup is forwarded, and with no route to GitHub it fails as 502 (never a local answer).
    const [ls, lb] = call(JOB, "POST", lookup, JSON.stringify('{"key":"deps-1","version":"v1"}'));
    assert.equal(ls, 502, lb);
    assert.match(lb, /upstream failed/);
    // A guessed grant, an unknown path, an oversized body.
    assert.equal(call(JOB, "GET", `/sdrr-blob/${"0".repeat(32)}`)[0], 403);
    assert.equal(call(JOB, "GET", "/anything")[0], 404);
    assert.equal(call(JOB, "POST", lookup, '"x".repeat(1024 * 1024 + 1)')[0], 413);
    // Anyone outside the job subnet (another mirror's address) is refused before anything else.
    const [os, ob] = call(OTHER_MIRROR, "POST", lookup, JSON.stringify('{"key":"deps-1"}'));
    assert.equal(os, 403, ob);
    assert.match(ob, /not a rack job/);

    // Hardened like every mirror (C7), as its own uid above the host account range.
    const inspect = JSON.parse(docker(["inspect", name]).stdout)[0];
    assert.equal(inspect.Config.User, "61023:61023");
    assert.equal(inspect.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(inspect.HostConfig.CapDrop, ["ALL"]);
    assert.ok(inspect.HostConfig.SecurityOpt.includes("no-new-privileges"));
    assert.deepEqual(inspect.HostConfig.Dns, [...NETWORK.upstreamResolvers], "resolves only through the pinned public resolvers");
    assert.equal(inspect.HostConfig.PortBindings && Object.keys(inspect.HostConfig.PortBindings).length, 0);
    const own = docker(["exec", name, "sh", "-c", [
      "id -u", "stat -c %u /data", "touch /data/probe && echo writable && rm /data/probe",
      "touch /opt/sdrr/cache-mirror/x 2>/dev/null || echo code-ro", "touch /x 2>/dev/null || echo root-ro",
      "stat -c %u:%a /usr/local/bin/node", "ls /data",
    ].join("; ")]);
    assert.equal(own.stdout.trim(), "61023\n61023\nwritable\ncode-ro\nroot-ro\n0:755\nobjects\ntmp", own.stdout + own.stderr);
    // Listening on its sdrr-svc address only: loopback inside its own namespace gets nothing.
    const lo = docker(["exec", name, "node", "-e", `require("node:net").connect(8088,"127.0.0.1").on("connect",()=>{console.log("open");process.exit(0)}).on("error",e=>{console.log(e.code);process.exit(0)})`]);
    assert.equal(lo.stdout.trim(), "ECONNREFUSED", lo.stdout + lo.stderr);
    // Nothing stored from failed lookups, and no token or request in the log (C8).
    assert.equal(docker(["exec", name, "sh", "-c", "find /data -type f | wc -l"]).stdout.trim(), "0");
    assert.doesNotMatch(logs(), /SECRET|job-token|deps-1|sdrr-blob|10\.213\.122\.50/);

    // A config that names another upstream: the process refuses to start (fail closed).
    const bad = join(dir, "cache-bad.json");
    writeFileSync(bad, config.replace("results-receiver.actions.githubusercontent.com", "evil.example"), { mode: 0o644 });
    const refused = docker(["run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "61023:61023", "--tmpfs", "/data:rw,size=1m,uid=61023,gid=61023", "-v", `${bad}:/etc/sdrr/cache-mirror.json:ro`, CACHE_MIRROR]);
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /config refused: resultsHost must be results-receiver\.actions\.githubusercontent\.com/);
    // Positive control: the generated config starts in the same command line (and, with no such address here, fails only at listen).
    const goodCfg = join(dir, "cache-good.json");
    writeFileSync(goodCfg, config, { mode: 0o644 });
    const good = docker(["run", "--rm", "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "61023:61023", "--tmpfs", "/data:rw,size=1m,uid=61023,gid=61023", "-v", `${goodCfg}:/etc/sdrr/cache-mirror.json:ro`, CACHE_MIRROR]);
    assert.equal(good.status, 1);
    assert.match(good.stderr, /EADDRNOTAVAIL/, "the config passed; only the missing address stopped it");
  } finally {
    for (const c of started.filter((s) => s.includes("-cache-"))) docker(["rm", "-f", c]);
    docker(["network", "rm", net]);
  }
});

test("the default plan and the test plan agree on everything but addresses", () => {
  assert.equal(Object.keys(DEFAULT_NETWORK.ips).join(), Object.keys(NET.ips).join());
});
