/**
 * The install / remove cycle against a fake Ubuntu host: a temp dir as the
 * filesystem root and a fake Exec that answers dpkg-query, apt-get, curl,
 * gpg, sysctl, systemctl, tar and docker with state that changes as the
 * install runs. The properties that matter:
 *   - remove returns the filesystem to EXACTLY its state before enroll;
 *   - what the owner already had (packages, an apt repo, a sysctl value, a
 *     masked target) is left alone, and never removed;
 *   - a wrong key fingerprint or checksum aborts with nothing installed from it;
 *   - an install that fails half-way is still exactly removable.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { PROBE_DIR, rackDaemonConfig } from "@sdrr/isolation";
import { ChecksumMismatch, type InstallCtx } from "../src/install/ctx.ts";
import { enrollTurnedOnForwarding, loadManifest } from "../src/install/manifest.ts";
import { HOST_PACKAGES, PINS, type Pins } from "../src/install/pins.ts";
import { isOurPolicyRc, policyRcText } from "../src/install/service-hold.ts";
import { applyPlan, removeAll } from "../src/install/run.ts";
import { removeMachine, rulesRemovalProblems } from "../src/ops.ts";
import { INSTALL_STEPS, packagesStep, SNAPSHOT_MARK, agentCodeDirProblems, agentCodeStep, agentStep, checkoutCommit, cloneSourceRefusal, engineConfigProblems, hiddenFromStatus, installedAgentDir, nodeBinProblems, readRegularNoFollow, type InstallInput, type NodeBinFs } from "../src/install/steps.ts";
import { StepFailed } from "../src/install/manifest.ts";
import { realExec } from "../src/sys.ts";
import { spawnSync } from "node:child_process";
import { readlinkSync, symlinkSync } from "node:fs";

/** This checkout: the agent's source for the install tests. */
const REPO = join(import.meta.dirname, "..", "..", "..");
import { spec } from "../../isolation/test/fixtures.ts";
import type { Call } from "./helpers.ts";
import { DOCKER_FORWARD_DROP, nftChains } from "./fakehost.ts";
import { fakeAccounts, fakeExec, quietLog, seedAccounts, withTmp } from "./helpers.ts";

const GVISOR_BYTES = Buffer.from("fake gvisor tarball");
const KATA_BYTES = Buffer.from("fake kata tarball");
/** A fake armored key file holding these primary keys (the fake gpg reads the KEY lines). */
const keyFile = (fprs: string[]) => `-----BEGIN PGP PUBLIC KEY BLOCK-----\n${fprs.map((p) => `KEY ${p}\n`).join("")}-----END PGP PUBLIC KEY BLOCK-----\n`;
const OTHER_FPR = "0123456789ABCDEF0123456789ABCDEF01234567";
const sha = (a: "sha256" | "sha512", b: Buffer) => createHash(a).update(b).digest("hex");
const TEST_PINS: Pins = {
  docker: { ...PINS.docker },
  gvisor: { ...PINS.gvisor, sha512: sha("sha512", GVISOR_BYTES) },
  kata: { ...PINS.kata, sha256: sha("sha256", KATA_BYTES) },
};

interface SysState {
  installed: Set<string>;
  forward: string;
  masked: Set<string>;
  enabled: Set<string>;
  fingerprint: string;
  /** Primary-key fingerprints in the key Docker's URL serves (default: [fingerprint]). */
  downloadedKeys?: string[];
  networks: Map<string, unknown>;
  /** `docker info` of the started engine: runtimes TAB default. */
  engineInfo?: string;
  failOn?: (c: Call) => boolean;
  /** `nft -j list chains` stdout (unset: the command fails, as without nft JSON support). */
  chains?: string;
  /** Container ids `ctr --namespace sdrr containers list --quiet` prints (default none). */
  containers?: string[];
  /** The checkout's HEAD (default "a" x 40) and `git status --porcelain` output (default clean). */
  gitHead?: string;
  gitStatus?: string;
  /** `git ls-files -v -z` output (default: nothing hidden from status). */
  gitLsFiles?: string;
  /** chown calls ("owner path"), recorded by the fake. */
  chowns?: string[];
  /**
   * Like real docker-ce on Ubuntu: installing it starts the system
   * docker.service from its postinst, unless /usr/sbin/policy-rc.d exits 101.
   * That dockerd turns ip_forward on and sets iptables' FORWARD policy to drop
   * (s5, 2026-12-01).
   */
  aptStartsDocker?: boolean;
  /** Set by the fake when docker.service was started by the install. */
  systemDockerStarted?: boolean;
  /** /usr/sbin/policy-rc.d as apt-get saw it while installing (null = absent). */
  policyRcDuringInstall?: string | null;
}

/** A fake Ubuntu host. Files live under `root`; commands mutate `s`. */
function fakeUbuntu(root: string, s: SysState) {
  const r = (p: string) => (p.startsWith(root) ? p : join(root, p));
  return fakeExec((c) => {
    if (s.failOn?.(c)) return { code: 1, stderr: `injected failure: ${c.cmd} ${c.args.join(" ")}` };
    const acct = fakeAccounts(root, c, { chowns: s.chowns ?? [] });
    if (acct) return acct;
    const a = c.args;
    switch (c.cmd) {
      case "dpkg-query": return { stdout: s.installed.has(a[2]!) ? "install ok installed" : "unknown ok not-installed" };
      case "dpkg": return { stdout: "amd64\n" };
      case "apt-get":
        if (a[0] === "install") {
          const policy = r("/usr/sbin/policy-rc.d");
          s.policyRcDuringInstall = existsSync(policy) ? readFileSync(policy, "utf8") : null;
          // Like invoke-rc.d / deb-systemd-invoke: run the hook, 101 = start forbidden.
          const denied = s.policyRcDuringInstall !== null && spawnSync("sh", [policy]).status === 101;
          if (s.aptStartsDocker && a.includes("docker-ce") && !denied) {
            s.systemDockerStarted = true;
            s.forward = "1";
            s.chains = nftChains([DOCKER_FORWARD_DROP]);
          }
        }
        if (a[0] === "install") for (const p of a.slice(3)) s.installed.add(p);
        if (a[0] === "purge") for (const p of a.slice(2)) s.installed.delete(p);
        return {};
      case "curl": {
        const out = a[a.indexOf("-o") + 1]!, url = a[a.length - 1]!;
        // Like real curl without --create-dirs: the directory must exist.
        if (!existsSync(dirname(out))) return { code: 23, stderr: `curl: (23) Failure writing output to destination: ${dirname(out)} doesn't exist` };
        writeFileSync(out, url.includes("gvisor") ? GVISOR_BYTES : url.includes("kata") ? KATA_BYTES : keyFile(s.downloadedKeys ?? [s.fingerprint]));
        return {};
      }
      case "gpg": {
        // --show-keys of a fake key file: one pub + fpr (+ a sub key) per "KEY <fpr>" line.
        const fprs = [...readFileSync(a[a.length - 1]!, "utf8").matchAll(/^KEY (\w+)$/gm)].map((m) => m[1]!);
        return { stdout: fprs.map((p) => `pub:-:4096:1:${p.slice(-16)}:1487788586:::-:::escaESCA:\nfpr:::::::::${p}:\nuid:-::::1487788586::X::Docker Release (CE deb) <docker@docker.com>::::::::::0:\nsub:-:4096:1:7EA0A9C3F273FCD8:1487792064::::::s:\nfpr:::::::::D3306A018370199E527AE7997EA0A9C3F273FCD8:\n`).join("") };
      }
      case "sysctl":
        if (a[0] === "-n") return { stdout: `${s.forward}\n` };
        if (a[0] === "-w") s.forward = a[1]!.split("=")[1]!;
        return {};
      case "systemctl": {
        if (a[0] === "is-enabled") return { stdout: s.masked.has(a[1]!) ? "masked\n" : "static\n" };
        if (a[0] === "mask") s.masked.add(a[1]!);
        if (a[0] === "unmask") s.masked.delete(a[1]!);
        if (a[0] === "enable") for (const u of a.slice(2)) s.enabled.add(u);
        if (a[0] === "disable") for (const u of a.slice(2)) s.enabled.delete(u);
        // Like systemd: stopping a unit with no unit file fails with exit 5.
        if (a[0] === "stop" && !existsSync(r(`/etc/systemd/system/${a[1]}`))) return { code: 5, stderr: `Failed to stop ${a[1]}: Unit ${a[1]} not loaded.\n` };
        if (a[0] === "stop") s.enabled.delete(a[1]!);
        // Enabled with --now = running, in this fake.
        if (a[0] === "is-active") return s.enabled.has(a[1]!) ? { stdout: "active\n" } : { code: 3, stdout: "inactive\n" };
        return {};
      }
      case "tar": {
        const dir = r(a[a.indexOf("-C") + 1]!);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, a.includes("--zstd") ? "kata-marker" : "runsc"), "bin");
        return {};
      }
      case "docker": {
        const d = a.slice(2);
        if (d[0] === "info") {
          if (s.engineInfo) return { stdout: s.engineInfo };
          // Like dockerd: what daemon.json configures, plus the built-in runc.
          const cfg = JSON.parse(readFileSync(r("/etc/sd-runner-rack/docker/daemon.json"), "utf8"));
          return { stdout: `${JSON.stringify({ ...cfg.runtimes, runc: { path: "runc" } })}\t${JSON.stringify(cfg["default-runtime"])}\n` };
        }
        if (d[0] === "network" && d[1] === "inspect") {
          const n = s.networks.get(d[2]!);
          return n ? { stdout: JSON.stringify([n]) } : { code: 1 };
        }
        if (d[0] === "network" && d[1] === "create") {
          const name = d[d.length - 1]!, subnet = d[d.indexOf("--subnet") + 1]!;
          s.networks.set(name, { Driver: "bridge", EnableIPv6: false, Options: { "com.docker.network.bridge.name": name, "com.docker.network.bridge.enable_icc": "false" }, IPAM: { Config: [{ Subnet: subnet, Gateway: d[d.indexOf("--gateway") + 1] }] } });
          return {};
        }
        if (d[0] === "pull") return {};
        return { code: 1, stderr: `unexpected docker ${d.join(" ")}` };
      }
      case "sshd": return {};
      case "git":
        if (a.includes("--show-toplevel")) return { stdout: `${a[a.indexOf("-C") + 1]}\n` };
        if (a.includes("rev-parse")) return { stdout: `${s.gitHead ?? "a".repeat(40)}\n` };
        if (a.includes("status")) return { stdout: s.gitStatus ?? "" };
        if (a.includes("ls-files")) return { stdout: s.gitLsFiles ?? "" };
        return { code: 1, stderr: `unexpected git ${a.join(" ")}` };
      case "ctr":
        if (a.join(" ") === "--namespace sdrr containers list --quiet") return { stdout: (s.containers ?? []).map((x) => `${x}\n`).join("") };
        return { code: 1, stderr: `unexpected ctr ${a.join(" ")}` };
      case "nft":
        if (a.join(" ") === "-j list chains") return s.chains !== undefined ? { stdout: s.chains } : { code: 1, stderr: "Error: unexpected nft" };
        return { code: 1, stderr: `unexpected nft ${a.join(" ")}` };
      default: return { code: 127, stderr: `unexpected command ${c.cmd}` };
    }
  });
}

