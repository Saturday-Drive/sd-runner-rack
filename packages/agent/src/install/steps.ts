/**
 * The install steps of `sdrr enroll` (docs/INSTALL.md "What sdrr enroll
 * installs"), in order. Each step changes the system and returns the undo
 * actions for exactly what it changed (manifest.ts); what was already there
 * (an owner's Docker repo, a package they installed, a sysctl they set) is
 * left alone and never removed.
 */

import { RACK_RUNTIMES, daemonConfigProblems, engineInfoProblems, generateRuleset, networkCreateArgs, networkProblems, rackDaemonConfig, rackEngineUnit, rackNetworks, ENGINE_CONFIG_FILE, ENGINE_UNIT, NEEDS_KVM, type RackRuntime, type RulesetSpec } from "@sdrr/isolation";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import { IPC_SOCKET_DIR, NET_USER, PATHS } from "@sdrr/shared";
import { accountProblems, passwdEntry } from "../account.ts";
import type { LocalConfig } from "../config.ts";
import { Docker } from "../docker.ts";
import { STATUS_DIR } from "../state.ts";
import { at, downloadVerified, fsx, pins, type InstallCtx } from "./ctx.ts";
import { decideForwardDrop } from "../forward.ts";
import { IP_FORWARD_KEY, StepFailed, type Manifest, type UndoAction } from "./manifest.ts";
import { HOST_PACKAGES, RUNTIME_ROOT, gvisorDir, kataDir } from "./pins.ts";
import { removeOurPolicyRc, withServicesHeld } from "./service-hold.ts";
import { NotRegularFile, readRegularFileNoFollow, type RegularFile } from "../safe-read.ts";

export interface InstallInput {
  runtime: RackRuntime;
  spec: RulesetSpec;
  /**
   * agent.json: this machine's own values ONLY (config.ts LOCAL_FIELDS).
   * enroll adds machine_id and machine_public_key once the broker assigned
   * the id; the agent step refuses to install the service without them.
   */
  local: LocalConfig;
  /**
   * config/rack.json's text, exactly as committed (the caller read it from
   * the clean checkout and validated it): copied next to the agent's code,
   * where the agent and the CLI read it. Part of the code's content hash.
   */
  rackJson: string;
  /** Pinned image refs to pre-pull on the rack engine. */
  images: string[];
  /** Where the probe files come from (the installed @sdrr/isolation probe dir). */
  probeSource: string;
  /**
   * Where packages/{shared,isolation,mirrors,agent} come from: on a real
   * machine, the root-owned snapshot ./setup.sh made of one commit from
   * git's objects (/opt/sdrr/src/<commit>, marked SNAPSHOT_MARK); in tests
   * and development, a clean git clone. Enroll COPIES the agent from here
   * to a root-owned /opt/sdrr/agent/<version>-<hash>/ (agentCodeStep): the
   * service never runs code from a clone, which may sit under /home
   * (unreadable with ProtectHome=yes, and writable by a non-root user, who
   * would then control what root runs).
   */
  agentSource: string;
  /** Tests only: where the ownership walk above a snapshot stops (default "/"). */
  agentSourceTop?: string;
  /** The node binary for the unit's ExecStart: absolute, root-owned, outside /home (nodeBinProblems). Its REAL path goes in the unit. */
  nodeBin: string;
  /**
   * Tests only: the filesystem view nodeBinProblems checks the binary with.
   * Unset: the real filesystem, except under a test root (ctx.root), where
   * the path rules still apply but ownership is taken as root's (a test root
   * has no root-owned node).
   */
  nodeBinFs?: NodeBinFs;
}

export interface Step {
  id: string;
  title: string;
  /** `done` is the manifest so far (the steps already recorded, on this run or an earlier one). */
  apply(ctx: InstallCtx, input: InstallInput, done: Manifest): Promise<UndoAction[]>;
  /**
   * For a step already recorded: why it must be applied again (null = it's
   * current, skip it). A re-run of enroll then applies it once more and
   * records a new entry (the older entry's undo stays: remove undoes both).
   */
  stale?(ctx: InstallCtx, input: InstallInput, done: Manifest): Promise<string | null>;
}

const run = async (ctx: InstallCtx, cmd: string, args: string[], timeoutMs = 600_000) => {
  const r = await ctx.exec.run(cmd, args, { timeoutMs, env: { DEBIAN_FRONTEND: "noninteractive" } });
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | ")}`);
  return r.stdout;
};

/** A file as it is now, for restore-file (null content = absent). */
function snapshot(ctx: InstallCtx, path: string): UndoAction {
  const data = fsx.read(ctx, path);
  return { op: "restore-file", path, content_b64: data ? data.toString("base64") : null, mode: data ? fsx.mode(ctx, path) : 0o644 };
}

const installed = async (ctx: InstallCtx, pkg: string) =>
  (await ctx.exec.run("dpkg-query", ["-W", "-f=${Status}", pkg], { timeoutMs: 30_000 })).stdout.includes("install ok installed");

// ---------------------------------------------------------------- the steps

/** The account files, as text (null = unreadable). */
const accountFiles = (ctx: InstallCtx) => ({
  passwd: fsx.read(ctx, "/etc/passwd")?.toString() ?? "",
  group: fsx.read(ctx, "/etc/group")?.toString() ?? "",
  shadow: fsx.read(ctx, "/etc/shadow")?.toString() ?? null,
});

/**
 * The locked system user the net process runs as (account.ts): a system
 * uid with its own group, no login shell, a locked password, no home.
 * Created only if it isn't there; an existing `sdrr-agent` is used only if
 * it is exactly that (otherwise enroll stops: never loosen someone's
 * account, never take over one that isn't locked). Undo: userdel, only if
 * enroll created it.
 */
export const userStep: Step = {
  id: "user", title: `Create the locked system user ${NET_USER} (no login, no password) for the agent's network side`,
  async apply(ctx) {
    const undo: UndoAction[] = [];
    if (!passwdEntry(accountFiles(ctx).passwd, NET_USER)) {
      await run(ctx, "useradd", ["--system", "--user-group", "--no-create-home", "--home-dir", "/nonexistent", "--shell", "/usr/sbin/nologin",
        "--comment", "sd-runner-rack agent, network side", NET_USER]);
      undo.push({ op: "userdel", name: NET_USER });
      // System accounts start locked; say so explicitly anyway.
      await run(ctx, "usermod", ["--lock", NET_USER]);
    } else ctx.log(`  ${NET_USER} already exists: checking it is the locked system user`);
    const problems = accountProblems(accountFiles(ctx));
    if (problems.length) throw new StepFailed(new Error(`the ${NET_USER} account isn't safe to run the agent's network side as: ${problems.join("; ")}`), undo);
    return undo;
  },
};

/** A path root-owned with group sdrr-agent (the net process may read it, never write it). */
async function groupReadable(ctx: InstallCtx, path: string, mode: number): Promise<void> {
  fsx.mkdir(ctx, path, mode);
  await run(ctx, "chown", [`root:${NET_USER}`, at(ctx, path)]);
  await run(ctx, "chmod", [mode.toString(8), at(ctx, path)]);
}

