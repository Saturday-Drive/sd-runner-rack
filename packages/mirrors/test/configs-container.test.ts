import { test } from "node:test";
import assert from "node:assert/strict";
import { DNS_OOM_SCORE_ADJ } from "../src/container.ts";
import { DOCKER_RUNTIME_NAME, specProblems } from "../../isolation/src/index.ts";
import { BLOCKED_IPV4, NETWORK } from "@sdrr/shared";
import {
  DEFAULT_NETWORK, ORG_NPM_SCOPE, PRIVATE_V6, SANDBOX_RUNTIMES, aptCacherNgConfig, cacheMirrorConfig, containerName,
  dockerArgs, mirrorArgsProblems, mirrorCatalog, mirrorEndpoints, mirrorRunArgs, proxpiEnv, purgePlan, renderConfig, runPurge, unboundConfig,
  verdaccioConfig, volumeName, type MirrorRunOptions, type MirrorSpec,
} from "../src/index.ts";

const byName = () => Object.fromEntries(mirrorCatalog().map((m) => [m.name, m])) as Record<string, MirrorSpec>;
const published = (m: MirrorSpec): MirrorSpec => ({ ...m, image: { ...m.image, digest: m.image.digest ?? "sha256:" + "e".repeat(64) } });
const RESOLVERS = [...NETWORK.upstreamResolvers];
/** Run options for tests: a sandbox runtime, a config path, the rack DNS cache, explicitly enabled. */
const opts = (extra: Partial<MirrorRunOptions> = {}): MirrorRunOptions => ({ runtime: "runsc", configHostPath: "/x", resolvers: RESOLVERS, enabled: true, ...extra });