/** Every file under root (relative path -> sha256), for exact before/after comparison. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { out[`${relative(root, p)}/`] = "dir"; walk(p); }
      else out[relative(root, p)] = e.isSymbolicLink() ? "link" : createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return out;
}

/** A minimal Ubuntu: os-release, apt dirs, a home with an SSH key, sshd present. */
function seedHost(root: string, extra: (root: string) => void = () => undefined) {
  for (const d of ["etc/apt/sources.list.d", "etc/apt/apt.conf.d", "etc/apt/keyrings", "etc/systemd/system", "etc/sysctl.d", "etc/ssh/sshd_config.d", "home/nico/.ssh", "usr/sbin", "opt", "var/lib", "run"]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "etc/os-release"), 'NAME="Ubuntu"\nVERSION_ID="26.04"\nVERSION_CODENAME=resolute\n');
  writeFileSync(join(root, "home/nico/.ssh/authorized_keys"), "ssh-ed25519 AAAA nico\n");
  writeFileSync(join(root, "usr/sbin/sshd"), "");
  writeFileSync(join(root, "etc/apt/apt.conf.d/20auto-upgrades"), 'APT::Periodic::Update-Package-Lists "0";\n');
  seedAccounts(root);
  extra(root);
}

const INPUT = (runtime: InstallInput["runtime"] = "gvisor"): InstallInput => ({
  runtime, spec: spec(), local: { slots: 1, lan: { hosts: [], names: [] }, machine_id: "abcdefghij", machine_public_key: "A".repeat(43) },
  rackJson: '{"rack_config_version":3}\n', images: [`ghcr.io/saturday-drive/sdrr-base@sha256:${"b".repeat(64)}`],
  probeSource: PROBE_DIR, agentSource: REPO, nodeBin: "/usr/bin/node",
});

const state = (over: Partial<SysState> = {}): SysState => ({
  installed: new Set(["curl"]), forward: "0", masked: new Set(["hibernate.target"]), enabled: new Set(), fingerprint: PINS.docker.fingerprint, networks: new Map(), ...over,
});