export const dirsStep: Step = {
  id: "dirs", title: "Create the rack's directories (root-only; the log spool readable by sdrr-agent)",
  async apply(ctx) {
    // These paths carry sdrr's name and belong to it alone, so remove always
    // takes them back (the config dir exists already: the manifest lives there).
    for (const d of [PATHS.configDir, `${PATHS.configDir}/docker`, `${PATHS.configDir}/docker-cli`, PATHS.stateDir, PATHS.scratchDir]) {
      fsx.mkdir(ctx, d, 0o700);
    }
    // Code and the self-test probe: readable by the net process (sdrr-agent), writable only by root.
    fsx.mkdir(ctx, "/opt/sdrr", 0o755);
    // The redacted runner-log spool: root writes, the net process reads and uploads.
    await groupReadable(ctx, PATHS.logSpoolDir, 0o750);
    // Undo runs last-first: the spool, state and the code/runtime trees, then
    // /opt/sdrr only if empty (setup.sh's Node may live in /opt/sdrr/node: it
    // removes that itself), then the config dir (manifest included).
    return [
      { op: "rm-tree", path: PATHS.configDir }, { op: "rmdir", path: "/opt/sdrr" },
      { op: "rm-tree", path: AGENT_CODE_ROOT }, { op: "rm-tree", path: "/opt/sdrr/probe" }, { op: "rm-tree", path: RUNTIME_ROOT },
      { op: "rm-tree", path: PATHS.stateDir }, { op: "rm-tree", path: PATHS.logSpoolDir },
    ];
  },
};

/**
 * Why a keyring file can't be trusted as Docker's apt key ([] = it holds
 * EXACTLY one public key, and that key's primary fingerprint is the pin).
 * A second key would be trusted for the repo too, so it's refused.
 */
export async function dockerKeyProblems(ctx: InstallCtx, keyringPath: string): Promise<string[]> {
  if (!fsx.exists(ctx, keyringPath)) return [`keyring ${keyringPath} doesn't exist`];
  const r = await ctx.exec.run("gpg", ["--show-keys", "--with-colons", "--with-fingerprint", at(ctx, keyringPath)], { timeoutMs: 30_000 });
  if (r.code !== 0) return [`gpg can't read ${keyringPath}: ${r.stderr.trim().split("\n").pop() ?? ""}`];
  const lines = r.stdout.split("\n");
  const pubs = lines.map((l, i) => [l, i] as const).filter(([l]) => l.startsWith("pub:"));
  if (pubs.length !== 1) return [`${keyringPath} holds ${pubs.length} public keys; exactly one (Docker's, ${pins(ctx).docker.fingerprint}) is allowed`];
  // The primary key's fingerprint is the first fpr record after its pub record (before any sub key).
  let fpr: string | undefined;
  for (const l of lines.slice(pubs[0]![1] + 1)) {
    if (l.startsWith("sub:")) break;
    if (l.startsWith("fpr:")) { fpr = l.split(":")[9]; break; }
  }
  if (fpr !== pins(ctx).docker.fingerprint) return [`${keyringPath}'s key fingerprint is ${fpr ?? "missing"}, pinned ${pins(ctx).docker.fingerprint}`];
  return [];
}

/** APT source entries for download.docker.com in one file: each entry's signed-by keyring (null = none: global keyring). */
export function dockerSourceEntries(text: string, deb822: boolean): Array<{ signedBy: string | null; inlineKey: boolean }> {
  const out: Array<{ signedBy: string | null; inlineKey: boolean }> = [];
  if (deb822) {
    for (const stanza of text.split(/\n\s*\n/)) {
      if (!/^URIs:.*download\.docker\.com/im.test(stanza)) continue;
      if (/^Enabled:\s*no\s*$/im.test(stanza)) continue;
      const m = /^Signed-By:[ \t]*(.*)$/im.exec(stanza);
      const v = m?.[1]?.trim() ?? "";
      // An empty first line means an inline (embedded) key block follows.
      out.push(m ? (v.startsWith("/") && !/\s/.test(v) ? { signedBy: v, inlineKey: false } : { signedBy: null, inlineKey: true }) : { signedBy: null, inlineKey: false });
    }
  } else {
    for (const raw of text.split("\n")) {
      const line = raw.replace(/#.*$/, "").trim();
      if (!/^deb(-src)?\s/.test(line) || !line.includes("download.docker.com")) continue;
      const opts = /^deb(?:-src)?\s+\[([^\]]*)\]/.exec(line)?.[1] ?? "";
      const sb = /(?:^|\s)signed-by=(\S+)/.exec(opts)?.[1] ?? null;
      out.push({ signedBy: sb, inlineKey: false });
    }
  }
  return out;
}