test("verdaccio: one upstream, nobody can publish, org scope never proxied, no request log (C1 C3 C5 C8)", () => {
  const c = verdaccioConfig(byName().npm!);
  const urls = [...c.matchAll(/url:\s*(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(urls, ["https://registry.npmjs.org/"]);
  assert.match(c, /max_users: -1/);
  // publish/unpublish only for a group no user is in, on every package rule.
  // Package-rule values only (same line); the top-level `publish:` block has none.
  const publishes = [...c.matchAll(/^[ \t]+(?:un)?publish:[ \t]+(\S+)/gm)].map((m) => m[1]);
  assert.ok(publishes.length >= 4 && publishes.every((g) => g === "sdrr-nobody"), JSON.stringify(publishes));
  assert.doesNotMatch(c, /publish:\s*\$(all|anonymous|authenticated)/);
  // The org scope block has no proxy line.
  const scope = c.split(`'${ORG_NPM_SCOPE}/*':`)[1]!.split(/\n  '\*\*'/)[0]!;
  assert.doesNotMatch(scope, /proxy:/);
  assert.equal(ORG_NPM_SCOPE, "@saturday-drive");
  assert.match(c, /level: warn/);
  assert.match(c, /web:\n  enable: false/);
});

test("unbound: forwards only to the pinned resolvers over TLS, validates DNSSEC, refuses private answers", () => {
  const all = mirrorCatalog();
  const c = unboundConfig(byName().dns!, DEFAULT_NETWORK, all);
  const fwd = [...c.matchAll(/forward-addr:\s*(\S+)/g)].map((m) => m[1]);
  assert.deepEqual(fwd, ["9.9.9.9@853#dns.quad9.net", "1.1.1.2@853#security.cloudflare-dns.com"]);
  assert.match(c, /forward-tls-upstream: yes/);
  assert.match(c, /forward-first: no/); // never falls back to recursing itself
  assert.match(c, /trust-anchor-file: "\/usr\/share\/dns\/root.key"/);
  for (const r of BLOCKED_IPV4) assert.ok(c.includes(`private-address: ${r}`), `private-address ${r}`);
  // IPv6 forms that can carry an IPv4 LAN address (6to4, NAT64 well-known and local-use), plus ULA and link-local.
  for (const r of ["2002::/16", "64:ff9b::/96", "64:ff9b:1::/48", "::ffff:0:0/96", "fc00::/7", "fe80::/10", "::1/128"]) {
    assert.ok(PRIVATE_V6.includes(r), r);
    assert.ok(c.includes(`private-address: ${r}`), `private-address ${r}`);
  }
  assert.match(c, /access-control: 0\.0\.0\.0\/0 refuse/);
  assert.match(c, new RegExp(`access-control: ${DEFAULT_NETWORK.jobSubnet.replace(/\./g, "\\.")} allow`));
  assert.match(c, /log-queries: no/);
  assert.match(c, /control-enable: no/);
  for (const z of ["local.", "lan.", "home.arpa.", "internal."]) assert.ok(c.includes(`local-zone: "${z}" static`), z);
  // Every mirror name resolves locally to its fixed address.
  for (const m of all.filter((x) => x.name !== "dns")) {
    assert.ok(c.includes(`local-data: "${m.name}.mirror.sdrr.internal. 60 IN A ${DEFAULT_NETWORK.ips[m.name]}"`), m.name);
  }
});

test("unbound: an upstream without a known TLS name is refused (no silent plaintext)", () => {
  const dns = byName().dns!;
  assert.throws(() => unboundConfig({ ...dns, upstreams: [{ host: "8.8.8.8", port: 853 }] }, DEFAULT_NETWORK, mirrorCatalog()), /no known TLS name/);
});

test("proxpi: fixed index, no extra indexes, cache size = quota", () => {
  const p = byName().pypi!;
  const env = proxpiEnv(p);
  assert.match(env, /^PROXPI_INDEX_URL=https:\/\/pypi\.org\/simple\/$/m);
  assert.match(env, /^PROXPI_EXTRA_INDEX_URLS=$/m);
  assert.match(env, new RegExp(`^PROXPI_CACHE_SIZE=${p.quotaBytes}$`, "m"));
});

test("apt-cacher-ng: no CONNECT tunnelling, only Ubuntu archives", () => {
  const c = aptCacherNgConfig(byName().apt!);
  assert.match(c, /^PassThroughPattern: \^\$$/m);
  assert.match(c, /ForceManaged: 1/);
  assert.match(c, /http:\/\/archive\.ubuntu\.com\/ubuntu http:\/\/security\.ubuntu\.com\/ubuntu/);
});

test("cache mirror config: off by default", () => {
  assert.equal(JSON.parse(cacheMirrorConfig(byName().cache!)).enabled, false);
});

test("renderConfig covers every mirror", () => {
  const all = mirrorCatalog();
  for (const m of all) assert.ok(renderConfig(m, DEFAULT_NETWORK, all).length > 50, m.name);
});

test("container args: hardened per C7", () => {
  const npm = published(byName().npm!);
  const a = mirrorRunArgs(npm, opts({ configHostPath: "/var/lib/sdrr/mirrors/npm/config.yaml" }));
  const has = (...xs: string[]) => xs.every((x, i) => a[a.indexOf(xs[0]!) + i] === x);
  assert.ok(has("--runtime", "runsc"));
  assert.ok(has("--network", "sdrr-svc"));
  assert.ok(has("--ip", DEFAULT_NETWORK.ips.npm));
  assert.ok(a.includes("--read-only"));
  assert.ok(has("--cap-drop", "ALL"));
  assert.ok(has("--security-opt", "no-new-privileges"));
  assert.ok(has("--user", npm.user));
  assert.ok(a.includes(`type=bind,src=/var/lib/sdrr/mirrors/npm/config.yaml,dst=${npm.configPath},readonly`));
  assert.ok(a.includes(`type=volume,src=${volumeName(npm)},dst=${npm.dataPath}`));
  assert.ok(a.includes(`ghcr.io/saturday-drive/sdrr-verdaccio@${npm.image.digest}`));
  assert.deepEqual(a.flatMap((x, i) => (x === "--dns" ? [a[i + 1]] : [])), RESOLVERS, "resolves only through the pinned public resolvers");
  // Never: published ports, privileged, host namespaces, docker socket, devices, caps.
  for (const bad of ["-p", "--publish", "--privileged", "--cap-add", "--device", "--pid", "--userns", "--log-opt"]) assert.ok(!a.includes(bad), bad);
  assert.ok(has("--ipc", "private") && has("--cgroupns", "private") && has("--log-driver", "none") && has("--restart", "no"));
  assert.ok(!a.some((x) => /docker\.sock|=host\b/.test(x)));
  assert.equal(containerName(npm), "sdrr-mirror-npm");
});

test("container args: plain runc and unknown runtimes are refused", () => {
  const npm = published(byName().npm!);
  for (const rt of ["runc", "", "io.containerd.runc.v2", "RUNSC"]) {
    assert.throws(() => mirrorRunArgs(npm, opts({ runtime: rt })), /never allowed/, rt);
  }
  for (const rt of SANDBOX_RUNTIMES) assert.doesNotThrow(() => mirrorRunArgs(npm, opts({ runtime: rt })));
});

test("container args: unpublished, disabled, root or odd config paths are refused", () => {
  const all = byName();
  const npm = published(all.npm!);
  // Without a digest (as before a publish): refused. The committed catalog pins both.
  const unpinned = (m: MirrorSpec): MirrorSpec => ({ ...m, image: { ...m.image, digest: null } });
  assert.throws(() => mirrorRunArgs(unpinned(all.dns!), opts()), /no pinned digest/);
  assert.throws(() => mirrorRunArgs(unpinned(all.npm!), opts()), /no pinned digest/);
  assert.doesNotThrow(() => mirrorRunArgs(all.dns!, opts()), "dns is pinned in the committed catalog");
  assert.throws(() => mirrorRunArgs(published(all.apt!), opts({ enabled: undefined })), /apt-get install/);
  // npm is on by default (the agent enforces its quota): runs once published.
  assert.doesNotThrow(() => mirrorRunArgs(npm, opts({ enabled: undefined })));
  assert.throws(() => mirrorRunArgs({ ...npm, user: "0:0" }, opts()), /non-root/);
  assert.throws(() => mirrorRunArgs({ ...npm, user: "verdaccio" }, opts()), /non-root/);
  assert.throws(() => mirrorRunArgs(npm, opts({ configHostPath: "relative/path" })), /absolute/);
  assert.throws(() => mirrorRunArgs(npm, opts({ configHostPath: "/a/../etc/shadow" })), /absolute/);
  assert.throws(() => mirrorRunArgs(npm, opts({ configHostPath: "/a,dst=/etc" })), /absolute/);
  // The cache mirror runs only when its flag is set AND it's published.
  assert.throws(() => mirrorRunArgs(published(all.cache!), opts({ enabled: undefined })), /spike/);
  assert.doesNotThrow(() => mirrorRunArgs(published(all.cache!), opts()));
});

test("container args: every mirror but the DNS cache resolves only through the pinned public resolvers (--dns)", () => {
  for (const m of mirrorCatalog().map(published)) {
    const a = mirrorRunArgs(m, opts());
    const dnsFlags = a.flatMap((x, i) => (x === "--dns" ? [a[i + 1]] : []));
    // The DNS cache forwards to fixed IPs over TLS and needs no resolver itself.
    assert.deepEqual(dnsFlags, m.name === "dns" ? [] : RESOLVERS, m.name);
    // The flag sits before the image (anything after it is the command).
    if (m.name !== "dns") assert.ok(a.indexOf("--dns") < a.findIndex((x) => x.includes("@sha256:")), m.name);
  }
  // Fail closed: anything but exactly the pinned resolvers is refused, never left to Docker's default (the host's resolvers).
  const npm = published(byName().npm!);
  for (const bad of [
    [], ["9.9.9.9"], ["1.1.1.2", "9.9.9.9"], ["8.8.8.8", "1.1.1.2"], ["192.168.1.1"], ["10.213.21.53"],
    ["9.9.9.9", "1.1.1.2", "8.8.8.8"], ["9.9.9.9 --privileged", "1.1.1.2"], undefined as unknown as string[],
  ]) {
    assert.throws(() => mirrorRunArgs(npm, opts({ resolvers: bad })), /resolvers/, JSON.stringify(bad));
  }
  // The DNS cache itself doesn't need any.
  assert.doesNotThrow(() => mirrorRunArgs(published(byName().dns!), opts({ resolvers: undefined as unknown as string[] })));
});

// Issue #40 S5: an allowlist for mirror args, run before every start.
test("S5: mirrorArgsProblems accepts exactly what mirrorRunArgs builds, for every mirror (and with the agent's spec label)", () => {
  for (const m of mirrorCatalog().map(published)) {
    const o = opts({ configHostPath: `/var/lib/sdrr/mirrors/${m.name}/conf` });
    const a = mirrorRunArgs(m, o);
    assert.deepEqual(mirrorArgsProblems(a, m, o), [], m.name);
    // What the agent's startMirror finally runs (packages/agent/src/mirrors.ts): the spec label after `run -d`.
    const labelled = ["run", "-d", "--label", `sdrr.spec=${"a".repeat(64)}`, ...a.slice(2)];
    assert.deepEqual(mirrorArgsProblems(labelled, m, o), [], `${m.name} labelled`);
    // Hardening that every mirror has (C7), and no boot-time restart.
    for (const [f, v] of [["--ipc", "private"], ["--cgroupns", "private"], ["--log-driver", "none"], ["--restart", "no"]] as const) {
      assert.equal(a[a.indexOf(f) + 1], v, `${m.name} ${f}`);
    }
    assert.ok(!a.includes("unless-stopped") && !a.includes("always") && !a.some((x) => x.startsWith("on-failure")), `${m.name}: Docker never starts it at boot`);
  }
});

test("S5: mirrorArgsProblems refuses every weaker or foreign argument (negative cases)", () => {
  const npm = published(byName().npm!);
  const dns = published(byName().dns!);
  const o = opts({ configHostPath: "/var/lib/sdrr/mirrors/npm/conf" });
  const good = mirrorRunArgs(npm, o);
  const img = good.findIndex((x) => x.includes("@sha256:"));
  const set = (f: string, v: string) => good.map((x, i) => (good[i - 1] === f ? v : x));
  const drop = (f: string, n = 2) => { const i = good.indexOf(f); return [...good.slice(0, i), ...good.slice(i + n)]; };
  const insert = (...xs: string[]) => [...good.slice(0, 2), ...xs, ...good.slice(2)];
  const cases: Array<[string, string[], RegExp]> = [
    ["--privileged", insert("--privileged"), /--privileged is not allowed/],
    ["restart at boot", set("--restart", "unless-stopped"), /--restart .*bad value "unless-stopped"/],
    ["restart always", set("--restart", "always"), /--restart/],
    ["no --ipc", drop("--ipc"), /missing --ipc/],
    ["host ipc", set("--ipc", "host"), /--ipc: bad value "host"/],
    ["host cgroupns", set("--cgroupns", "host"), /--cgroupns: bad value "host"/],
    ["json logs", set("--log-driver", "json-file"), /--log-driver: bad value/],
    ["log opts back", insert("--log-opt", "max-size=10m"), /--log-opt is not allowed/],
    ["no --read-only", drop("--read-only", 1), /missing --read-only/],
    ["caps kept", set("--cap-drop", "NET_RAW"), /--cap-drop: bad value/],
    ["seccomp off", set("--security-opt", "seccomp=unconfined"), /--security-opt: bad value/],
    ["runc", set("--runtime", "runc"), /never runc/],
    ["bench-only runtime", set("--runtime", "runsc-tuned"), /never runc/],
    ["host network", set("--network", "host"), /--network: bad value/],
    ["another address", set("--ip", "10.213.21.99"), /--ip: bad value/],
    ["root", set("--user", "0:0"), /--user: bad value/],
    ["a possible host account", set("--user", "1000:1000"), /--user: bad value/],
    ["a host-range gid", set("--user", `${npm.user.split(":")[0]}:1000`), /--user: bad value/],
    ["no pids limit", drop("--pids-limit"), /missing --pids-limit/],
    ["swap", set("--memory-swap", "4g"), /memory-swap/],
    ["tmpfs exec", set("--tmpfs", "/tmp:rw,size=64m"), /--tmpfs: bad value/],
    ["host mount", insert("--mount", "type=bind,src=/,dst=/host"), /mounts must be exactly/],
    ["docker socket", insert("-v", "/run/sdrr/docker.sock:/var/run/docker.sock"), /-v is not allowed/],
    ["writable config", good.map((x) => x.replace(/,readonly$/, "")), /mounts must be exactly/],
    ["published port", insert("-p", "4873:4873"), /-p is not allowed/],
    ["a resolver of its own", insert("--dns", "192.168.1.1"), /--dns must be/],
    ["an OOM score for a package mirror", insert("--oom-score-adj", "-1000"), /--oom-score-adj: only the DNS cache/],
    ["a foreign label", insert("--label", "x=y"), /--label .*bad value/],
    ["two spec labels", insert("--label", `sdrr.spec=${"a".repeat(64)}`, "--label", `sdrr.spec=${"b".repeat(64)}`), /--label given 2 times/],
    ["a sysctl", insert("--sysctl", "net.ipv4.ip_forward=1"), /--sysctl net\.ipv4\.ip_forward=1 is not allowed/],
    ["extra env", insert("-e", "NODE_OPTIONS=--inspect"), /env must be exactly/],
    ["env by name", insert("-e", "GITHUB_TOKEN"), /env must be exactly/],
    ["unpinned image", good.map((x, i) => (i === img ? "verdaccio/verdaccio:latest" : x)), /pinned image/],
    ["another image", good.map((x, i) => (i === img ? `evil/image@sha256:${"0".repeat(64)}` : x)), /pinned image/],
    ["another command", [...good, "--listen", "0.0.0.0:22"], /command .* is not npm's own/],
    ["--flag=value spelling", good.map((x, i) => (x === "--ipc" ? "--ipc=private" : good[i - 1] === "--ipc" ? "--cgroupns" : x)), /--ipc=private is not allowed/],
  ];
  for (const [what, args, want] of cases) {
    const p = mirrorArgsProblems(args, npm, o);
    assert.ok(p.some((x) => want.test(x)), `${what}: ${JSON.stringify(p)}`);
  }
  // The DNS cache: its OOM score is required and exact; no resolver; its sysctl is the only one allowed.
  const od = opts({ configHostPath: "/var/lib/sdrr/mirrors/dns/unbound.conf" });
  const d = mirrorRunArgs(dns, od);
  assert.deepEqual(mirrorArgsProblems(d, dns, od), []);
  const di = d.indexOf("--oom-score-adj");
  assert.ok(mirrorArgsProblems([...d.slice(0, di), ...d.slice(di + 2)], dns, od).some((x) => /only the DNS cache, exactly -500/.test(x)));
  assert.ok(mirrorArgsProblems(d.map((x, i) => (i === di + 1 ? "-1000" : x)), dns, od).some((x) => /exactly -500/.test(x)));
  assert.ok(mirrorArgsProblems(d.map((x) => (x === "net.ipv4.ip_unprivileged_port_start=53" ? "net.ipv4.ip_unprivileged_port_start=0" : x)), dns, od).some((x) => /--sysctl .* is not allowed/.test(x)));
  // A sysctl value with a tail is not the allowed value (the whole value is compared).
  assert.ok(mirrorArgsProblems(d.map((x) => (x === "net.ipv4.ip_unprivileged_port_start=53" ? "net.ipv4.ip_unprivileged_port_start=53=x" : x)), dns, od).some((x) => /--sysctl .* is not allowed/.test(x)));
  // mirrorRunArgs itself refuses to hand out args the checker refuses (a catalog entry with a foreign sysctl).
  assert.throws(() => mirrorRunArgs({ ...npm, sysctls: { "kernel.shm_rmid_forced": "1" } }, o), /refusing weaker container args: .*--sysctl/);
  assert.throws(() => mirrorRunArgs({ ...npm, env: { ...npm.env, LD_PRELOAD: "/tmp/x.so" } }, o), /refusing weaker container args/);
  assert.throws(() => mirrorRunArgs({ ...npm, user: "1000:1000" }, o), /refusing weaker container args: .*--user/);
});

test("S5: SANDBOX_RUNTIMES are exactly the runtimes the rack engine registers (no bench-only names)", () => {
  assert.deepEqual([...SANDBOX_RUNTIMES].sort(), [...new Set(Object.values(DOCKER_RUNTIME_NAME))].sort());
  for (const bench of ["runsc-tuned", "kata-fc", "runc"]) assert.ok(!(SANDBOX_RUNTIMES as readonly string[]).includes(bench), bench);
});

test("S5: the cache mirror's *.blob.core.windows.net upstream passes the ruleset's upstream check (both sides agree)", () => {
  // What config/publish-rack.ts would write for the catalog's mirrors, every one enabled.
  const mirrors = mirrorEndpoints().map((e) => ({ name: e.name, ip: e.ip, ports: e.ports, upstreams: [...new Set(e.upstreams.map((u) => u.host))], enabled: true }));
  assert.ok(mirrors.find((m) => m.name === "cache")!.upstreams.includes("*.blob.core.windows.net"));
  const spec = { jobSubnet: DEFAULT_NETWORK.jobSubnet, svcSubnet: DEFAULT_NETWORK.serviceSubnet, dnsCacheIp: DEFAULT_NETWORK.ips.dns, mirrors,
    resolvers: [...NETWORK.upstreamResolvers], wan4: [], dropForeignForward: true };
  assert.deepEqual(specProblems(spec), []);
});

test("container args: DNS gets the namespaced port sysctl and its own command", () => {
  const dns = published(byName().dns!);
  const a = mirrorRunArgs(dns, opts({ configHostPath: "/var/lib/sdrr/mirrors/dns/unbound.conf", enabled: undefined }));
  assert.ok(a.includes("net.ipv4.ip_unprivileged_port_start=53"));
  assert.deepEqual(a.slice(-5), ["unbound", "-d", "-p", "-c", "/etc/unbound/unbound.conf"]);
  assert.ok(a.includes(`ghcr.io/saturday-drive/sdrr-unbound@${dns.image.digest}`));
});

test("purge: stops, removes containers and volumes, restarts only what may run", () => {
  const all = mirrorCatalog();
  const plan = purgePlan(all, () => ({ runtime: "runsc", configHostPath: "/var/lib/sdrr/mirrors/c", resolvers: RESOLVERS }));
  const kinds = plan.map((s) => s.kind);
  // Every mirror's volume is wiped, even ones that can't run now.
  for (const m of all) assert.ok(plan.some((s) => s.kind === "rm-volume" && s.volume === volumeName(m)), m.name);
  // All wipes come before any start.
  assert.ok(kinds.lastIndexOf("rm-volume") < kinds.indexOf("start"));
  // dns, npm and pypi start again (pinned, on by default); apt and cache are disabled.
  assert.deepEqual(plan.filter((s) => s.kind === "start").map((s) => (s as { mirror: string }).mirror), ["dns", "npm", "pypi"]);
  assert.deepEqual(dockerArgs({ kind: "rm-volume", volume: "v" }), ["volume", "rm", "-f", "v"]);
});

test("purge: missing containers are fine, a failed wipe or start is reported", async () => {
  const plan = purgePlan(mirrorCatalog(), () => ({ runtime: "runsc", configHostPath: "/x", resolvers: RESOLVERS }));
  const okRun = await runPurge(plan, async (a) => (a[0] === "stop" ? { code: 1, stderr: "Error: No such container: x" } : { code: 0, stderr: "" }));
  assert.equal(okRun.ok, true);
  const bad = await runPurge(plan, async (a) => (a[0] === "volume" ? { code: 1, stderr: "volume is in use" } : { code: 0, stderr: "" }));
  assert.equal(bad.ok, false);
  assert.ok(bad.failed.every((f) => f.step.kind === "rm-volume"));
  const startFail = await runPurge(plan, async (a) => (a[0] === "run" ? { code: 125, stderr: "No such container (weird)" } : { code: 0, stderr: "" }));
  assert.equal(startFail.ok, false, "a failed start is never excused, whatever it says");
});

test("#25: only the DNS cache gets a negative OOM score (-500, like the agent and the rack engine); no other mirror does", () => {
  for (const m of Object.values(byName())) {
    const a = mirrorRunArgs(published(m), opts({ configHostPath: `/var/lib/sdrr/mirrors/${m.name}/conf` }));
    const i = a.indexOf("--oom-score-adj");
    if (m.name === "dns") {
      assert.equal(a[i + 1], "-500");
      assert.equal(DNS_OOM_SCORE_ADJ, -500);
      assert.ok(i < a.indexOf(a.find((x) => x.includes("@sha256:"))!), "a flag, before the image");
    } else assert.equal(i, -1, `${m.name} keeps the default score`);
  }
});

test("#27: purgePlan with start:false wipes the same way but starts nothing; it still refuses a plan that couldn't start (runc) before removing anything", () => {
  const o = () => ({ runtime: "runsc", configHostPath: "/var/lib/sdrr/mirrors/c", resolvers: RESOLVERS });
  const full = purgePlan(mirrorCatalog(), o);
  const wipe = purgePlan(mirrorCatalog(), o, { start: false });
  assert.deepEqual(wipe, full.filter((s) => s.kind !== "start"), "the same stop / rm / rm-volume steps, in order");
  assert.equal(wipe.filter((s) => (s.kind as string) === "start").length, 0);
  for (const start of [true, false]) {
    assert.throws(() => purgePlan(mirrorCatalog(), () => ({ ...o(), runtime: "runc" }), { start }), /never allowed/, `start: ${start}`);
  }
});