const ctxFor = (root: string, s: SysState): InstallCtx => ({ exec: fakeUbuntu(root, s), root, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z"), pins: TEST_PINS });
const MANIFEST = "/etc/sd-runner-rack/install-manifest.json";

test("install then remove leaves the filesystem exactly as it was, and puts system state back", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state();
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  // Spot checks of what got installed.
  assert.equal(statSync(join(root, "etc/sd-runner-rack/docker/daemon.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(root, "etc/sd-runner-rack/sdrr.nft")).mode & 0o777, 0o600);
  assert.match(readFileSync(join(root, "etc/apt/sources.list.d/sdrr-docker.sources"), "utf8"), /Suites: resolute[\s\S]*Signed-By: \/etc\/apt\/keyrings\/sdrr-docker\.asc/);
  assert.ok(readFileSync(join(root, "etc/ssh/sshd_config.d/90-sdrr.conf"), "utf8").includes("PasswordAuthentication no"));
  assert.ok(s.installed.has("docker-ce") && s.installed.has("nftables"));
  assert.equal(s.forward, "1");
  assert.ok(s.masked.has("sleep.target") && s.enabled.has("sdrr-docker.service") && s.enabled.has("sdrr-agent.service") && s.enabled.has("sdrr-nft.service"));
  assert.deepEqual([...s.networks.keys()].sort(), ["sdrr-svc", "sdrr0"]);
  assert.ok(readFileSync(join(root, "opt/sdrr/probe/selftest.ts"), "utf8").includes("discovery self-test"));

  const r = await removeAll(ctx, MANIFEST);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(snapshotTree(root), before, "every file and directory is back to its pre-install state");
  assert.ok(!s.installed.has("docker-ce") && !s.installed.has("nftables"), "packages we added are purged");
  assert.ok(s.installed.has("curl"), "a package the owner already had stays");
  assert.equal(s.forward, "0", "the sysctl is back to its previous value");
  assert.ok(s.masked.has("hibernate.target"), "a target the owner had masked stays masked");
  assert.ok(!s.masked.has("sleep.target"));
  assert.equal(s.enabled.size, 0);
  // Calling remove again is harmless.
  assert.deepEqual(await removeAll(ctx, MANIFEST), { undone: 0, errors: [], stoppedAt: null });
}));

test("the agent runs from a root-owned copy under /opt/sdrr/agent, never from the checkout; remove takes the copy back", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const dir = installedAgentDir(loadManifest(join(root, MANIFEST))!)!;
  assert.match(dir, /^\/opt\/sdrr\/agent\/0\.0\.0-[0-9a-f]{12}$/);
  // The unit runs the copy with the given node; nothing points into the checkout.
  const unit = readFileSync(join(root, "etc/systemd/system/sdrr-agent.service"), "utf8");
  assert.match(unit, new RegExp(`^ExecStart=/usr/bin/node ${dir}/packages/agent/src/main\\.ts$`, "m"));
  assert.ok(!unit.includes(REPO), "never the checkout");
  assert.match(unit, /^ProtectHome=yes$/m);
  // Exactly the four packages' package.json, src (and isolation's probe); no tests.
  for (const p of ["shared", "isolation", "mirrors", "agent"]) {
    assert.ok(existsSync(join(root, dir, "packages", p, "package.json")), p);
    assert.ok(!existsSync(join(root, dir, "packages", p, "test")), `${p}: no tests copied`);
  }
  assert.ok(existsSync(join(root, dir, "packages/isolation/probe/selftest.ts")));
  assert.equal(statSync(join(root, dir, "packages/agent/src/main.ts")).mode & 0o777, 0o644);
  // The copy actually loads on its own: node resolves @sdrr/* through its node_modules symlinks.
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const a = await import(${JSON.stringify(join(root, dir, "packages/agent/src/index.ts"))}); console.log(typeof a.buildAgent, typeof a.cachePurge)`], { encoding: "utf8", cwd: root });
  assert.equal(r.stdout.trim(), "function function", r.stderr);
  // Remove: the copy is gone, the filesystem is as before.
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before);
}));

/**
 * A fake filesystem for nodeBinProblems: `entries` maps a path to its owner
 * and mode (a trailing "/" in the key = a directory), `links` maps a symlink
 * to its target. Everything not listed is a root-owned 0755 directory.
 */
function nodeFs(entries: Record<string, { uid: number; mode: number }> = {}, links: Record<string, string> = {}): NodeBinFs {
  const resolve = (p: string): string => {
    const parts = p.split("/").filter(Boolean);
    let cur = "";
    for (let i = 0; i < parts.length; i++) {
      cur = `${cur}/${parts[i]}`;
      if (links[cur]) return resolve(links[cur] + (i + 1 < parts.length ? `/${parts.slice(i + 1).join("/")}` : ""));
    }
    return cur || "/";
  };
  return {
    // A binary (".../node") that isn't listed doesn't exist.
    realpath: (p) => { const r = resolve(p); if (r.endsWith("/node") && !(r in entries)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); return r; },
    stat: (p) => {
      const r = resolve(p);
      const f = entries[r];
      if (f) return { ...f, isFile: () => true, isDirectory: () => false };
      const d = entries[`${r}/`] ?? { uid: 0, mode: 0o40755 };
      return { ...d, isFile: () => false, isDirectory: () => true };
    },
  };
}

test("nodeBinProblems: the real binary and every directory up to / root-owned and not group/world-writable (negative cases)", () => {
  const ok = { uid: 0, mode: 0o100755 };
  // Fine: root-owned all the way; the REAL path is returned (it goes in ExecStart).
  assert.deepEqual(nodeBinProblems("/usr/bin/node", nodeFs({ "/usr/bin/node": ok })), { real: "/usr/bin/node", problems: [] });
  const viaLink = nodeBinProblems("/usr/local/bin/node", nodeFs({ "/opt/node-v22/bin/node": ok }, { "/usr/local/bin/node": "/opt/node-v22/bin/node" }));
  assert.deepEqual(viaLink, { real: "/opt/node-v22/bin/node", problems: [] });
  const bad = (path: string, f: NodeBinFs, why: RegExp) => {
    const r = nodeBinProblems(path, f);
    assert.equal(r.real, null, path);
    assert.ok(r.problems.some((p) => why.test(p)), `${path}: ${JSON.stringify(r.problems)}`);
  };
  // A user-owned parent directory (chown -R $USER /usr/local).
  bad("/usr/local/bin/node", nodeFs({ "/usr/local/bin/node": ok, "/usr/local/bin/": { uid: 1000, mode: 0o40755 } }), /directory \/usr\/local\/bin .*isn't owned by root/);
  bad("/usr/local/bin/node", nodeFs({ "/usr/local/bin/node": ok, "/usr/local/": { uid: 1000, mode: 0o40755 } }), /directory \/usr\/local .*isn't owned by root/);
  // A group-writable (or world-writable) directory.
  bad("/opt/node/bin/node", nodeFs({ "/opt/node/bin/node": ok, "/opt/node/": { uid: 0, mode: 0o40775 } }), /directory \/opt\/node .*writable by group or others/);
  bad("/opt/node/bin/node", nodeFs({ "/opt/node/bin/node": ok, "/opt/": { uid: 0, mode: 0o40777 } }), /directory \/opt .*writable by group or others/);
  // A symlink in a user-writable dir: /usr/local/bin/node -> a node under /usr/local/lib, both user-owned.
  bad("/usr/local/bin/node", nodeFs({ "/usr/local/lib/nodejs/bin/node": ok, "/usr/local/lib/": { uid: 1000, mode: 0o40755 }, "/usr/local/bin/": { uid: 1000, mode: 0o40755 } },
    { "/usr/local/bin/node": "/usr/local/lib/nodejs/bin/node" }), /directory \/usr\/local\/(bin|lib) .*isn't owned by root/);
  // A symlink whose target is safe, but it sits in a user-writable dir: refused too (fail closed).
  bad("/srv/tools/node", nodeFs({ "/usr/bin/node": ok, "/srv/tools/": { uid: 1000, mode: 0o40755 } }, { "/srv/tools/node": "/usr/bin/node" }), /directory \/srv\/tools .*isn't owned by root/);
  // A symlink into /home: refused by where it really is.
  bad("/usr/bin/node", nodeFs({ "/home/nico/.nvm/versions/node/v22/bin/node": { uid: 1000, mode: 0o100755 } }, { "/usr/bin/node": "/home/nico/.nvm/versions/node/v22/bin/node" }), /really \/home\/nico.*is under \/home/);
  // A binary under /home, /root or /tmp (and the other user trees).
  for (const p of ["/home/nico/.nvm/versions/node/v22/bin/node", "/root/node", "/tmp/node", "/var/tmp/node", "/run/user/1000/node", "/dev/shm/node"]) {
    bad(p, nodeFs({ [p]: ok }), /is under \/(home|root|tmp|var|run|dev).*Install Node 22\.18\+ system-wide/);
  }
  // The binary itself: not root's, writable, not a file, missing.
  bad("/usr/bin/node", nodeFs({ "/usr/bin/node": { uid: 1000, mode: 0o100755 } }), /node binary \/usr\/bin\/node isn't owned by root/);
  bad("/usr/bin/node", nodeFs({ "/usr/bin/node": { uid: 0, mode: 0o100775 } }), /writable by group or others/);
  bad("/usr/bin/node", { ...nodeFs({ "/usr/bin/node": ok }), stat: (p) => (p === "/usr/bin/node" ? { uid: 0, mode: 0o40755, isFile: () => false, isDirectory: () => true } : { uid: 0, mode: 0o40755, isFile: () => false, isDirectory: () => true }) }, /isn't a regular file/);
  bad("/usr/bin/node", nodeFs(), /can't be resolved/);
  bad("/usr/bin/node", { ...nodeFs({ "/usr/bin/node": ok }), stat: (p) => (p === "/usr/bin" ? null : nodeFs({ "/usr/bin/node": ok }).stat(p)) }, /directory \/usr\/bin .*can't be read/);
  // Not a plain absolute path.
  bad("node", nodeFs(), /absolute plain path/);
  bad("/usr/../home/x/node", nodeFs(), /absolute plain path/);
});

test("agent unit: ExecStart has the node binary's REAL path", () => withTmp(async (root) => {
  seedHost(root);
  const ok = { uid: 0, mode: 0o100755 };
  await applyPlan(ctxFor(root, state()), INSTALL_STEPS, { ...INPUT(), nodeBin: "/usr/local/bin/node",
    nodeBinFs: nodeFs({ "/opt/node-v22/bin/node": ok }, { "/usr/local/bin/node": "/opt/node-v22/bin/node" }) }, MANIFEST);
  assert.match(readFileSync(join(root, "etc/systemd/system/sdrr-agent.service"), "utf8"), /^ExecStart=\/opt\/node-v22\/bin\/node \/opt\/sdrr\/agent\/[^ ]+\/packages\/agent\/src\/main\.ts$/m);
  // And a refusal stops the step before the unit is written.
  const r2 = join(root, "r3");
  mkdirSync(r2);
  seedHost(r2);
  await assert.rejects(applyPlan(ctxFor(r2, state()), INSTALL_STEPS, { ...INPUT(), nodeBinFs: nodeFs({ "/usr/bin/node": ok, "/usr/bin/": { uid: 1000, mode: 0o40755 } }) }, MANIFEST), /directory \/usr\/bin .*isn't owned by root/);
  assert.ok(!existsSync(join(r2, "etc/systemd/system/sdrr-agent.service")));
}));

test("agent install refuses (negative cases): a node under /home or not root-owned, a source that isn't a checkout, a symlink in it, no recorded copy", () => withTmp(async (root) => {
  // node binary rules: nodeBinProblems.test below; here, that a refusal stops the step.
  seedHost(root);
  await assert.rejects(applyPlan(ctxFor(root, state()), INSTALL_STEPS, { ...INPUT(), nodeBin: "/home/nico/.nvm/bin/node" }, MANIFEST), /under \/home/);
  assert.ok(!existsSync(join(root, "etc/systemd/system/sdrr-agent.service")), "no unit written");
  // A source that isn't a checkout.
  const ctx2 = ctxFor(join(root, "r2"), state());
  mkdirSync(join(root, "r2"), { recursive: true });
  const m0 = { schema: 1 as const, tool: "sdrr" as const, created_at: "x", entries: [] };
  await assert.rejects(agentCodeStep.apply(ctx2, { ...INPUT(), agentSource: join(root, "nope") }, m0), /not an sd-runner-rack checkout/);
  // A symlink inside the source (it could point anywhere on the host).
  const fake = join(root, "fake-checkout");
  for (const p of ["shared", "isolation", "mirrors", "agent"]) { mkdirSync(join(fake, "packages", p, "src"), { recursive: true }); writeFileSync(join(fake, "packages", p, "package.json"), '{"version":"0.0.0"}'); }
  writeFileSync(join(fake, "packages/agent/src/main.ts"), "");
  symlinkSync("/etc/shadow", join(fake, "packages/shared/src/evil.ts"));
  await assert.rejects(agentCodeStep.apply(ctx2, { ...INPUT(), agentSource: fake }, m0), /refusing to copy .*evil\.ts: a symlink/);
  // The service step alone, without a recorded copy: refused.
  await assert.rejects(agentStep.apply(ctx2, INPUT(), m0), /agent's code isn't installed/);
}));

const FWD_DROP ='iifname != { "sdrr0", "sdrr-svc" } oifname != { "sdrr0", "sdrr-svc" } counter drop';

test("ip_forward was 0: enroll records it, the rules get the foreign-forward drop, remove puts 0 back", () => withTmp(async (root) => {
  seedHost(root);
  const s = state({ forward: "0" });
  const ctx = ctxFor(root, s);
  // The caller's spec says false: the manifest (what enroll saw) wins.
  await applyPlan(ctx, INSTALL_STEPS, { ...INPUT(), spec: spec({ dropForeignForward: false }) }, MANIFEST);
  const m = loadManifest(join(root, MANIFEST))!;
  assert.deepEqual(m.entries.find((e) => e.step === "sysctl")!.undo.find((a) => a.op === "sysctl"), { op: "sysctl", key: "net.ipv4.ip_forward", value: "0" });
  assert.equal(enrollTurnedOnForwarding(m), true);
  assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FWD_DROP));
  assert.equal(s.forward, "1");
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.equal(s.forward, "0");
}));

test("ip_forward was already 1 and a system Docker drops forwarding: no foreign-forward drop (the owner's routing keeps working), and remove leaves it at 1", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ forward: "1", chains: nftChains([DOCKER_FORWARD_DROP]) });
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST); // INPUT's spec says true: the manifest wins here too
  const m = loadManifest(join(root, MANIFEST))!;
  assert.equal(enrollTurnedOnForwarding(m), false);
  const rules = readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8");
  assert.ok(!rules.includes(FWD_DROP), "the rules leave the owner's forwarding alone");
  assert.ok(rules.includes('iifname "sdrr0" oifname "sdrr0" counter drop'), "the rack's own rules are all there");
  // Remove puts back the value from before enroll: 1, not a blanket 0.
  s.forward = "1";
  const calls = (ctx.exec as ReturnType<typeof fakeExec>).calls;
  const start = calls.length;
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.equal(s.forward, "1");
  assert.ok(calls.slice(start).some((c) => c.cmd === "sysctl" && c.args.join(" ") === "-w net.ipv4.ip_forward=1"));
  assert.deepEqual(snapshotTree(root), before, "the sysctl.d drop-in is gone too");
}));

test("ip_forward was already 1 but nothing else drops forwarding (or nft can't say): the nft step keeps the drop (fail closed)", () => withTmp(async (root) => {
  for (const chains of [nftChains(), undefined, "not json", nftChains([{ ...DOCKER_FORWARD_DROP, policy: "accept" }])]) {
    rmSync(join(root, "etc"), { recursive: true, force: true });
    seedHost(root);
    const s = state({ forward: "1", ...(chains !== undefined ? { chains } : {}) });
    const ctx = ctxFor(root, s);
    await applyPlan(ctx, INSTALL_STEPS, { ...INPUT(), spec: spec({ dropForeignForward: false }) }, MANIFEST);
    assert.equal(enrollTurnedOnForwarding(loadManifest(join(root, MANIFEST))), false, "the record says the owner forwarded");
    assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FWD_DROP), `drop kept for chains=${String(chains).slice(0, 40)}`);
    assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  }
}));

test("a re-run of enroll keeps the first run's ip_forward record (it never re-reads the 1 enroll set)", () => withTmp(async (root) => {
  seedHost(root);
  const s = state({ forward: "0", failOn: (c) => c.cmd === "systemctl" && c.args.join(" ") === "enable --now sdrr-docker.service" });
  const ctx = ctxFor(root, s);
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST));
  assert.equal(s.forward, "1");
  s.failOn = undefined;
  rmSync(join(root, "etc/sd-runner-rack/sdrr.nft"));
  // Re-run from a manifest without the nft step: it regenerates the rules from the ORIGINAL record.
  const m0 = loadManifest(join(root, MANIFEST))!;
  m0.entries = m0.entries.filter((e) => e.step !== "nft");
  writeFileSync(join(root, MANIFEST), JSON.stringify(m0));
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FWD_DROP));
  await removeAll(ctx, MANIFEST);
  assert.equal(s.forward, "0");
}));

test("s5 2026-12-01: installing docker-ce never starts the system Docker, so ip_forward 0 is recorded as 0 and the rules get the foreign-forward drop", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ forward: "0", aptStartsDocker: true });
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.equal(s.policyRcDuringInstall, policyRcText(process.pid), "apt ran with service starts denied");
  assert.equal(s.systemDockerStarted, undefined, "the system docker.service never started");
  assert.ok(!existsSync(join(root, "usr/sbin/policy-rc.d")), "the policy hook is gone right after the install");
  const m = loadManifest(join(root, MANIFEST))!;
  assert.deepEqual(m.entries.find((e) => e.step === "sysctl")!.undo.find((a) => a.op === "sysctl"), { op: "sysctl", key: "net.ipv4.ip_forward", value: "0" });
  assert.equal(enrollTurnedOnForwarding(m), true);
  assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FWD_DROP));
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.equal(s.forward, "0", "remove puts back the owner's 0");
  assert.deepEqual(snapshotTree(root), before);
}));

test("an owner's own policy-rc.d is never touched; if a package install still changes ip_forward, enroll puts it back and stops (fail closed), and remove purges the packages", () => withTmp(async (root) => {
  const OWNERS = "#!/bin/sh\n# the owner's: allow everything\nexit 0\n";
  seedHost(root, (r) => writeFileSync(join(r, "usr/sbin/policy-rc.d"), OWNERS, { mode: 0o755 }));
  const s = state({ forward: "0", aptStartsDocker: true });
  const ctx = ctxFor(root, s);
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /installing .*docker-ce.* changed net\.ipv4\.ip_forward from 0 to 1 .*put it back to 0 and stopped\. Reboot this machine/);
  assert.equal(s.policyRcDuringInstall, OWNERS, "apt saw the owner's file, not ours");
  assert.equal(readFileSync(join(root, "usr/sbin/policy-rc.d"), "utf8"), OWNERS, "the owner's file is unchanged");
  assert.equal(statSync(join(root, "usr/sbin/policy-rc.d")).mode & 0o777, 0o755);
  assert.equal(s.forward, "0", "forwarding is back to the owner's value");
  const m = loadManifest(join(root, MANIFEST))!;
  assert.equal(m.entries.find((e) => e.step === "sysctl"), undefined, "no ip_forward record was made from the changed value");
  assert.ok(m.entries.find((e) => e.step === "packages:partial")!.undo.some((a) => a.op === "apt-purge"), "the packages are recorded, so remove purges them");
  // After the reboot the message asks for (Docker's iptables state gone), a re-run resumes and records the owner's 0.
  s.chains = undefined;
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const m2 = loadManifest(join(root, MANIFEST))!;
  assert.deepEqual(m2.entries.find((e) => e.step === "sysctl")!.undo.find((a) => a.op === "sysctl"), { op: "sysctl", key: "net.ipv4.ip_forward", value: "0" });
  assert.ok(readFileSync(join(root, "etc/sd-runner-rack/sdrr.nft"), "utf8").includes(FWD_DROP));
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.ok(!s.installed.has("docker-ce"));
  assert.equal(s.forward, "0");
}));

test("the policy hook is removed even when apt-get install fails", () => withTmp(async (root) => {
  seedHost(root);
  let duringInstall: string | null = null;
  const s = state({
    failOn: (c) => {
      if (!(c.cmd === "apt-get" && c.args[0] === "install")) return false;
      duringInstall = readFileSync(join(root, "usr/sbin/policy-rc.d"), "utf8");
      return true;
    },
  });
  await assert.rejects(applyPlan(ctxFor(root, s), INSTALL_STEPS, INPUT(), MANIFEST), /apt-get install/);
  assert.equal(duringInstall, policyRcText(process.pid), "the hook was there while apt ran");
  assert.ok(!existsSync(join(root, "usr/sbin/policy-rc.d")), "and is gone after the failure");
}));

/** A pid with no running process (for a hook left by a killed enroll). */
function deadPid(): number {
  for (let p = 4_194_000; p > 4_000_000; p--) if (!existsSync(`/proc/${p}`)) return p;
  throw new Error("no free pid found");
}

test("the hook denies starts only while its enroll process lives; a leftover allows everything (it never blocks security-update restarts)", () => withTmp(async (root) => {
  const hook = join(root, "policy-rc.d");
  writeFileSync(hook, policyRcText(process.pid), { mode: 0o755 });
  assert.equal(spawnSync("sh", [hook, "docker.service", "start"]).status, 101, "enroll alive: forbidden");
  writeFileSync(hook, policyRcText(deadPid()), { mode: 0o755 });
  assert.equal(spawnSync("sh", [hook, "ssh.service", "restart"]).status, 0, "enroll gone: allowed");
  // Recognised only byte for byte, same pid in both places.
  assert.equal(isOurPolicyRc(policyRcText(1234)), true);
  assert.equal(isOurPolicyRc(policyRcText(1234).replace("/proc/1234", "/proc/1235")), false);
  assert.equal(isOurPolicyRc(policyRcText(1234) + "\n"), false);
  assert.equal(isOurPolicyRc("#!/bin/sh\nexit 101\n"), false);
  assert.equal(isOurPolicyRc(null), false);
  assert.throws(() => policyRcText(1), /not a process id/);
}));

test("a killed enroll's hook is removed by sdrr remove (no re-run), and by a re-run with nothing left to install; an owner's hook never is", () => withTmp(async (root) => {
  // Killed mid-install: the hook is on disk and the manifest has no packages entry.
  seedHost(root);
  const s = state();
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS.slice(0, 3), INPUT(), MANIFEST); // user, dirs, docker repo: then the kill
  writeFileSync(join(root, "usr/sbin/policy-rc.d"), policyRcText(deadPid()), { mode: 0o755 });
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.ok(!existsSync(join(root, "usr/sbin/policy-rc.d")), "remove deleted the leftover");
  // Even with no manifest at all (killed before the first save).
  writeFileSync(join(root, "usr/sbin/policy-rc.d"), policyRcText(deadPid()), { mode: 0o755 });
  await removeAll(ctx, MANIFEST);
  assert.ok(!existsSync(join(root, "usr/sbin/policy-rc.d")));
  // A re-run with every package already there returns early, after tidying up.
  writeFileSync(join(root, "usr/sbin/policy-rc.d"), policyRcText(deadPid()), { mode: 0o755 });
  for (const p of [...TEST_PINS.docker.packages, ...HOST_PACKAGES]) s.installed.add(p);
  await applyPlan(ctx, [packagesStep], INPUT(), MANIFEST);
  assert.ok(!existsSync(join(root, "usr/sbin/policy-rc.d")), "the re-run deleted the leftover");
  // One byte different = the owner's: neither remove nor a re-run touches it.
  const owners = policyRcText(deadPid()).replace("exit 0", "exit 0 ");
  writeFileSync(join(root, "usr/sbin/policy-rc.d"), owners, { mode: 0o755 });
  rmSync(join(root, MANIFEST), { force: true });
  await applyPlan(ctx, [packagesStep], INPUT(), MANIFEST);
  await removeAll(ctx, MANIFEST);
  assert.equal(readFileSync(join(root, "usr/sbin/policy-rc.d"), "utf8"), owners);
}));

test("an owner's dangling policy-rc.d symlink is never written through or removed", () => withTmp(async (root) => {
  seedHost(root, (r) => symlinkSync("/nonexistent/owner-hook", join(r, "usr/sbin/policy-rc.d")));
  const s = state();
  await applyPlan(ctxFor(root, s), INSTALL_STEPS, INPUT(), MANIFEST);
  assert.equal(readlinkSync(join(root, "usr/sbin/policy-rc.d")), "/nonexistent/owner-hook");
  assert.ok(!existsSync(join(root, "nonexistent")), "nothing written at the symlink's target");
  assert.equal(s.policyRcDuringInstall, null, "apt ran without our hook (the owner's link is what's there)");
  assert.deepEqual((await removeAll(ctxFor(root, s), MANIFEST)).errors, []);
  assert.equal(readlinkSync(join(root, "usr/sbin/policy-rc.d")), "/nonexistent/owner-hook");
}));

test("a failure after the install (the forwarding restore, the docker.service disable) still records the packages, so remove purges them", () => withTmp(async (root) => {
  for (const failOn of [
    (c: Call) => c.cmd === "sysctl" && c.args.join(" ") === "-w net.ipv4.ip_forward=0",
    (c: Call) => c.cmd === "systemctl" && c.args.join(" ") === "disable --now docker.service docker.socket",
  ]) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    seedHost(root, (r) => writeFileSync(join(r, "usr/sbin/policy-rc.d"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }));
    const s = state({ forward: "0", aptStartsDocker: true, failOn });
    const ctx = ctxFor(root, s);
    await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /injected failure/);
    const m = loadManifest(join(root, MANIFEST))!;
    assert.ok(m.entries.find((e) => e.step === "packages:partial")?.undo.some((a) => a.op === "apt-purge"), String(failOn));
    assert.equal(m.entries.find((e) => e.step === "sysctl"), undefined, "no ip_forward record");
    s.failOn = undefined;
    assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
    assert.ok(!s.installed.has("docker-ce"));
  }
}));

test("enrollTurnedOnForwarding: only a recorded '1' leaves the drop out; anything unknown keeps it (fail closed)", () => {
  const m = (undo: unknown[], step = "sysctl") => ({ schema: 1 as const, tool: "sdrr" as const, created_at: "x", entries: [{ step, title: "t", at: "x", undo: undo as never }] });
  const rec = (value: string) => ({ op: "sysctl", key: "net.ipv4.ip_forward", value });
  assert.equal(enrollTurnedOnForwarding(m([rec("1")])), false);
  assert.equal(enrollTurnedOnForwarding(m([rec("0")])), true);
  assert.equal(enrollTurnedOnForwarding(m([rec("")])), true);
  assert.equal(enrollTurnedOnForwarding(m([rec("1 ")])), true, "not exactly 1: unknown");
  assert.equal(enrollTurnedOnForwarding(m([{ op: "sysctl", key: "net.ipv4.conf.all.forwarding", value: "1" }])), true, "another key doesn't count");
  assert.equal(enrollTurnedOnForwarding(m([rec("1")], "evil")), true, "only the sysctl step's record counts");
  assert.equal(enrollTurnedOnForwarding(m([])), true);
  assert.equal(enrollTurnedOnForwarding(null), true, "no manifest");
});

test("an owner's own Docker repo and packages are used, not replaced, and survive remove", () => withTmp(async (root) => {
  seedHost(root, (r) => {
    writeFileSync(join(r, "etc/apt/keyrings/docker.asc"), keyFile([PINS.docker.fingerprint]));
    writeFileSync(join(r, "etc/apt/sources.list.d/docker.sources"), "Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: resolute\nComponents: stable\nSigned-By: /etc/apt/keyrings/docker.asc\n");
  });
  const s = state({ installed: new Set(["curl", "docker-ce", "docker-ce-cli", "containerd.io", "nftables", "gnupg", "bzip2", "unattended-upgrades"]) });
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.ok(!readdirSync(join(root, "etc/apt/sources.list.d")).includes("sdrr-docker.sources"));
  const calls = (ctx.exec as ReturnType<typeof fakeExec>).calls;
  assert.ok(!calls.some((c) => c.cmd === "apt-get" && c.args[0] === "install"), "nothing to install");
  assert.ok(!calls.some((c) => c.cmd === "systemctl" && c.args.includes("docker.service")), "the owner's Docker service is left alone");
  await removeAll(ctx, MANIFEST);
  assert.ok(s.installed.has("docker-ce"), "never purged: it was the owner's");
  assert.ok(readdirSync(join(root, "etc/apt/sources.list.d")).includes("docker.sources"));
}));

test("a wrong Docker key fingerprint aborts before the key is trusted; remove undoes the steps before it", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ fingerprint: "0000000000000000000000000000000000000000" });
  const ctx = ctxFor(root, s);
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /fingerprint is 0000.*refusing it/);
  assert.ok(!readdirSync(join(root, "etc/apt/keyrings")).includes("sdrr-docker.asc"));
  assert.deepEqual(loadManifest(join(root, MANIFEST))!.entries.map((e) => e.step), ["user", "dirs"]);
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before);
}));

test("a checksum mismatch deletes the download and installs nothing from it", () => withTmp(async (root) => {
  seedHost(root);
  const s = state();
  const ctx = { ...ctxFor(root, s), pins: { ...TEST_PINS, gvisor: { ...TEST_PINS.gvisor, sha512: "f".repeat(128) } } };
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), (e: unknown) => e instanceof ChecksumMismatch);
  assert.ok(!readdirSync(join(root, "opt/sdrr/runtimes")).some((n) => n.startsWith("gvisor")), "no runtime dir");
  assert.deepEqual(readdirSync(join(root, "opt/sdrr/runtimes/.dl")), [], "the bad download is gone");
  assert.deepEqual(loadManifest(join(root, MANIFEST))!.entries.map((e) => e.step), ["user", "dirs", "docker-apt-repo", "packages"]);
}));

test("a failure half-way, then a re-run continues; remove after a partial install is exact", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ failOn: (c) => c.cmd === "systemctl" && c.args.join(" ") === "enable --now sdrr-docker.service" });
  const ctx = ctxFor(root, s);
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /sdrr-docker\.service failed/);
  const done = loadManifest(join(root, MANIFEST))!.entries.map((e) => e.step);
  assert.deepEqual(done, ["user", "dirs", "docker-apt-repo", "packages", "runtime", "sysctl", "nft", "engine:partial"], "the engine's partial changes are recorded");
  // Fixed: the re-run skips what's done and finishes.
  s.failOn = undefined;
  const m = await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.equal(m.entries.length, INSTALL_STEPS.length + 1, "every step, plus the recorded partial engine step");
  assert.equal((ctx.exec as ReturnType<typeof fakeExec>).calls.filter((c) => c.cmd === "apt-get" && c.args[0] === "install").length, 1, "packages installed once");
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before);
}));

test("Kata: needs /dev/kvm, verifies its own checksum, never takes over an existing /opt/kata", () => withTmp(async (root) => {
  seedHost(root);
  const s = state();
  await assert.rejects(applyPlan(ctxFor(root, s), INSTALL_STEPS, INPUT("kata-clh"), MANIFEST), /needs \/dev\/kvm/);
}));

test("remove stops each unit first, then deletes its file, then reloads systemd", () => withTmp(async (root) => {
  seedHost(root);
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const exec = ctx.exec as ReturnType<typeof fakeExec>;
  const start = exec.calls.length;
  const unitFile = (u: string) => join(root, "etc/systemd/system", u);
  const seen: string[] = [];
  const inner = exec.run.bind(exec);
  exec.run = async (cmd, args, opts) => {
    if (cmd === "systemctl") seen.push(`${args.join(" ")} [${["sdrr-agent.service", "sdrr-agent-net.service", "sdrr-docker.service", "sdrr-nft.service"].map((u) => (statSync(unitFile(u), { throwIfNoEntry: false }) ? "1" : "0")).join("")}]`);
    return inner(cmd, args, opts);
  };
  await removeAll(ctx, MANIFEST);
  assert.ok(exec.calls.length > start);
  const disables = seen.filter((l) => l.startsWith("disable --now"));
  assert.deepEqual(disables.map((l) => l.split(" ")[2]), ["sdrr-agent-net.service", "sdrr-agent.service", "sdrr-docker.service", "sdrr-nft.service"], "the net side, then root's agent, the engine next, rules last");
  // Each reload happens after the unit files it follows are gone: the agents' reload sees [00..], etc.
  const reloads = seen.filter((l) => l.startsWith("daemon-reload"));
  assert.deepEqual(reloads, ["daemon-reload [0011]", "daemon-reload [0001]", "daemon-reload [0000]"]);
}));

test("Kata with KVM installs and links /opt/kata; a foreign /opt/kata is refused", () => withTmp(async (root) => {
  seedHost(root, (r) => { mkdirSync(join(r, "dev"), { recursive: true }); writeFileSync(join(r, "dev/kvm"), ""); });
  const before = snapshotTree(root);
  const s = state();
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT("kata-qemu"), MANIFEST);
  assert.ok(s.installed.has("zstd"));
  assert.match(readFileSync(join(root, "etc/sd-runner-rack/docker/daemon.json"), "utf8"), /"default-runtime": "kata-qemu"/);
  await removeAll(ctx, MANIFEST);
  assert.deepEqual(snapshotTree(root), before);

  seedHost(root, (r) => mkdirSync(join(r, "opt/kata"), { recursive: true }));
  await assert.rejects(applyPlan(ctxFor(root, state()), INSTALL_STEPS, INPUT("kata-qemu"), MANIFEST), /\/opt\/kata exists and isn't ours/);
}));

test("SSH hardening is skipped when no account has a key (it would lock the owner out)", () => withTmp(async (root) => {
  seedHost(root, (r) => writeFileSync(join(r, "home/nico/.ssh/authorized_keys"), ""));
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.ok(!readdirSync(join(root, "etc/ssh/sshd_config.d")).includes("90-sdrr.conf"));
  assert.ok((ctx.log as ReturnType<typeof quietLog>).lines.some((l) => /no account has authorized_keys/.test(l)));
}));

test("remove refuses to delete anything outside sdrr's own paths, even from a tampered manifest", () => withTmp(async (root) => {
  seedHost(root);
  mkdirSync(join(root, "etc/sd-runner-rack"), { recursive: true });
  writeFileSync(join(root, MANIFEST), JSON.stringify({ schema: 1, tool: "sdrr", created_at: "x", entries: [{ step: "evil", title: "evil", at: "x", undo: [{ op: "rm-tree", path: "/home" }] }] }));
  const r = await removeAll(ctxFor(root, state()), MANIFEST);
  assert.match(r.errors[0]!, /refusing to remove \/home: not an sdrr path/);
  assert.ok(readdirSync(join(root, "home")).includes("nico"));
}));

test("remove refuses an rm-tree path that climbs out of an sdrr prefix with '..' (or has '.' / empty segments)", () => withTmp(async (root) => {
  seedHost(root);
  mkdirSync(join(root, "etc/sd-runner-rack"), { recursive: true });
  mkdirSync(join(root, "opt/sdrr/agent/x"), { recursive: true });
  const evil = ["/opt/sdrr/../../home", "/opt/sdrr/..", "/var/lib/sdrr/../../../home/nico", "/etc/sd-runner-rack/./../../home", "/opt/sdrr//../home", "/run/sdrr/x/.."];
  writeFileSync(join(root, MANIFEST), JSON.stringify({ schema: 1, tool: "sdrr", created_at: "x", entries: evil.map((path, i) => ({ step: `evil${i}`, title: "evil", at: "x", undo: [{ op: "rm-tree", path }] })) }));
  const r = await removeAll(ctxFor(root, state()), MANIFEST);
  assert.equal(r.errors.length, evil.length);
  for (const p of evil) assert.ok(r.errors.some((e) => e.includes(`refusing to remove ${p}: not an sdrr path`)), p);
  assert.ok(readdirSync(join(root, "home")).includes("nico"), "the home is still there");
  assert.ok(existsSync(join(root, "opt/sdrr/agent/x")), "so is /opt/sdrr");
  // A plain sdrr path still goes.
  writeFileSync(join(root, MANIFEST), JSON.stringify({ schema: 1, tool: "sdrr", created_at: "x", entries: [{ step: "ok", title: "ok", at: "x", undo: [{ op: "rm-tree", path: "/opt/sdrr/agent/x" }] }] }));
  assert.deepEqual((await removeAll(ctxFor(root, state()), MANIFEST)).errors, []);
  assert.ok(!existsSync(join(root, "opt/sdrr/agent/x")));
}));

test("S6: an engine that comes up with runc as default (or without the rack runtime) stops enroll; remove still undoes all of it", () => withTmp(async (root) => {
  for (const info of ['{"runsc":{},"runc":{}}\t"runc"\n', '{"runc":{}}\t"runc"\n', '{"runc":{},"runsc":{}}\t"kata-qemu"\n']) {
    seedHost(root);
    const before = snapshotTree(root);
    const s = state({ engineInfo: info });
    const ctx = ctxFor(root, s);
    await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /the rack engine came up unsafe/);
    const m = loadManifest(join(root, MANIFEST))!;
    assert.ok(!m.entries.some((e) => e.step === "agent" || e.step === "engine"), "the engine step isn't done; the agent never installed");
    assert.ok(m.entries.some((e) => e.step === "engine:partial"));
    assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
    assert.deepEqual(snapshotTree(root), before, "remove after the failed engine step is exact");
    assert.ok(!s.enabled.has("sdrr-docker.service"), "the engine unit is disabled again");
  }
}));

test("S6: daemon.json is checked as written: missing, junk, runc default, the wrong runtime or a missing key are refused", () => {
  // Exactly what enroll writes (#45 follow-up: a key missing from it is refused, so the fixture is the full file).
  const full = rackDaemonConfig({ runtime: "gvisor", paths: { runsc: "/opt/sdrr/runtimes/runsc" } });
  const good = JSON.stringify(full);
  assert.deepEqual(engineConfigProblems(good, "gvisor"), []);
  const { "exec-root": _gone, ...noExecRoot } = full;
  assert.deepEqual(engineConfigProblems(JSON.stringify(noExecRoot), "gvisor"), ["daemon.json must be exactly what the rack writes; missing keys: exec-root"]);
  assert.deepEqual(engineConfigProblems(null, "gvisor"), ["daemon.json is missing"]);
  assert.deepEqual(engineConfigProblems("{nope", "gvisor"), ["daemon.json is not valid JSON"]);
  assert.ok(engineConfigProblems(good, "kata-qemu").some((p) => /default-runtime must be the configured kata-qemu/.test(p)));
  assert.ok(engineConfigProblems(good.replace('"default-runtime":"runsc"', '"default-runtime":"runc"'), "gvisor").some((p) => /default-runtime/.test(p)));
  assert.deepEqual(engineConfigProblems("[]", "gvisor"), ["daemon.json is not a JSON object"]);
});

// ---------------------------------------------------------------- an owner's existing Docker source must be pinned too

const OWNER_LIST = (opts: string) => `deb [arch=amd64${opts}] https://download.docker.com/linux/ubuntu resolute stable\n`;

test("existing Docker source: used only if signed by a keyring holding exactly Docker's pinned key (negative cases)", () => withTmp(async (root) => {
  const cases: Array<[string, string, string | null, RegExp | null]> = [
    // [file name, file content, owner keyring content (null = none), expected refusal]
    ["docker.list", OWNER_LIST(" signed-by=/etc/apt/keyrings/docker.gpg"), keyFile([PINS.docker.fingerprint]), null],
    ["docker.list", OWNER_LIST(" signed-by=/etc/apt/keyrings/docker.gpg"), keyFile([OTHER_FPR]), /keyring isn't Docker's pinned key alone .*fingerprint is 0123456789ABCDEF/],
    ["docker.list", OWNER_LIST(""), null, /has no signed-by, so apt trusts it with every key in the global keyring/],
    ["docker.list", OWNER_LIST(" signed-by=/etc/apt/keyrings/docker.gpg"), keyFile([PINS.docker.fingerprint, OTHER_FPR]), /holds 2 public keys; exactly one/],
    ["docker.list", OWNER_LIST(" signed-by=/etc/apt/keyrings/missing.gpg"), null, /missing\.gpg doesn't exist/],
    ["docker.sources", "Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSuites: resolute\n", null, /has no signed-by/],
    ["docker.sources", "Types: deb\nURIs: https://download.docker.com/linux/ubuntu\nSigned-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n .\n", null, /inline key/],
  ];
  for (const [name, content, keyring, refused] of cases) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    seedHost(root, (r) => {
      writeFileSync(join(r, "etc/apt/sources.list.d", name), content);
      if (keyring) writeFileSync(join(r, "etc/apt/keyrings/docker.gpg"), keyring);
    });
    const before = snapshotTree(root);
    const s = state();
    const ctx = ctxFor(root, s);
    if (!refused) {
      await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
      assert.ok(!readdirSync(join(root, "etc/apt/sources.list.d")).includes("sdrr-docker.sources"), "the owner's pinned source is used as is");
      await removeAll(ctx, MANIFEST);
      assert.equal(readFileSync(join(root, "etc/apt/sources.list.d", name), "utf8"), content, "never removed or changed");
      continue;
    }
    await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), (e: unknown) => refused.test((e as Error).message) && /won't change your file/.test((e as Error).message), `${name}: ${content}`);
    assert.equal(readFileSync(join(root, "etc/apt/sources.list.d", name), "utf8"), content, "the owner's file is untouched");
    assert.ok(!(ctx.exec as ReturnType<typeof fakeExec>).calls.some((c) => c.cmd === "apt-get" && c.args[0] === "install"), "nothing installed from it");
    assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
    assert.deepEqual(snapshotTree(root), before);
  }
}));

test("Docker's downloaded key must hold exactly ONE key with the pinned fingerprint (two keys refused)", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const ctx = ctxFor(root, state({ downloadedKeys: [PINS.docker.fingerprint, OTHER_FPR] }));
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /holds 2 public keys; exactly one.*refusing it/);
  assert.ok(!readdirSync(join(root, "etc/apt/keyrings")).includes("sdrr-docker.asc"));
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before);
  // The extra key FIRST, the pinned one second: still refused (the old check read only the first fpr).
  const ctx2 = ctxFor(root, state({ downloadedKeys: [OTHER_FPR, PINS.docker.fingerprint] }));
  await assert.rejects(applyPlan(ctx2, INSTALL_STEPS, INPUT(), MANIFEST), /holds 2 public keys/);
}));