export const dockerRepoStep: Step = {
  id: "docker-apt-repo", title: "Add Docker's apt repository (signing key fingerprint pinned)",
  async apply(ctx) {
    // An owner's own Docker repo (any source mentioning download.docker.com) is
    // used and never changed or removed, but ONLY if every entry is signed by
    // a keyring holding exactly Docker's pinned key: otherwise enroll would
    // install docker-ce and containerd from a repo trusted by some other key.
    const files: Array<[string, boolean]> = [["/etc/apt/sources.list", false],
      ...fsx.list(ctx, "/etc/apt/sources.list.d").filter((f) => /\.(list|sources)$/.test(f)).map((f) => [`/etc/apt/sources.list.d/${f}`, f.endsWith(".sources")] as [string, boolean])];
    let owners = 0;
    for (const [path, deb822] of files) {
      const text = fsx.read(ctx, path)?.toString() ?? "";
      if (!text.includes("download.docker.com")) continue;
      const entries = dockerSourceEntries(text, deb822);
      const refuse = (why: string) => new Error(
        `Docker's apt repo is already configured in ${path}, but ${why}. sdrr won't install Docker from it, and won't change your file. ` +
        `Fix: give that entry ${deb822 ? "'Signed-By: <keyring>'" : "'[signed-by=<keyring>]'"} pointing at a keyring that holds only Docker's key ` +
        `(fingerprint ${pins(ctx).docker.fingerprint}, from ${pins(ctx).docker.keyUrl}), or move the file out of /etc/apt and re-run enroll: it then adds its own pinned source (removed again by sdrr remove).`);
      for (const e of entries) {
        if (e.inlineKey) throw refuse("its Signed-By holds an inline key, which enroll can't check");
        if (!e.signedBy) throw refuse("it has no signed-by, so apt trusts it with every key in the global keyring");
        const p = await dockerKeyProblems(ctx, e.signedBy);
        if (p.length) throw refuse(`its keyring isn't Docker's pinned key alone (${p.join("; ")})`);
        owners++;
      }
    }
    if (owners) {
      ctx.log(`Docker's apt repo is already configured and signed by Docker's pinned key: leaving it alone`);
      return [];
    }
    // Downloads go to the root-only runtime dir; nothing else creates it before this step.
    const undo: UndoAction[] = [{ op: "cmd", cmd: "apt-get", args: ["update"], tolerate: true }];
    fsx.mkdir(ctx, `${RUNTIME_ROOT}/.dl`, 0o700);
    const tmp = `${RUNTIME_ROOT}/.dl/docker.asc`;
    const r = await ctx.exec.run("curl", ["-fsSL", "--proto", "=https", "--tlsv1.2", "-o", at(ctx, tmp), pins(ctx).docker.keyUrl], { timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`couldn't download Docker's apt key: ${r.stderr.trim()}`);
    const keyProblems = await dockerKeyProblems(ctx, tmp);
    if (keyProblems.length) {
      fsx.rm(ctx, tmp);
      throw new Error(`Docker's apt key: ${keyProblems.join("; ")}: refusing it`);
    }
    const codename = /^VERSION_CODENAME=(\w+)$/m.exec(fsx.read(ctx, "/etc/os-release")?.toString() ?? "")?.[1];
    if (!codename) throw new Error("can't read VERSION_CODENAME from /etc/os-release");
    const arch = (await run(ctx, "dpkg", ["--print-architecture"])).trim();
    // /etc/apt/keyrings is missing on some older installs: if we create it, remove takes it back (only if empty).
    if (!fsx.exists(ctx, "/etc/apt/keyrings")) {
      fsx.mkdir(ctx, "/etc/apt/keyrings", 0o755);
      undo.push({ op: "rmdir", path: "/etc/apt/keyrings" });
    }
    fsx.write(ctx, pins(ctx).docker.keyring, fsx.read(ctx, tmp)!, 0o644);
    fsx.rm(ctx, tmp);
    fsx.write(ctx, pins(ctx).docker.sources, [
      "# Added by sdrr enroll for the rack's own Docker Engine; removed by sdrr remove.",
      "Types: deb", `URIs: ${pins(ctx).docker.repoUrl}`, `Suites: ${codename}`, "Components: stable",
      `Architectures: ${arch}`, `Signed-By: ${pins(ctx).docker.keyring}`, "",
    ].join("\n"), 0o644);
    await run(ctx, "apt-get", ["update"]);
    // Undo runs last-first: remove the source and key, then the dir we made, THEN apt-get update.
    undo.push({ op: "rm", path: pins(ctx).docker.keyring }, { op: "rm", path: pins(ctx).docker.sources });
    return undo;
  },
};

export const packagesStep: Step = {
  id: "packages", title: "Install Docker Engine and host packages (only the missing ones)",
  async apply(ctx, input) {
    // Our hook left by an enroll that was killed mid-install (service-hold.ts:
    // it already allows everything once that process is gone; tidy it up).
    removeOurPolicyRc(ctx);
    const want = [...pins(ctx).docker.packages, ...HOST_PACKAGES, ...(NEEDS_KVM.has(input.runtime) ? ["zstd"] : [])];
    const missing: string[] = [];
    for (const p of want) if (!(await installed(ctx, p))) missing.push(p);
    // Accepted gap (review of the s5 fix): with an owner's policy-rc.d that
    // allows starts, and enroll killed between the install and the check
    // below, a re-run finds nothing missing and can't compare any more.
    if (!missing.length) return [];
    // A freshly installed docker-ce STARTS the system docker.service from its
    // postinst, before we can disable it. That dockerd turns ip_forward on and
    // sets iptables' FORWARD policy to drop, and both outlive it (s5,
    // 2026-12-01): the rack jobs then get no egress (NETWORK-ISOLATION, issue
    // #40 S3), and the sysctl step would record the 1 as the owner's value.
    // So service starts are denied during the install (service-hold.ts); an
    // owner's own policy-rc.d is never touched, and the forwarding check
    // below still catches a start then.
    const forwardBefore = (await run(ctx, "sysctl", ["-n", IP_FORWARD_KEY])).trim();
    await withServicesHeld(ctx, process.pid, () => run(ctx, "apt-get", ["install", "-y", "--no-install-recommends", ...missing], 1_800_000));
    // From here on the packages are on the machine: every failure carries
    // their undo (StepFailed), so remove still purges them.
    const undo: UndoAction[] = [{ op: "apt-purge", packages: missing }];
    let forwardAfter: string;
    try {
      // A Docker we just installed brings the system docker.service: the rack uses its own engine.
      if (missing.includes("docker-ce")) await run(ctx, "systemctl", ["disable", "--now", "docker.service", "docker.socket"]);
      // The sysctl step records ip_forward "as the owner had it" (what remove
      // puts back, and whether the rules get the foreign-forward drop): a
      // value a package install changed must never become that record. Put it
      // back and stop (fail closed): whatever started also left firewall state
      // that only a reboot clears.
      forwardAfter = (await run(ctx, "sysctl", ["-n", IP_FORWARD_KEY])).trim();
      if (forwardAfter !== forwardBefore) await run(ctx, "sysctl", ["-w", `${IP_FORWARD_KEY}=${forwardBefore}`]);
    } catch (e) {
      throw new StepFailed(e, undo);
    }
    if (forwardAfter !== forwardBefore) {
      throw new StepFailed(new Error(`installing ${missing.join(" ")} changed ${IP_FORWARD_KEY} from ${forwardBefore} to ${forwardAfter} (a service the install started, such as the system Docker); enroll put it back to ${forwardBefore} and stopped. Reboot this machine to clear the firewall rules that service left, then run ./setup.sh again (or ./setup.sh remove)`), undo);
    }
    return undo;
  },
};

export const runtimeStep: Step = {
  id: "runtime", title: "Install the sandbox runtime (pinned release, checksum verified)",
  async apply(ctx, input) {
    if (!(RACK_RUNTIMES as readonly string[]).includes(input.runtime)) throw new Error(`refusing runtime ${input.runtime}`);
    const undo: UndoAction[] = [];
    // gVisor is always installed (small, and the self-test fallback image runtime).
    const gdir = gvisorDir();
    if (!fsx.exists(ctx, `${gdir}/runsc`)) {
      const dl = `${RUNTIME_ROOT}/.dl/gvisor.tar.bz2`;
      await downloadVerified(ctx, pins(ctx).gvisor.url, dl, "sha512", pins(ctx).gvisor.sha512);
      fsx.mkdir(ctx, gdir, 0o755);
      undo.push({ op: "rm-tree", path: gdir });
      await run(ctx, "tar", ["-xjf", at(ctx, dl), "-C", at(ctx, gdir), "--no-same-owner", "--no-same-permissions"]);
      fsx.rm(ctx, dl);
    }
    if (NEEDS_KVM.has(input.runtime)) {
      if (!fsx.exists(ctx, "/dev/kvm")) throw new Error(`${input.runtime} needs /dev/kvm (VT-x/AMD-V on, kvm module loaded)`);
      const link = pins(ctx).kata.link, kdir = kataDir();
      if (fsx.exists(ctx, link) || fsx.isSymlink(ctx, link)) {
        if (fsx.readlink(ctx, link) !== kdir) throw new Error(`${link} exists and isn't ours (another Kata install?): refusing to take it over`);
      } else {
        const dl = `${RUNTIME_ROOT}/.dl/kata.tar.zst`;
        await downloadVerified(ctx, pins(ctx).kata.url, dl, "sha256", pins(ctx).kata.sha256);
        fsx.mkdir(ctx, kdir, 0o755);
        undo.push({ op: "rm-tree", path: kdir });
        await run(ctx, "tar", ["--zstd", "-xf", at(ctx, dl), "-C", at(ctx, kdir), "--strip-components=3", "--no-same-owner", "--no-same-permissions", "./opt/kata"], 1_800_000);
        fsx.rm(ctx, dl);
        fsx.symlink(ctx, kdir, link);
        undo.push({ op: "rm", path: link });
      }
    }
    return undo;
  },
};

export const sysctlStep: Step = {
  id: "sysctl", title: "Enable IPv4 forwarding (the rack engine runs without Docker's iptables management)",
  async apply(ctx) {
    const file = "/etc/sysctl.d/90-sdrr.conf";
    const before = (await run(ctx, "sysctl", ["-n", IP_FORWARD_KEY])).trim();
    // This undo action is also THE record of whether enroll turned forwarding
    // on (manifest.ts enrollTurnedOnForwarding): "0" = it did, so the rules
    // get the foreign-forward drop; "1" = the owner already forwarded, and the
    // drop is left out only while another firewall drops forwarding
    // (forward.ts decideForwardDrop, re-decided at every agent preflight).
    // `sdrr remove` puts this exact value back.
    const undo: UndoAction[] = [snapshot(ctx, file), { op: "sysctl", key: IP_FORWARD_KEY, value: before || "0" }];
    fsx.write(ctx, file, "# sd-runner-rack: the rack's own NAT (inet sdrr) needs forwarding. Removed by sdrr remove.\nnet.ipv4.ip_forward = 1\n", 0o644);
    await run(ctx, "sysctl", ["-w", "net.ipv4.ip_forward=1"]);
    return undo;
  },
};

export const NFT_UNIT = "sdrr-nft.service";
export const nftUnit = (rulesFile: string) => `# Generated by sdrr enroll; removed by sdrr remove.
[Unit]
Description=sd-runner-rack network isolation rules (inet sdrr, bridge sdrr)
DefaultDependencies=no
Before=network-pre.target ${ENGINE_UNIT}
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f ${rulesFile}
ExecStop=-/usr/sbin/nft delete table inet sdrr
ExecStop=-/usr/sbin/nft delete table bridge sdrr
# Reload re-applies the file atomically (it deletes and re-adds the tables in one transaction): no gap without rules.
ExecReload=/usr/sbin/nft -f ${rulesFile}

[Install]
WantedBy=multi-user.target
`;

export const nftStep: Step = {
  id: "nft", title: "Load the isolation rules, at boot too (before the rack engine)",
  async apply(ctx, input, done) {
    const rules = `${PATHS.configDir}/sdrr.nft`, unit = `/etc/systemd/system/${NFT_UNIT}`;
    // The foreign-forward drop is decided by forward.ts, never by the caller's
    // spec: what the sysctl step recorded (only the manifest knows the value
    // before enroll) AND whether another firewall drops forwarding right now.
    // The agent and the CLI decide it the same way.
    const forward = await decideForwardDrop(ctx.exec, () => done);
    ctx.log(`  foreign forwarding: ${forward.drop ? "dropped" : "left alone"} (${forward.reason})`);
    fsx.write(ctx, rules, generateRuleset({ ...input.spec, dropForeignForward: forward.drop }), 0o600);
    fsx.write(ctx, unit, nftUnit(rules), 0o644);
    // Undo runs last-first: disable (ExecStop deletes the tables), remove the unit, reload, remove the rules.
    const undo: UndoAction[] = [
      { op: "rm", path: rules }, { op: "cmd", cmd: "systemctl", args: ["daemon-reload"], tolerate: true }, { op: "rm", path: unit },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", NFT_UNIT], tolerate: true },
    ];
    await run(ctx, "systemctl", ["daemon-reload"]);
    await run(ctx, "systemctl", ["enable", "--now", NFT_UNIT]);
    // A re-run (`sdrr update` with new rack settings): enable --now doesn't reload a loaded oneshot.
    // Reload, never restart: a restart runs ExecStop (tables deleted, a gap with no rules) and stops the agent (Requires=).
    if (done.entries.some((e) => e.step === nftStep.id)) await run(ctx, "systemctl", ["reload", NFT_UNIT]);
    return undo;
  },
  /** Stale when the rules file isn't what the rack settings generate now (`sdrr update` after a rack.json network change). */
  async stale(ctx, input, done) {
    const forward = await decideForwardDrop(ctx.exec, () => done);
    const want = generateRuleset({ ...input.spec, dropForeignForward: forward.drop });
    return fsx.read(ctx, `${PATHS.configDir}/sdrr.nft`)?.toString() === want ? null : "the rack settings changed the rules";
  },
};

export const engineStep: Step = {
  id: "engine", title: "Start the rack's own Docker Engine (separate from any system Docker)",
  async apply(ctx, input) {
    const paths = {
      runsc: `${gvisorDir()}/runsc`,
      ...(NEEDS_KVM.has(input.runtime) ? { kataShim: `${kataDir()}/bin/containerd-shim-kata-v2`, kataConfigDir: `${kataDir()}/share/defaults/kata-containers` } : {}),
    };
    const unit = `/etc/systemd/system/${ENGINE_UNIT}`;
    fsx.write(ctx, ENGINE_CONFIG_FILE, JSON.stringify(rackDaemonConfig({ runtime: input.runtime, paths }), null, 2) + "\n", 0o600);
    fsx.write(ctx, unit, rackEngineUnit(), 0o644);
    // Check the file as written (not the object we meant to write): what dockerd will read.
    const written = engineConfigProblems(fsx.read(ctx, ENGINE_CONFIG_FILE)?.toString() ?? null, input.runtime);
    // Undo runs last-first: stop the engine, remove its unit, reload, then delete its config and data.
    const undo: UndoAction[] = [
      { op: "rm-tree", path: PATHS.dockerDataDir }, { op: "rm-tree", path: "/run/sdrr" }, { op: "rm", path: ENGINE_CONFIG_FILE },
      { op: "cmd", cmd: "systemctl", args: ["daemon-reload"], tolerate: true }, { op: "rm", path: unit },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", ENGINE_UNIT], tolerate: true },
    ];
    // From here on a failure still records these undo actions (StepFailed),
    // so `sdrr remove` stops and deletes an engine that started but failed a check.
    try {
      // An unsafe config never starts.
      if (written.length) throw new Error(`the rack engine's daemon.json is unsafe: ${written.join("; ")}`);
      await run(ctx, "systemctl", ["daemon-reload"]);
      await run(ctx, "systemctl", ["enable", "--now", ENGINE_UNIT]);
      const docker = new Docker(ctx.exec);
      const info = engineInfoProblems(await docker.info(), input.runtime);
      if (info.length) throw new Error(`the rack engine came up unsafe: ${info.join("; ")}`);
      for (const n of rackNetworks(input.spec.jobSubnet, input.spec.svcSubnet)) {
        if (!(await docker.networkInspect(n.name))) await docker.networkCreate(networkCreateArgs(n));
        const p = networkProblems(await docker.networkInspect(n.name), n);
        if (p.length) throw new Error(`network ${n.name}: ${p.join("; ")}`);
      }
      for (const img of input.images) await docker.pull(img);
    } catch (e) {
      throw new StepFailed(e, undo);
    }
    return undo; // networks and images live in the engine's data dir, removed with it
  },
};

/** Problems with daemon.json's TEXT (null = missing) for this runtime ([] = fine). */
export function engineConfigProblems(text: string | null, runtime: RackRuntime): string[] {
  if (text === null) return ["daemon.json is missing"];
  let cfg: unknown;
  try { cfg = JSON.parse(text); } catch { return ["daemon.json is not valid JSON"]; }
  return daemonConfigProblems(cfg as Record<string, unknown>, runtime);
}

export const probeStep: Step = {
  id: "probe", title: "Install the self-test probe (read-only)",
  async apply(ctx, input) {
    const dest = "/opt/sdrr/probe";
    fsx.mkdir(ctx, dest, 0o755);
    for (const f of ["selftest.ts", "package.json"]) {
      const data = fsx.read({ ...ctx, root: "" }, `${input.probeSource}/${f}`);
      if (!data) throw new Error(`probe file ${f} missing in ${input.probeSource}`);
      fsx.write(ctx, `${dest}/${f}`, data, 0o644);
    }
    return [{ op: "rm-tree", path: dest }];
  },
};

/** Where the rack settings sit in the checkout and in the installed copy. */
export const RACK_FILE_REL = "config/rack.json";

/** Workspace packages the agent runs on, in dependency order. */
export const AGENT_PACKAGES = ["shared", "isolation", "mirrors", "agent"] as const;
/** What of each package is copied: its manifest, its source, and (isolation) the probe. Never tests. */
const AGENT_PARTS = ["package.json", "src", "probe"] as const;
export const AGENT_CODE_ROOT = "/opt/sdrr/agent";
const AGENT_CODE_STEP = "agent-code";

/** What nodeBinProblems needs from the filesystem (injected in tests: no root needed). */
export interface NodeBinFs {
  /** The canonical path (every symlink resolved); throws when it can't be resolved. */
  realpath(p: string): string;
  /** stat (following symlinks); null when it can't be read. */
  stat(p: string): { uid: number; mode: number; isFile(): boolean; isDirectory(): boolean } | null;
}

export const realNodeBinFs: NodeBinFs = {
  realpath: (p) => realpathSync(p),
  stat: (p) => { try { return statSync(p); } catch { return null; } },
};

/** Paths a user (or anyone) controls: never what root runs. */
const USER_TREES = /^\/(home|root|tmp|var\/tmp|run\/user|dev\/shm)(\/|$)/;

/**
 * Whether `path` can be the node that runs the root service, and its REAL
 * path (every symlink resolved), which is what goes in the unit's ExecStart.
 * Fail closed. Refused:
 *   - not an absolute plain path, or it can't be resolved;
 *   - it (or what it resolves to) is under /home, /root, /tmp, /var/tmp,
 *     /run/user or /dev/shm: hidden by ProtectHome=yes, and replaceable by
 *     a user;
 *   - the real binary isn't a regular file owned by uid 0, or is group- or
 *     world-writable;
 *   - ANY directory from the real binary's parent up to `/` isn't owned by
 *     uid 0 or is group- or world-writable (e.g. /usr/local/bin after
 *     `chown -R $USER /usr/local`): its owner could swap the file root runs.
 *     The directories leading to the path as given are checked the same way.
 */
export function nodeBinProblems(path: string, fs: NodeBinFs = realNodeBinFs): { real: string | null; problems: string[] } {
  const no = (p: string) => ({ real: null, problems: [p] });
  if (!/^\/[A-Za-z0-9._/+-]+$/.test(path) || path.split("/").includes("..")) return no(`node binary ${JSON.stringify(path)} must be an absolute plain path`);
  const userTree = (p: string) => `node binary ${path}${p === path ? "" : ` (really ${p})`} is under /${p.split("/")[1]}: the root service can't run a user's node (ProtectHome=yes, and the user could replace it). Install Node 22.18+ system-wide (e.g. /usr/bin/node or /usr/local/bin/node) and run enroll with it`;
  if (USER_TREES.test(path)) return no(userTree(path));
  let real: string;
  try { real = fs.realpath(path); } catch (e) { return no(`node binary ${path} can't be resolved (${String((e as NodeJS.ErrnoException).code ?? e)})`); }
  if (!posix.isAbsolute(real) || real.split("/").includes("..")) return no(`node binary ${path} resolves to an odd path ${JSON.stringify(real)}`);
  if (USER_TREES.test(real)) return no(userTree(real));
  const problems: string[] = [];
  const st = fs.stat(real);
  if (!st) return no(`node binary ${real} can't be read`);
  if (!st.isFile()) problems.push(`node binary ${real} isn't a regular file`);
  if (st.uid !== 0) problems.push(`node binary ${real} isn't owned by root`);
  if (st.mode & 0o022) problems.push(`node binary ${real} is writable by group or others`);
  // Every directory on the way, for the real path and the path as given.
  const dirs = new Set<string>();
  for (const p of [real, path]) for (let d = posix.dirname(p); ; d = posix.dirname(d)) { dirs.add(d); if (d === "/") break; }
  for (const d of [...dirs].sort()) {
    const ds = fs.stat(d);
    if (!ds) { problems.push(`directory ${d} (on the way to node) can't be read`); continue; }
    if (!ds.isDirectory()) problems.push(`${d} (on the way to node) isn't a directory`);
    if (ds.uid !== 0) problems.push(`directory ${d} (on the way to node) isn't owned by root: its owner could replace the node root runs`);
    if (ds.mode & 0o022) problems.push(`directory ${d} (on the way to node) is writable by group or others: they could replace the node root runs`);
  }
  return problems.length ? { real: null, problems } : { real, problems: [] };
}

/** Under a test root: path rules only, everything root-owned 0755, no symlinks. */
const TEST_ROOT_NODE_FS: NodeBinFs = {
  realpath: (p) => p,
  stat: (p) => ({ uid: 0, mode: p.endsWith("/node") ? 0o100755 : 0o40755, isFile: () => p.endsWith("/node"), isDirectory: () => !p.endsWith("/node") }),
};

/** The environment git runs with on the checkout: no system or global config, no prompts, no lock files. */
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", HOME: "/nonexistent" };
/** And no hooks or fsmonitor command from the repository's own config (setup.sh's git_owner passes the same). */
export const GIT_SAFE_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const;

/**
 * `git <args>` in the checkout, AS THE CHECKOUT'S OWNER (setpriv, no
 * supplementary groups), never as root on a user's repository: its
 * .git/config could name commands (core.fsmonitor, ...) that git runs. Run
 * directly when we already are that user (a root-owned checkout, or tests).
 */
async function gitInCheckout(ctx: InstallCtx, srcDir: string, owner: { uid: number; gid: number }, args: string[]) {
  const git = ["git", ...GIT_SAFE_ARGS, "-C", srcDir, ...args];
  const argv = owner.uid === process.geteuid?.() ? git : ["setpriv", `--reuid=${owner.uid}`, `--regid=${owner.gid}`, "--clear-groups", "--", ...git];
  return ctx.exec.run(argv[0]!, argv.slice(1), { timeoutMs: 60_000, env: GIT_ENV });
}

/**
 * The commit the agent's code is copied from. Refused: `srcDir` isn't the
 * top of its own git checkout (a plain directory inside some OTHER
 * repository doesn't count), git failing, or a DIRTY tree in what is
 * copied (modified, staged, untracked or ignored files in
 * packages/<pkg>/{package.json,src,probe}): root must run exactly a commit,
 * which a reviewer can look at.
 */
export async function checkoutCommit(ctx: InstallCtx, srcDir: string, owner: { uid: number; gid: number }): Promise<string> {
  const top = await gitInCheckout(ctx, srcDir, owner, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || top.stdout.trim() !== srcDir) {
    throw new Error(`${srcDir} isn't the top of a git checkout (${top.code !== 0 ? (top.stderr || top.stdout).trim().split("\n")[0] ?? "" : `git says the top is ${top.stdout.trim()}`}): enroll copies the agent only from a clean clone`);
  }
  const head = await gitInCheckout(ctx, srcDir, owner, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const commit = head.stdout.trim();
  if (head.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
    throw new Error(`${srcDir} isn't a git checkout git can read (git rev-parse: ${(head.stderr || head.stdout).trim().split("\n")[0] ?? ""}): enroll copies the agent only from a clean clone`);
  }
  // Exactly what collectAgentCode copies (and config/rack.json, which goes with it); --ignored too: an ignored file there would be copied but isn't in the commit.
  const copied = [...AGENT_PACKAGES.flatMap((p) => AGENT_PARTS.map((part) => `packages/${p}/${part}`)), RACK_FILE_REL];
  const st = await gitInCheckout(ctx, srcDir, owner, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "--", ...copied]);
  if (st.code !== 0) throw new Error(`git status failed in ${srcDir}: ${(st.stderr || st.stdout).trim().split("\n")[0] ?? ""}`);
  const dirty = st.stdout.split("\n").filter(Boolean);
  if (dirty.length) {
    throw new Error(`${srcDir} has uncommitted changes in the agent's packages or config/rack.json (${dirty.slice(0, 3).map((l) => l.trim()).join(", ")}${dirty.length > 3 ? ", ..." : ""}): ` +
      "root would run code that isn't in any commit. Commit or stash them (git stash -u), or check out a clean main, then run enroll again");
  }
  // git status can't see a file marked skip-worktree or assume-unchanged: it may
  // differ from the commit while status stays clean. `ls-files -v` tags them
  // S (skip-worktree) or in lower case (assume-unchanged): any of them, anywhere, is refused.
  const lf = await gitInCheckout(ctx, srcDir, owner, ["ls-files", "-v", "-z"]);
  if (lf.code !== 0) throw new Error(`git ls-files failed in ${srcDir}: ${(lf.stderr || lf.stdout).trim().split("\n")[0] ?? ""}`);
  const hidden = hiddenFromStatus(lf.stdout);
  if (hidden.length) {
    throw new Error(`${srcDir} has files git status can't see (skip-worktree or assume-unchanged: ${hidden.slice(0, 3).join(", ")}${hidden.length > 3 ? ", ..." : ""}): ` +
      "they may differ from the commit. Clear the flags (git update-index --no-skip-worktree --no-assume-unchanged <file>), then run enroll again");
  }
  return commit;
}

/** The paths `git ls-files -v -z` tags as skip-worktree (S) or assume-unchanged (a lower-case tag). */
export function hiddenFromStatus(lsFilesVZ: string): string[] {
  return lsFilesVZ.split("\0").filter((e) => e.length > 2 && e[1] === " " && /^[a-zS]$/.test(e[0]!)).map((e) => e.slice(2));
}

/** A regular file's bytes, opened with O_NOFOLLOW (a symlink fails to open) and checked with fstat on that same descriptor. */
export function readRegularNoFollow(abs: string, check?: (fstat: { uid: number; mode: number }) => void): Buffer {
  // safe-read.ts: O_NOFOLLOW | O_NONBLOCK (a FIFO planted in the source must not hang enroll), then fstat.
  // `check` sees the owner and mode of the very descriptor that was read.
  let f: RegularFile;
  try { f = readRegularFileNoFollow(abs); } catch (e) {
    if (!(e instanceof NotRegularFile)) throw e;
    if (e.reason === "symlink") throw new Error(`refusing to copy ${abs}: a symlink in the agent's source`);
    if (e.reason === "not-regular") throw new Error(`refusing to copy ${abs}: not a regular file`);
    throw new Error(e.reason === "too-big" ? `refusing to copy ${e.message}` : e.message);
  }
  check?.(f);
  return f.data;
}

/**
 * setup.sh's marker at the top of the root-owned snapshot it makes of a
 * commit (setup.sh SNAP_MARK): the commit id, one line.
 */
export const SNAPSHOT_MARK = ".sdrr-source-commit";

/** Who must own a snapshot: root, or the test user under a test root. */
const codeOwner = (ctx: InstallCtx) => (ctx.root ? process.geteuid?.() : 0);

/**
 * Why `dir` and every directory above it (up to `top`, "/" on a real
 * machine) aren't root's alone ([] = they are): each must be a real
 * directory, owned by root and not group- or world-writable. Otherwise
 * someone else could swap the code root is about to copy.
 */
export function rootOnlyPathProblems(ctx: InstallCtx, dir: string, top = "/"): string[] {
  const owner = codeOwner(ctx);
  const p: string[] = [];
  for (let d = dir; ; d = posix.dirname(d)) {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) p.push(`${d} is missing`);
    else {
      if (!st.isDirectory()) p.push(`${d} isn't a directory`);
      if (st.uid !== owner) p.push(`${d} isn't owned by root`);
      if (st.mode & 0o022) p.push(`${d} is writable by group or others`);
    }
    if (d === "/" || d === top) break;
  }
  return p;
}

