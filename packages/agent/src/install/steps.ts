/**
 * The install steps of `sdrr enroll` (docs/INSTALL.md "What sdrr enroll
 * installs"), in order. Each step changes the system and returns the undo
 * actions for exactly what it changed (manifest.ts); what was already there
 * (an owner's Docker repo, a package they installed, a sysctl they set) is
 * left alone and never removed.
 */

import { RACK_RUNTIMES, daemonConfigProblems, engineInfoProblems, generateRuleset, networkCreateArgs, networkProblems, rackDaemonConfig, rackEngineUnit, rackNetworks, ENGINE_CONFIG_FILE, ENGINE_UNIT, NEEDS_KVM, type RackRuntime, type RulesetSpec } from "@sdrr/isolation";
import { PATHS } from "@sdrr/shared";
import { Docker } from "../docker.ts";
import { STATUS_DIR } from "../state.ts";
import { at, downloadVerified, fsx, pins, type InstallCtx } from "./ctx.ts";
import { IP_FORWARD_KEY, StepFailed, enrollTurnedOnForwarding, type Manifest, type UndoAction } from "./manifest.ts";
import { HOST_PACKAGES, RUNTIME_ROOT, gvisorDir, kataDir } from "./pins.ts";

export interface InstallInput {
  runtime: RackRuntime;
  spec: RulesetSpec;
  /** agent.json content (validated by the caller). */
  agentConfigJson: string;
  /** Pinned image refs to pre-pull on the rack engine. */
  images: string[];
  /** Where the probe files come from (the installed @sdrr/isolation probe dir). */
  probeSource: string;
  /** The agent's entry point for the systemd unit. */
  agentExecStart: string;
}

export interface Step {
  id: string;
  title: string;
  /** `done` is the manifest so far (the steps already recorded, on this run or an earlier one). */
  apply(ctx: InstallCtx, input: InstallInput, done: Manifest): Promise<UndoAction[]>;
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

export const dirsStep: Step = {
  id: "dirs", title: "Create the rack's root-only directories",
  async apply(ctx) {
    // These paths carry sdrr's name and belong to it alone, so remove always
    // takes them back (the config dir exists already: the manifest lives there).
    for (const d of [PATHS.configDir, `${PATHS.configDir}/docker`, `${PATHS.configDir}/docker-cli`, PATHS.stateDir, PATHS.scratchDir, PATHS.logSpoolDir, "/opt/sdrr"]) {
      fsx.mkdir(ctx, d, 0o700);
    }
    // Undo runs last-first: the state and runtime trees, then the config dir (manifest included).
    return [{ op: "rm-tree", path: PATHS.configDir }, { op: "rm-tree", path: "/opt/sdrr" }, { op: "rm-tree", path: PATHS.stateDir }];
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
    const want = [...pins(ctx).docker.packages, ...HOST_PACKAGES, ...(NEEDS_KVM.has(input.runtime) ? ["zstd"] : [])];
    const missing: string[] = [];
    for (const p of want) if (!(await installed(ctx, p))) missing.push(p);
    if (!missing.length) return [];
    await run(ctx, "apt-get", ["install", "-y", "--no-install-recommends", ...missing], 1_800_000);
    const undo: UndoAction[] = [{ op: "apt-purge", packages: missing }];
    // A Docker we just installed brings the system docker.service: the rack uses its own engine.
    if (missing.includes("docker-ce")) await run(ctx, "systemctl", ["disable", "--now", "docker.service", "docker.socket"]);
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
    // get the foreign-forward drop; "1" = the owner already forwarded.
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

[Install]
WantedBy=multi-user.target
`;

export const nftStep: Step = {
  id: "nft", title: "Load the isolation rules, at boot too (before the rack engine)",
  async apply(ctx, input, done) {
    const rules = `${PATHS.configDir}/sdrr.nft`, unit = `/etc/systemd/system/${NFT_UNIT}`;
    // The foreign-forward drop follows what the sysctl step recorded, never
    // the caller's spec: only the manifest knows the value before enroll.
    fsx.write(ctx, rules, generateRuleset({ ...input.spec, dropForeignForward: enrollTurnedOnForwarding(done) }), 0o600);
    fsx.write(ctx, unit, nftUnit(rules), 0o644);
    // Undo runs last-first: disable (ExecStop deletes the tables), remove the unit, reload, remove the rules.
    const undo: UndoAction[] = [
      { op: "rm", path: rules }, { op: "cmd", cmd: "systemctl", args: ["daemon-reload"], tolerate: true }, { op: "rm", path: unit },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", NFT_UNIT], tolerate: true },
    ];
    await run(ctx, "systemctl", ["daemon-reload"]);
    await run(ctx, "systemctl", ["enable", "--now", NFT_UNIT]);
    return undo;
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

export const AGENT_UNIT = "sdrr-agent.service";
export const agentUnit = (execStart: string) => `# Generated by sdrr enroll; removed by sdrr remove.
[Unit]
Description=sd-runner-rack agent (one JIT runner per job, fresh sandbox each time)
After=network-online.target ${NFT_UNIT} ${ENGINE_UNIT}
Requires=${NFT_UNIT} ${ENGINE_UNIT}
Wants=network-online.target

[Service]
ExecStart=${execStart}
Restart=always
RestartSec=10
# Root (it manages the rack engine and nft), but it never needs anyone's home.
ProtectHome=yes
PrivateTmp=yes
NoNewPrivileges=yes
UMask=0077

[Install]
WantedBy=multi-user.target
`;

export const agentStep: Step = {
  id: "agent", title: "Install the sdrr-agent service",
  async apply(ctx, input) {
    const cfg = `${PATHS.configDir}/agent.json`, unit = `/etc/systemd/system/${AGENT_UNIT}`;
    fsx.write(ctx, cfg, input.agentConfigJson, 0o600);
    fsx.write(ctx, unit, agentUnit(input.agentExecStart), 0o644);
    await run(ctx, "systemctl", ["daemon-reload"]);
    await run(ctx, "systemctl", ["enable", "--now", AGENT_UNIT]);
    return [
      // Last: the status dir the agent made (after the agent is stopped).
      { op: "rm-tree", path: STATUS_DIR },
      { op: "rm", path: cfg }, { op: "cmd", cmd: "systemctl", args: ["daemon-reload"], tolerate: true }, { op: "rm", path: unit },
      { op: "cmd", cmd: "systemctl", args: ["disable", "--now", AGENT_UNIT], tolerate: true },
    ];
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
export const INSTALL_STEPS: readonly Step[] = [dirsStep, dockerRepoStep, packagesStep, runtimeStep, sysctlStep, nftStep, engineStep, probeStep, hygieneStep, agentStep];