test("no /etc/apt/keyrings before enroll: enroll creates it and remove takes it back (only if empty)", () => withTmp(async (root) => {
  seedHost(root, (r) => rmSync(join(r, "etc/apt/keyrings"), { recursive: true }));
  const before = snapshotTree(root);
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.ok(existsSync(join(root, "etc/apt/keyrings/sdrr-docker.asc")));
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before, "the keyrings dir we made is gone again");
  // Something else put a key there meanwhile: the dir stays.
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  writeFileSync(join(root, "etc/apt/keyrings/someone-else.gpg"), "x");
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.ok(existsSync(join(root, "etc/apt/keyrings/someone-else.gpg")));
}));

test("remove runs apt-get update AFTER the Docker source is gone", () => withTmp(async (root) => {
  seedHost(root);
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const exec = ctx.exec as ReturnType<typeof fakeExec>;
  const inner = exec.run.bind(exec);
  const seen: boolean[] = [];
  exec.run = async (cmd, args, opts) => {
    if (cmd === "apt-get" && args[0] === "update") seen.push(existsSync(join(root, "etc/apt/sources.list.d/sdrr-docker.sources")));
    return inner(cmd, args, opts);
  };
  await removeAll(ctx, MANIFEST);
  assert.deepEqual(seen, [false], "one update, with the source already removed");
}));