/**
 * Root copies the agent from a git clone only under a test root. On a real
 * machine, root takes it only from the snapshot ./setup.sh made from git's
 * objects (never from a working tree someone else may control); a clone
 * there is refused (null = allowed).
 */
export function cloneSourceRefusal(ctx: InstallCtx, src: string, euid = process.geteuid?.()): string | null {
  if (ctx.root || euid !== 0) return null;
  return `${src} is a git clone, not the root-owned snapshot of a commit (${SNAPSHOT_MARK}): root copies the agent only from the copy ./setup.sh makes from git's objects. Run ./setup.sh (or ./setup.sh update) from your clone, not sudo sdrr from it`;
}

/** The files to copy, the commit, and the content-addressed directory they go to (the hash covers every byte and the commit). */
async function collectAgentCode(ctx: InstallCtx, input: InstallInput): Promise<{ files: Array<[string, Buffer]>; commit: string; dir: string }> {
  let realSrc: string;
  try { realSrc = realpathSync(input.agentSource); } catch (e) { throw new Error(`${input.agentSource} can't be read (${(e as NodeJS.ErrnoException).code ?? e}): not an sd-runner-rack checkout`); }
  const srcSt = lstatSync(realSrc);
  if (!srcSt.isDirectory()) throw new Error(`${input.agentSource} isn't a directory: not an sd-runner-rack checkout`);
  for (const pkg of AGENT_PACKAGES) {
    if (!lstatSync(`${realSrc}/packages/${pkg}/package.json`, { throwIfNoEntry: false })) throw new Error(`${input.agentSource} has no packages/${pkg}: not an sd-runner-rack checkout`);
  }
  // Two kinds of source. (1) setup.sh's snapshot: root-owned, made from git's
  // objects, the commit in its marker; every directory and file must be
  // root's alone. (2) A git clone (tests, development): clean in what is
  // copied, nothing hidden from git status, never as root on a real machine.
  const snapshot = lstatSync(`${realSrc}/${SNAPSHOT_MARK}`, { throwIfNoEntry: false }) !== undefined;
  const owner = codeOwner(ctx);
  let commit: string;
  if (snapshot) {
    const p = rootOnlyPathProblems(ctx, realSrc, input.agentSourceTop);
    if (p.length) throw new Error(`the snapshot ${realSrc} isn't root's alone: ${p.join("; ")}`);
    const mark = readRegularFileNoFollow(`${realSrc}/${SNAPSHOT_MARK}`, 4096);
    if (mark.uid !== owner || mark.mode & 0o022) throw new Error(`the snapshot's ${SNAPSHOT_MARK} isn't root's alone`);
    commit = mark.data.toString().trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) throw new Error(`the snapshot's ${SNAPSHOT_MARK} doesn't hold a commit id`);
  } else {
    const refusal = cloneSourceRefusal(ctx, realSrc);
    if (refusal) throw new Error(refusal);
    commit = await checkoutCommit(ctx, realSrc, srcSt);
  }
  const notRootsAlone = (abs: string, st: { uid: number; mode: number }) =>
    snapshot && (st.uid !== owner || st.mode & 0o022) ? new Error(`refusing to copy ${abs}: in the snapshot but not root's alone (uid ${st.uid}, mode ${(st.mode & 0o7777).toString(8)})`) : null;
  const files: Array<[string, Buffer]> = [];
  const walk = (rel: string) => {
    const abs = `${realSrc}/${rel}`;
    let st;
    try { st = lstatSync(abs); } catch (e) { throw new Error(`can't read ${abs} (${(e as NodeJS.ErrnoException).code ?? e})`); }
    if (st.isSymbolicLink()) throw new Error(`refusing to copy ${abs}: a symlink in the agent's source`);
    if (st.isDirectory()) {
      const bad = notRootsAlone(abs, st);
      if (bad) throw bad;
      let names: string[];
      try { names = readdirSync(abs); } catch (e) { throw new Error(`can't list ${abs} (${(e as NodeJS.ErrnoException).code ?? e})`); }
      // Swapped for a symlink since the lstat? Its real path would differ.
      if (realpathSync(abs) !== abs) throw new Error(`refusing to copy ${abs}: it changed into a link while being read`);
      for (const e of names.sort()) walk(`${rel}/${e}`);
      return;
    }
    const data = readRegularNoFollow(abs, (fst) => { const bad = notRootsAlone(abs, fst); if (bad) throw bad; });
    files.push([rel, data]);
  };
  for (const pkg of AGENT_PACKAGES) {
    for (const part of AGENT_PARTS) if (lstatSync(`${realSrc}/packages/${pkg}/${part}`, { throwIfNoEntry: false })) walk(`packages/${pkg}/${part}`);
  }
  if (!files.some(([rel]) => rel === "packages/agent/src/main.ts")) throw new Error("the agent's main.ts is missing from the checkout");
  // The rack settings go next to the code, as committed (checkoutCommit refused a modified one): what both processes enforce.
  files.push([RACK_FILE_REL, Buffer.from(input.rackJson)]);
  const h = createHash("sha256").update(`commit ${commit}\0`);
  for (const [rel, data] of files) h.update(`${rel}\0${data.length}\0`).update(data);
  const version = (JSON.parse(files.find(([rel]) => rel === "packages/agent/package.json")![1].toString()) as { version: string }).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`agent version ${JSON.stringify(version)} isn't x.y.z`);
  return { files, commit, dir: `${AGENT_CODE_ROOT}/${version}-${h.digest("hex").slice(0, 12)}` };
}

/**
 * Why the agent's code directories aren't safe for root to run ([] = fine):
 * /opt/sdrr, /opt/sdrr/agent and the version dir must be real directories
 * (no symlink), owned by root (by the test user under a test root) and not
 * group- or world-writable.
 */
export function agentCodeDirProblems(ctx: InstallCtx, dir: string): string[] {
  const owner = ctx.root ? process.geteuid?.() : 0;
  const p: string[] = [];
  for (const d of ["/opt/sdrr", AGENT_CODE_ROOT, dir]) {
    const st = lstatSync(at(ctx, d), { throwIfNoEntry: false });
    if (!st) { p.push(`${d} is missing`); continue; }
    if (!st.isDirectory()) p.push(`${d} isn't a directory`);
    if (st.uid !== owner) p.push(`${d} isn't owned by root`);
    if (st.mode & 0o022) p.push(`${d} is writable by group or others`);
  }
  return p;
}

/**
 * Copy the agent and its workspace packages to a root-owned
 * /opt/sdrr/agent/<version>-<hash>/, laid out like the repo
 * (packages/<pkg>/{package.json,src,probe}) with node_modules/@sdrr/<pkg>
 * symlinks to them, and the commit in COMMIT. Node resolves the symlinks
 * to the real path, which is not under node_modules, so its type stripping
 * runs the .ts files as in the checkout.
 *
 * Only from a clean git checkout (checkoutCommit). Every file is opened
 * with O_NOFOLLOW and checked with fstat; a symlink, a non-regular file, or
 * any read or list error fails the step. The hash covers the commit and
 * every copied byte, so two versions never share a directory, and a re-run
 * of enroll copies again when either changed (stale). Afterwards the
 * directories must be root's alone (agentCodeDirProblems). Undo: remove
 * that directory.
 */