test("remove also takes back the agent's world-readable status dir", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const ctx = ctxFor(root, state());
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  mkdirSync(join(root, "run/sdrr-status"), { recursive: true });
  writeFileSync(join(root, "run/sdrr-status/status.json"), "{}");
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before);
}));

// ---------------------------------------------------------------- remove keeps the rules while a job may run

test("remove: the agent and engine stopped, no container left -> the rules go last, everything is undone", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state();
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const calls = (ctx.exec as ReturnType<typeof fakeExec>).calls;
  const start = calls.length;
  const r = await removeMachine(ctx, MANIFEST, null);
  assert.deepEqual(r.errors, []);
  assert.equal(r.rulesKept, null);
  assert.deepEqual(snapshotTree(root), before);
  // The checks ran, and BEFORE the rules' unit was stopped.
  const seq = calls.slice(start).map((c) => `${c.cmd} ${c.args.join(" ")}`);
  const iActive = seq.indexOf("systemctl is-active sdrr-agent.service"), iCtr = seq.indexOf("ctr --namespace sdrr containers list --quiet");
  const iNft = seq.indexOf("systemctl disable --now sdrr-nft.service");
  assert.ok(iActive >= 0 && iCtr > iActive && iNft > iCtr, seq.join("\n"));
  assert.ok(seq.indexOf("systemctl disable --now sdrr-docker.service") < iActive, "the engine is stopped first");
}));