export const agentCodeStep: Step = {
  id: AGENT_CODE_STEP, title: "Install the agent's code (root-owned copy under /opt/sdrr/agent)",
  async apply(ctx, input) {
    const { files, commit, dir } = await collectAgentCode(ctx, input);
    const undo: UndoAction[] = [{ op: "rm-tree", path: dir }];
    try {
      fsx.mkdir(ctx, AGENT_CODE_ROOT, 0o755);
      // A leftover of an earlier, interrupted copy of the same content: start it fresh.
      fsx.rmTree(ctx, dir);
      fsx.mkdir(ctx, dir, 0o755);
      for (const [rel, data] of files) fsx.write(ctx, `${dir}/${rel}`, data, 0o644);
      fsx.write(ctx, `${dir}/COMMIT`, `${commit}\n`, 0o644);
      fsx.mkdir(ctx, `${dir}/node_modules/@sdrr`, 0o755);
      for (const pkg of AGENT_PACKAGES) fsx.symlink(ctx, `../../packages/${pkg}`, `${dir}/node_modules/@sdrr/${pkg}`);
      const p = agentCodeDirProblems(ctx, dir);
      if (p.length) throw new Error(`the agent's code directories aren't root's alone: ${p.join("; ")}`);
    } catch (e) {
      throw new StepFailed(e, undo);
    }
    ctx.log(`  agent code from commit ${commit.slice(0, 12)} -> ${dir}`);
    return undo;
  },
  async stale(ctx, input, done) {
    const { commit, dir } = await collectAgentCode(ctx, input);
    const now = installedAgentDir(done);
    return now === dir && fsx.exists(ctx, `${dir}/packages/agent/src/main.ts`) ? null : `the checkout changed (now commit ${commit.slice(0, 12)})`;
  },
};