test("s5 2026-12-01: remove after an enroll that stopped before the agent step (units never installed, systemctl stop exit 5) undoes everything without errors", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ failOn: (c) => c.cmd === "systemctl" && c.args.join(" ") === "enable --now sdrr-docker.service" });
  const ctx = ctxFor(root, s);
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST));
  assert.ok(!existsSync(join(root, "etc/systemd/system/sdrr-agent.service")), "the agent step never ran");
  s.failOn = undefined;
  const calls = (ctx.exec as ReturnType<typeof fakeExec>).calls;
  const start = calls.length;
  const r = await removeMachine(ctx, MANIFEST, null);
  assert.deepEqual(r.errors, []);
  assert.equal(r.rulesKept, null);
  assert.equal(loadManifest(join(root, MANIFEST)), null, "the manifest is gone");
  assert.deepEqual(snapshotTree(root), before);
  // The stops really failed with "not loaded": remove asked systemctl, not assumed.
  const seq = calls.slice(start).map((c) => `${c.cmd} ${c.args.join(" ")}`);
  for (const u of ["sdrr-agent-net.service", "sdrr-agent.service"]) assert.ok(seq.includes(`systemctl stop ${u}`) && seq.includes(`systemctl is-active ${u}`), seq.join("\n"));
}));

test("remove: a unit whose stop fails and which is still running stays an error (negative case)", () => withTmp(async (root) => {
  seedHost(root);
  const s = state();
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  s.failOn = (c) => c.cmd === "systemctl" && c.args.join(" ") === "stop sdrr-agent-net.service";
  const r = await removeMachine(ctx, MANIFEST, null);
  assert.ok(r.errors.some((e) => /^systemctl stop sdrr-agent-net\.service failed \(exit 1\)/.test(e)), JSON.stringify(r.errors));
}));

test("remove: keeps the rules (and everything older) while the agent, the engine or a container may still run; exit path says why (negative cases)", () => withTmp(async (root) => {
  const cases: Array<[string, Partial<SysState>, RegExp]> = [
    ["agent won't stop", { failOn: (c) => c.cmd === "systemctl" && (c.args.join(" ") === "stop sdrr-agent.service" || c.args.join(" ") === "disable --now sdrr-agent.service") }, /sdrr-agent\.service is active/],
    ["engine won't stop", { failOn: (c) => c.cmd === "systemctl" && c.args.join(" ") === "disable --now sdrr-docker.service" }, /sdrr-docker\.service is active/],
    ["a container is left", { containers: ["4f2a9c0d1e"] }, /1 container\(s\) still exist in the rack's containerd namespace sdrr \(4f2a9c0d1e\)/],
    ["ctr can't list", { failOn: (c) => c.cmd === "ctr" }, /can't list the rack's containers/],
    ["systemctl can't answer", { failOn: (c) => c.cmd === "systemctl" && c.args[0] === "is-active" }, /sdrr-agent\.service is in an unknown state/],
  ];
  for (const [name, over, why] of cases) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    seedHost(root);
    const before = snapshotTree(root);
    const s = state();
    const ctx = ctxFor(root, s);
    await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
    Object.assign(s, over);
    const r = await removeMachine(ctx, MANIFEST, null);
    assert.ok(r.rulesKept && r.rulesKept.some((p) => why.test(p)), `${name}: ${JSON.stringify(r.rulesKept)}`);
    assert.ok(r.errors.length > 0, name);
    // The rules are still loaded and still in the file the unit loads at boot; forwarding as it was.
    assert.ok(s.enabled.has("sdrr-nft.service"), `${name}: the rules' unit is still running`);
    assert.ok(existsSync(join(root, "etc/sd-runner-rack/sdrr.nft")), name);
    assert.equal(s.forward, "1", `${name}: nothing older than the rules was undone`);
    assert.ok(s.installed.has("docker-ce"), name);
    const kept = loadManifest(join(root, MANIFEST))!.entries.map((e) => e.step);
    assert.deepEqual(kept.slice(0, 7), ["user", "dirs", "docker-apt-repo", "packages", "runtime", "sysctl", "nft"], `${name}: the manifest still records them`);
    // Fixed: a second remove finishes the job.
    s.failOn = undefined;
    s.containers = [];
    s.enabled.delete("sdrr-agent.service");
    s.enabled.delete("sdrr-agent-net.service");
    s.enabled.delete("sdrr-docker.service");
    const again = await removeMachine(ctx, MANIFEST, null);
    assert.deepEqual(again.errors, [], name);
    assert.equal(again.rulesKept, null);
    assert.deepEqual(snapshotTree(root), before, `${name}: removed after the fix`);
  }
}));