/** The rack settings the installed agent enforces (null if no code is recorded). */
export function installedRackFile(done: Manifest): string | null {
  const dir = installedAgentDir(done);
  return dir ? `${dir}/${RACK_FILE_REL}` : null;
}

/** Where agentCodeStep last put the code, from the manifest (null if it isn't recorded). */
export function installedAgentDir(done: Manifest): string | null {
  const a = done.entries.findLast((e) => e.step === AGENT_CODE_STEP)?.undo.find((u) => u.op === "rm-tree");
  return a && a.op === "rm-tree" && a.path.startsWith(`${AGENT_CODE_ROOT}/`) ? a.path : null;
}

export const AGENT_UNIT = "sdrr-agent.service";
export const NET_UNIT = "sdrr-agent-net.service";

/**
 * Both agent processes, like the rack engine (packages/isolation engine.ts):
 * a job is what the kernel kills when the host runs out of memory, never
 * the side that enforces isolation or talks to the broker.
 */
export const AGENT_OOM_SCORE_ADJ = -500;

/**
 * The ROOT agent: nft, the rack engine, containers, scratch, mirrors. As
 * tight as nft and Docker allow (they need root and netlink): no home, no
 * kernel modules/logs/clock, no realtime, no setuid files, native syscalls
 * only. It never talks to the broker (the net unit does).
 */
export const agentUnit = (execStart: string) => `# Generated by sdrr enroll; removed by sdrr remove.
[Unit]
Description=sd-runner-rack agent, root side (isolation rules, rack engine, one fresh sandbox per job)
After=network-online.target ${NFT_UNIT} ${ENGINE_UNIT}
Requires=${NFT_UNIT} ${ENGINE_UNIT}
Wants=network-online.target ${NET_UNIT}

[Service]
ExecStart=${execStart}
Restart=always
RestartSec=10
# Under host memory pressure the kernel kills a job, never the enforcer (as the rack engine).
OOMScoreAdjust=${AGENT_OOM_SCORE_ADJ}
# Root (it manages the rack engine and nft), but it never needs anyone's home.
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
UMask=0077
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectClock=yes
LockPersonality=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
# nft speaks netlink; the self-test's host controls use TCP; docker and the agent socket are unix sockets.
RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6

[Install]
WantedBy=multi-user.target
`;

/**
 * The NET side, as the locked sdrr-agent user: the broker client and the
 * machine key, nothing else. No capabilities at all, a read-only system,
 * no home, no devices, only unix and IP sockets, the @system-service
 * syscall set. Its one writable place is its RuntimeDirectory, the status
 * file's /run/sdrr-status. MemoryDenyWriteExecute is deliberately NOT set:
 * Node's JIT (V8) writes code to memory and then runs it, so the process
 * wouldn't start with it.
 */
export const netUnit = (execStart: string) => `# Generated by sdrr enroll; removed by sdrr remove.
[Unit]
Description=sd-runner-rack agent, network side (broker client; runs as the locked ${NET_USER} user)
After=network-online.target ${AGENT_UNIT}
Wants=network-online.target

[Service]
User=${NET_USER}
Group=${NET_USER}
ExecStart=${execStart}
Restart=always
RestartSec=5
OOMScoreAdjust=${AGENT_OOM_SCORE_ADJ}
RuntimeDirectory=sdrr-status
RuntimeDirectoryMode=0755
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RemoveIPC=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
SystemCallArchitectures=native
SystemCallFilter=@system-service
# A filtered call fails with EPERM instead of killing the process (then it logs why and systemd restarts it).
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
`;

export const agentStep: Step = {
  id: "agent", title: "Install the agent's two services (root side, and the network side as sdrr-agent)",
  async apply(ctx, input, done) {
    const cfg = `${PATHS.configDir}/agent.json`, unit = `/etc/systemd/system/${AGENT_UNIT}`, nunit = `/etc/systemd/system/${NET_UNIT}`;
    // agent.json holds this machine's values only, and needs the identity the broker assigned.
    if (!input.local.machine_id || !input.local.machine_public_key) throw new Error("no machine id yet (the broker registration didn't finish): refusing to install the services");
    // Only the root-owned copy runs, never the checkout (agentCodeStep).
    const dir = installedAgentDir(done);
    if (!dir || !fsx.exists(ctx, `${dir}/packages/agent/src/main.ts`)) throw new Error("the agent's code isn't installed under /opt/sdrr/agent (agent-code step): refusing to install the service");
    // Ownership is checked on the real system (ctx.root is "" in production);
    // a test root has no root-owned node, so there only the path rules apply
    // unless the test injects a filesystem view. The REAL path goes in the
    // unit: a symlink anyone could repoint later is never what root runs.
    const node = nodeBinProblems(input.nodeBin, input.nodeBinFs ?? (ctx.root ? TEST_ROOT_NODE_FS : realNodeBinFs));
    if (!node.real) throw new Error(node.problems.join("; "));
    const local: LocalConfig = { machine_id: input.local.machine_id, machine_public_key: input.local.machine_public_key, slots: input.local.slots, lan: input.local.lan };
    fsx.write(ctx, cfg, `${JSON.stringify(local, null, 2)}\n`, 0o600);
    fsx.write(ctx, unit, agentUnit(`${node.real} ${dir}/packages/agent/src/main.ts`), 0o644);
    fsx.write(ctx, nunit, netUnit(`${node.real} ${dir}/packages/agent/src/net-main.ts`), 0o644);
    await run(ctx, "systemctl", ["daemon-reload"]);
    // Root first: it opens the socket the net side connects to.
    await run(ctx, "systemctl", ["enable", "--now", AGENT_UNIT]);
    await run(ctx, "systemctl", ["enable", "--now", NET_UNIT]);
    // A re-run (new code): enable --now doesn't restart a running service.
    if (done.entries.some((e) => e.step === agentStep.id)) {
      await run(ctx, "systemctl", ["restart", AGENT_UNIT]);
      await run(ctx, "systemctl", ["restart", NET_UNIT]);
    }
    return [
      // Last: the status and socket dirs (after both services are stopped).
      { op: "rm-tree", path: STATUS_DIR }, { op: "rm-tree", path: IPC_SOCKET_DIR },
      { op: "rm", path: cfg }, { op: "cmd", cmd: "systemctl", args: ["daemon-reload"], tolerate: true }, { op: "rm", path: unit }, { op: "rm", path: nunit },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", AGENT_UNIT], tolerate: true },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", NET_UNIT], tolerate: true },
    ];
  },
  async stale(ctx, _input, done) {
    const dir = installedAgentDir(done);
    const unit = fsx.read(ctx, `/etc/systemd/system/${AGENT_UNIT}`)?.toString() ?? "";
    const nunit = fsx.read(ctx, `/etc/systemd/system/${NET_UNIT}`)?.toString() ?? "";
    if (!dir) return null;
    if (!unit.includes(` ${dir}/packages/agent/src/main.ts\n`) || !nunit.includes(` ${dir}/packages/agent/src/net-main.ts\n`)) return `the services don't run the latest copy (${dir})`;
    return null;
  },
};

const SLEEP_TARGETS = ["sleep.target", "suspend.target", "hibernate.target", "hybrid-sleep.target"];

export const hygieneStep: Step = {
  id: "hygiene", title: "Host hygiene: automatic security updates on, sleep off, SSH key-only",
  async apply(ctx) {
    const undo: UndoAction[] = [];
    // Security updates (THREAT-MODEL: an unpatched host can't enforce isolation).
    const auto = "/etc/apt/apt.conf.d/20auto-upgrades";
    const autoText = 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n';
    if (fsx.read(ctx, auto)?.toString() !== autoText) { undo.push(snapshot(ctx, auto)); fsx.write(ctx, auto, autoText, 0o644); }
    // Sleep and suspend off: mask only what isn't masked yet, and unmask only those.
    for (const t of SLEEP_TARGETS) {
      const state = (await ctx.exec.run("systemctl", ["is-enabled", t], { timeoutMs: 30_000 })).stdout.trim();
      if (state !== "masked") {
        await run(ctx, "systemctl", ["mask", t]);
        undo.push({ op: "cmd", cmd: "systemctl", args: ["unmask", t], tolerate: true });
      }
    }
    // SSH key-only, if sshd is installed AND some account has authorized keys
    // (otherwise this would lock the owner out of password logins with no key to use).
    if (fsx.exists(ctx, "/usr/sbin/sshd")) {
      const hasKeys = fsx.list(ctx, "/home").some((u) => (fsx.read(ctx, `/home/${u}/.ssh/authorized_keys`)?.length ?? 0) > 0)
        || (fsx.read(ctx, "/root/.ssh/authorized_keys")?.length ?? 0) > 0;
      const drop = "/etc/ssh/sshd_config.d/90-sdrr.conf";
      if (!hasKeys) ctx.log("sshd is installed but no account has authorized_keys: leaving SSH password login alone (add a key, then re-run enroll to harden it)");
      else if (!fsx.exists(ctx, drop)) {
        fsx.write(ctx, drop, "# sd-runner-rack: key-only SSH. Removed by sdrr remove.\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n", 0o644);
        const t = await ctx.exec.run("sshd", ["-t"], { timeoutMs: 30_000 });
        if (t.code !== 0) { fsx.rm(ctx, drop); throw new Error(`sshd -t rejected the key-only config: ${t.stderr.trim()}`); }
        await ctx.exec.run("systemctl", ["reload", "ssh"], { timeoutMs: 30_000 });
        undo.push({ op: "cmd", cmd: "systemctl", args: ["reload", "ssh"], tolerate: true }, { op: "rm", path: drop });
      }
    }
    return undo;
  },
};

/** The install plan, in order. The agent unit is last: nothing runs before everything else is in place. */
export const INSTALL_STEPS: readonly Step[] = [userStep, dirsStep, dockerRepoStep, packagesStep, runtimeStep, sysctlStep, nftStep, engineStep, probeStep, hygieneStep, agentCodeStep, agentStep];