test("rulesRemovalProblems: only inactive/failed/unknown units and an empty container list pass", async () => {
  const exec = (states: Record<string, string>, ctr: { code?: number; stdout?: string }) => fakeExec((c) => {
    if (c.cmd === "systemctl" && c.args[0] === "is-active") return { stdout: `${states[c.args[1]!] ?? ""}\n`, code: states[c.args[1]!] === "active" ? 0 : 3 };
    if (c.cmd === "ctr") return ctr;
    return { code: 127 };
  });
  const all = (st: string) => ({ "sdrr-agent.service": st, "sdrr-agent-net.service": st, "sdrr-docker.service": st });
  for (const st of ["inactive", "failed", "unknown"]) assert.deepEqual(await rulesRemovalProblems(exec(all(st), { stdout: "" })), [], st);
  for (const st of ["active", "activating", "deactivating", "reloading", ""]) {
    assert.equal((await rulesRemovalProblems(exec({ ...all("inactive"), "sdrr-docker.service": st }, { stdout: "" }))).length, 1, JSON.stringify(st));
    // The net side still running counts too: it could still be handing a JIT config to a job.
    assert.equal((await rulesRemovalProblems(exec({ ...all("inactive"), "sdrr-agent-net.service": st }, { stdout: "" }))).length, 1, `net ${JSON.stringify(st)}`);
  }
  assert.equal((await rulesRemovalProblems(exec(all("inactive"), { stdout: "a\nb\nc\nd\n" }))).length, 1);
  assert.match((await rulesRemovalProblems(exec(all("inactive"), { code: 1, stdout: "" })))[0]!, /can't list/);
});

// ---------------------------------------------------------------- agent code: clean commit, no-follow reads, root-only dirs

/** A minimal sd-runner-rack checkout under `dir` (the four packages), optionally a real git repo with one commit. */
function fakeCheckout(dir: string, git = false): string {
  for (const p of ["shared", "isolation", "mirrors", "agent"]) {
    mkdirSync(join(dir, "packages", p, "src"), { recursive: true });
    writeFileSync(join(dir, "packages", p, "package.json"), '{"version":"0.0.0"}');
    writeFileSync(join(dir, "packages", p, "src", "index.ts"), `export const name = "${p}";\n`);
  }
  writeFileSync(join(dir, "packages/agent/src/main.ts"), "// main\n");
  if (git) {
    const g = (...a: string[]) => {
      const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    g("init", "-q");
    g("add", "-A");
    g("commit", "-q", "-m", "c1");
  }
  return dir;
}
const m0 = () => ({ schema: 1 as const, tool: "sdrr" as const, created_at: "x", entries: [] });
const realCtx = (root: string): InstallCtx => ({ exec: realExec, root, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z") });

test("agent code: only from a clean git checkout (real git): dirty, untracked or no .git is refused; the commit is recorded", () => withTmp(async (root) => {
  const src = fakeCheckout(join(root, "src"), true);
  mkdirSync(join(root, "sys", "opt/sdrr"), { recursive: true });
  const ctx = realCtx(join(root, "sys"));
  const head = spawnSync("git", ["-C", src, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const undo = await agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0());
  const dir = (undo[0] as { path: string }).path;
  assert.equal(readFileSync(join(root, "sys", dir, "COMMIT"), "utf8"), `${head}\n`);
  // A modified tracked file.
  writeFileSync(join(src, "packages/agent/src/main.ts"), "// changed\n");
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /has uncommitted changes in the agent's packages or config\/rack\.json \(M packages\/agent\/src\/main\.ts\)/);
  spawnSync("git", ["-C", src, "checkout", "--", "."]);
  // An untracked file in a copied package.
  writeFileSync(join(src, "packages/shared/src/extra.ts"), "export {};\n");
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /uncommitted changes .*\?\? packages\/shared\/src\/extra\.ts/);
  rmSync(join(src, "packages/shared/src/extra.ts"));
  // Untracked files OUTSIDE the copied packages don't matter.
  writeFileSync(join(src, "notes.txt"), "x");
  await agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0());
  // An ignored file in a copied package (it would be copied, but isn't in the commit).
  writeFileSync(join(src, ".gitignore"), "*.local.ts\n");
  spawnSync("git", ["-C", src, "add", ".gitignore"]);
  spawnSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "ignore"]);
  writeFileSync(join(src, "packages/agent/src/secret.local.ts"), "export {};\n");
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /uncommitted changes .*!! packages\/agent\/src\/secret\.local\.ts/);
  rmSync(join(src, "packages/agent/src/secret.local.ts"));
  // No .git of its own (this temp dir may well sit inside another repository: that one doesn't count).
  const bare = fakeCheckout(join(root, "nogit"));
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: bare }, m0()), /isn't the top of a git checkout/);
}));

test("agent code: git runs as the checkout's owner via setpriv when that isn't us, with no system/global git config", async () => {
  const fakeGit = (c: Call) => (c.args.includes("--show-toplevel") ? { stdout: `${c.args[c.args.indexOf("-C") + 1]}\n` }
    : c.args.includes("rev-parse") ? { stdout: `${"b".repeat(40)}\n` } : { stdout: "" });
  const exec = fakeExec(fakeGit);
  const ctx: InstallCtx = { exec, root: "/x", log: quietLog(), now: () => new Date() };
  assert.equal(await checkoutCommit(ctx, "/home/nico/sd-runner-rack", { uid: 4242, gid: 4343 }), "b".repeat(40));
  for (const c of exec.calls) {
    assert.equal(c.cmd, "setpriv");
    assert.deepEqual(c.args.slice(0, 10), ["--reuid=4242", "--regid=4343", "--clear-groups", "--", "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C"]);
    assert.equal(c.opts?.env?.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(c.opts?.env?.GIT_CONFIG_GLOBAL, "/dev/null");
  }
  // Our own checkout: git directly.
  const mine = fakeExec(fakeGit);
  await checkoutCommit({ ...ctx, exec: mine }, "/srv/x", { uid: process.geteuid!(), gid: 0 });
  assert.ok(mine.calls.every((c) => c.cmd === "git" && c.args.join(" ").startsWith("-c core.hooksPath=/dev/null -c core.fsmonitor=false -C ")), "no hooks or fsmonitor either way");
  // A HEAD that isn't a commit id, or git failing: refused.
  await assert.rejects(checkoutCommit({ ...ctx, exec: fakeExec((c) => (c.args.includes("--verify") ? { stdout: "HEAD\n" } : fakeGit(c))) }, "/srv/x", { uid: 1, gid: 1 }), /isn't a git checkout/);
  await assert.rejects(checkoutCommit({ ...ctx, exec: fakeExec((c) => (c.args.includes("status") ? { code: 128, stderr: "fatal: x" } : fakeGit(c))) }, "/srv/x", { uid: 1, gid: 1 }), /git status failed/);
  // A directory inside some other repository: git's top-level is elsewhere.
  await assert.rejects(checkoutCommit({ ...ctx, exec: fakeExec((c) => (c.args.includes("--show-toplevel") ? { stdout: "/srv\n" } : fakeGit(c))) }, "/srv/x", { uid: 1, gid: 1 }), /isn't the top of a git checkout \(git says the top is \/srv\)/);
  // The dirty check covers exactly what is copied, ignored files included.
  const st = exec.calls.find((c) => c.args.includes("status"))!;
  assert.ok(st.args.includes("--ignored=matching") && st.args.includes("packages/agent/src") && st.args.includes("packages/isolation/probe"));
});

test("agent code: a clone with a file hidden from git status (skip-worktree or assume-unchanged), anywhere, is refused (real git)", () => withTmp(async (root) => {
  const src = fakeCheckout(join(root, "src"), true);
  mkdirSync(join(root, "sys", "opt/sdrr"), { recursive: true });
  const ctx = realCtx(join(root, "sys"));
  const git = (...a: string[]) => assert.equal(spawnSync("git", ["-C", src, ...a]).status, 0, a.join(" "));
  // skip-worktree, then a change root would copy: git status stays clean.
  git("update-index", "--skip-worktree", "packages/agent/src/main.ts");
  writeFileSync(join(src, "packages/agent/src/main.ts"), "// not in any commit\n");
  assert.equal(spawnSync("git", ["-C", src, "status", "--porcelain"], { encoding: "utf8" }).stdout, "", "status can't see it");
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /git status can't see \(skip-worktree or assume-unchanged: packages\/agent\/src\/main\.ts\)/);
  git("update-index", "--no-skip-worktree", "packages/agent/src/main.ts");
  git("checkout", "--", ".");
  // assume-unchanged on a file outside the copied packages: still refused (anywhere in the clone).
  writeFileSync(join(src, "README.md"), "x\n");
  git("add", "README.md");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "readme");
  git("update-index", "--assume-unchanged", "README.md");
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /skip-worktree or assume-unchanged: README\.md/);
  git("update-index", "--no-assume-unchanged", "README.md");
  await agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0());
}));

test("hiddenFromStatus: only S and lower-case tags of `git ls-files -v -z`", () => {
  assert.deepEqual(hiddenFromStatus("H a\0S b c\0h d\0s e\0M f\0C g\0"), ["b c", "d", "e"]);
  assert.deepEqual(hiddenFromStatus(""), []);
});

/** setup.sh's snapshot of a commit, as the test user owns it: the four packages, no .git, the marker. */
function fakeSnapshot(dir: string, commit = "d".repeat(40)): string {
  fakeCheckout(dir);
  writeFileSync(join(dir, SNAPSHOT_MARK), `${commit}\n`);
  assert.equal(spawnSync("chmod", ["-R", "go-w", dir]).status, 0);
  return dir;
}

test("agent code from setup.sh's snapshot: the marker's commit, no git at all, and only if every directory and file is root's alone (negative cases)", () => withTmp(async (root) => {
  const sys = join(root, "sys");
  mkdirSync(join(sys, "opt/sdrr"), { recursive: true });
  const exec = fakeExec();
  const ctx: InstallCtx = { exec, root: sys, log: quietLog(), now: () => new Date("2026-11-19T10:00:00Z") };
  const snapIn = (name: string, commit?: string) => fakeSnapshot(join(root, "snaps", name), commit);
  mkdirSync(join(root, "snaps"), { mode: 0o755 });
  const input = (src: string) => ({ ...INPUT(), agentSource: src, agentSourceTop: root });
  // Good: copied, COMMIT is the marker's, git never ran.
  const undo = await agentCodeStep.apply(ctx, input(snapIn("ok")), m0());
  assert.equal(readFileSync(join(sys, (undo[0] as { path: string }).path, "COMMIT"), "utf8"), `${"d".repeat(40)}\n`);
  assert.ok(!exec.calls.some((c) => c.cmd === "git" || c.cmd === "setpriv"), JSON.stringify(exec.calls));
  // A marker that isn't a commit id.
  await assert.rejects(agentCodeStep.apply(ctx, input(snapIn("badmark", "main")), m0()), /doesn't hold a commit id/);
  // A group-writable file inside.
  const f = snapIn("gwfile");
  chmodSync(join(f, "packages/shared/src/index.ts"), 0o664);
  await assert.rejects(agentCodeStep.apply(ctx, input(f), m0()), /refusing to copy .*shared\/src\/index\.ts: in the snapshot but not root's alone \(uid \d+, mode 664\)/);
  // A world-writable directory inside.
  const d = snapIn("wwdir");
  chmodSync(join(d, "packages/mirrors/src"), 0o777);
  await assert.rejects(agentCodeStep.apply(ctx, input(d), m0()), /mirrors\/src: in the snapshot but not root's alone/);
  // The snapshot itself, or a directory above it, writable by others.
  const s = snapIn("gwtop");
  chmodSync(s, 0o775);
  await assert.rejects(agentCodeStep.apply(ctx, input(s), m0()), /isn't root's alone: .*gwtop is writable by group or others/);
  chmodSync(s, 0o755);
  chmodSync(join(root, "snaps"), 0o777);
  await assert.rejects(agentCodeStep.apply(ctx, input(s), m0()), /snaps is writable by group or others/);
  chmodSync(join(root, "snaps"), 0o755);
  // A marker that is a symlink.
  const l = snapIn("linkmark");
  rmSync(join(l, SNAPSHOT_MARK));
  symlinkSync(join(f, SNAPSHOT_MARK), join(l, SNAPSHOT_MARK));
  await assert.rejects(agentCodeStep.apply(ctx, input(l), m0()), /is a symlink/);
}));

test("agent code: root on a real machine never copies from a git clone (only from setup.sh's snapshot); tests and non-root may", () => {
  const real: InstallCtx = { exec: fakeExec(), root: "", log: quietLog(), now: () => new Date() };
  assert.match(cloneSourceRefusal(real, "/home/nico/sd-runner-rack", 0) ?? "", /is a git clone, not the root-owned snapshot of a commit .*Run \.\/setup\.sh/);
  assert.equal(cloneSourceRefusal(real, "/home/nico/sd-runner-rack", 1000), null);
  assert.equal(cloneSourceRefusal({ ...real, root: "/tmp/test-root" }, "/home/nico/sd-runner-rack", 0), null);
});

test("agent code: files are read with O_NOFOLLOW + fstat; a symlink, a FIFO or a directory is refused", () => withTmp((dir) => {
  writeFileSync(join(dir, "f.ts"), "x");
  assert.equal(readRegularNoFollow(join(dir, "f.ts")).toString(), "x");
  symlinkSync(join(dir, "f.ts"), join(dir, "link.ts"));
  assert.throws(() => readRegularNoFollow(join(dir, "link.ts")), /refusing to copy .*link\.ts: a symlink/);
  mkdirSync(join(dir, "d"));
  assert.throws(() => readRegularNoFollow(join(dir, "d")), /not a regular file|can't read/);
  assert.equal(spawnSync("mkfifo", [join(dir, "pipe")]).status, 0);
  assert.throws(() => readRegularNoFollow(join(dir, "pipe")), /not a regular file/, "never blocks on a FIFO");
  assert.throws(() => readRegularNoFollow(join(dir, "missing.ts")), /can't read .*ENOENT/);
}));

test("agent code: an unreadable file or directory fails the step instead of being skipped (negative cases)", { skip: process.geteuid?.() === 0 ? "root reads everything" : false }, () => withTmp(async (root) => {
  for (const [what, path] of [["file", "packages/agent/src/index.ts"], ["directory", "packages/mirrors/src"]] as const) {
    rmSync(join(root, "src"), { recursive: true, force: true });
    const src = fakeCheckout(join(root, "src"));
    mkdirSync(join(root, "sys", "opt/sdrr"), { recursive: true });
    const ctx = ctxFor(join(root, "sys"), state());
    chmodSync(join(src, path), 0o000);
    try {
      await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), what === "file" ? /can't read .*index\.ts \(EACCES\)/ : /can't list .*mirrors\/src \(EACCES\)/, what);
    } finally { chmodSync(join(src, path), 0o755); }
  }
}));

test("agent code: /opt/sdrr, /opt/sdrr/agent and the copy must be root's alone (group-writable or a symlink refused)", () => withTmp(async (root) => {
  const src = fakeCheckout(join(root, "src"));
  const sys = join(root, "sys");
  mkdirSync(join(sys, "opt/sdrr/agent"), { recursive: true });
  chmodSync(join(sys, "opt/sdrr/agent"), 0o775);
  const ctx = ctxFor(sys, state());
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), (e: unknown) =>
    e instanceof StepFailed && /\/opt\/sdrr\/agent is writable by group or others/.test(e.message) && e.undo.length === 1);
  chmodSync(join(sys, "opt/sdrr/agent"), 0o755);
  await agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0());
  // /opt/sdrr/agent replaced by a symlink to somewhere else.
  rmSync(join(sys, "opt/sdrr/agent"), { recursive: true });
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(sys, "opt/sdrr/agent"));
  await assert.rejects(agentCodeStep.apply(ctx, { ...INPUT(), agentSource: src }, m0()), /\/opt\/sdrr\/agent isn't a directory/);
  // The check itself, directly: a world-writable /opt/sdrr.
  chmodSync(join(sys, "opt/sdrr"), 0o777);
  assert.ok(agentCodeDirProblems(ctx, "/opt/sdrr/agent/x").some((p) => /\/opt\/sdrr is writable by group or others/.test(p)));
  chmodSync(join(sys, "opt/sdrr"), 0o755);
}));

test("re-running enroll after the checkout moved to a new commit refreshes the copy and restarts the agent on it; remove takes both back", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ gitHead: "1".repeat(40) });
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const first = installedAgentDir(loadManifest(join(root, MANIFEST))!)!;
  const calls = (ctx.exec as ReturnType<typeof fakeExec>).calls;
  // Same commit: nothing is copied again, the agent isn't restarted.
  let start = calls.length;
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.equal(installedAgentDir(loadManifest(join(root, MANIFEST))!), first);
  assert.ok(!calls.slice(start).some((c) => c.cmd === "systemctl" && c.args[0] === "restart"));
  // A new commit: a new copy, the unit points at it, the agent restarts.
  s.gitHead = "2".repeat(40);
  start = calls.length;
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  const second = installedAgentDir(loadManifest(join(root, MANIFEST))!)!;
  assert.notEqual(second, first);
  assert.equal(readFileSync(join(root, second, "COMMIT"), "utf8"), `${"2".repeat(40)}\n`);
  assert.match(readFileSync(join(root, "etc/systemd/system/sdrr-agent.service"), "utf8"), new RegExp(` ${second}/packages/agent/src/main\\.ts$`, "m"));
  assert.ok(calls.slice(start).some((c) => c.cmd === "systemctl" && c.args.join(" ") === "restart sdrr-agent.service"));
  // A dirty tree on a re-run: refused, nothing changes.
  s.gitStatus = " M packages/agent/src/main.ts\n";
  await assert.rejects(applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST), /uncommitted changes/);
  assert.equal(installedAgentDir(loadManifest(join(root, MANIFEST))!), second);
  s.gitStatus = "";
  assert.deepEqual((await removeAll(ctx, MANIFEST)).errors, []);
  assert.deepEqual(snapshotTree(root), before, "both copies are gone");
}));

test("remove: an undo that fails keeps exactly that entry in the manifest (the config dir's own undo doesn't lose it); a re-run finishes", () => withTmp(async (root) => {
  seedHost(root);
  const before = snapshotTree(root);
  const s = state({ failOn: (c) => c.cmd === "userdel" });
  const ctx = ctxFor(root, s);
  await applyPlan(ctx, INSTALL_STEPS, INPUT(), MANIFEST);
  assert.match(readFileSync(join(root, "etc/passwd"), "utf8"), /^sdrr-agent:/m, "the user step ran");
  const r = await removeAll(ctx, MANIFEST);
  assert.ok(r.errors.some((e) => /^user: userdel sdrr-agent failed/.test(e)), JSON.stringify(r.errors));
  // Before the fix, the dirs step's rm-tree of /etc/sd-runner-rack took the manifest with it: nothing left to re-run.
  const kept = loadManifest(join(root, MANIFEST));
  assert.ok(kept, "the manifest is written back");
  assert.deepEqual(kept.entries.map((e) => e.step), ["user", "dirs"], "what didn't undo, and the entry that removes the manifest's own directory");
  s.failOn = undefined;
  const again = await removeAll(ctx, MANIFEST);
  assert.deepEqual(again.errors, []);
  assert.deepEqual(snapshotTree(root), before, "the user is gone too, and the root is as before");
}));
