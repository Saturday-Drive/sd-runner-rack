/**
 * The ROOT agent's entry point (ExecStart of sdrr-agent.service).
 *
 * Root does what needs root: nft, the rack engine, job and self-test
 * containers, scratch, the mirrors and their watchdog. It never talks to
 * the broker and never holds the machine key: the net process
 * (sdrr-agent-net, net-main.ts, the locked sdrr-agent user) does, and root
 * reaches it only through the agent socket (ipc.ts NetLink): /jit,
 * heartbeats, log uploads and the status file all go that way. No net
 * process connected = no JIT config = no job (fail closed).
 *
 * buildAgent wires the real dependencies from the loaded config (agent.json
 * + the installed rack.json); main() refuses to run unless it's root, checks
 * the sdrr-agent account is the locked system user it must be, opens the
 * socket, installs the signal cleanup and runs.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { printable } from "@sdrr/isolation";
import { DEFAULT_NETWORK, mirrorCatalog } from "@sdrr/mirrors";
import { IPC_SOCKET, MIN_RAM_GIB, NET_USER, PATHS, flavorRamProblem, imagesFor, rackLabelFor, slotsFor, type AgentStatus, type AgentVersions, type HeartbeatRequest, type HeartbeatResponse, type JitResponse } from "@sdrr/shared";
import { accountProblems, groupEntry } from "./account.ts";
import { Agent, type AgentDeps } from "./agent.ts";
import { checkRules } from "./checks.ts";
import type { JobConfig } from "./job.ts";
import { loadAgentConfig, rulesetSpec, type LoadedConfig } from "./config.ts";
import { NetLink } from "./ipc.ts";
import { AGENT_CODE_DIR, agentVersionAt, versionsOf } from "./version.ts";
import { Docker } from "./docker.ts";
import { collectHostFacts, hostControlPorts, jobLimits } from "./hostfacts.ts";
import { ImageManager } from "./images.ts";
import { decideForwardDropAt } from "./forward.ts";
import type { Manifest } from "./install/manifest.ts";
import { MirrorManager, mirrorOptions, realMirrorFiles } from "./mirrors.ts";
import { MirrorLock, mirrorsLockPath, realLockFs } from "./mirror-lock.ts";

/** The agent waits briefly for the mirrors lock (an isolate --test start); a purge just makes this preflight fail (#27). */
export const AGENT_MIRRORS_LOCK_WAIT_MS = 10_000;
import { installSignalCleanup, newRegistry } from "./registry.ts";
import { realScratchDeps } from "./scratch.ts";
import { defaultPaths, freeBytes, isPaused, type AgentPaths } from "./state.ts";
import { logSink, realExec, type Exec } from "./sys.ts";

/** A promise-chain mutex: one preflight (nft load + self-test) at a time. */
export function mutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * How many slot loops run: slotsFor() from the shared contract, the same
 * function the broker refuses /jit with (slot >= slotsFor(facts)). RAM is
 * measured the way `sdrr doctor` reports it at enrollment (MemTotal, GiB,
 * one decimal), so both sides see the same number. agent.json's `slots`
 * doesn't decide anything; a different value is only logged.
 */
export function slotCount(memTotalGib: number, configured: number, log: (m: string) => void): number {
  const ram_gib = Math.round(memTotalGib * 10) / 10;
  const n = slotsFor({ ram_gib });
  if (n === 0) {
    log(`this machine has ${ram_gib} GiB, below the rack's ${MIN_RAM_GIB} GiB minimum: no job slots, it takes no jobs (add memory, then ./setup.sh remove and ./setup.sh)`);
    return 0;
  }
  if (configured !== n) log(`agent.json says ${configured} slot(s); the rack contract gives this machine (${ram_gib} GiB) ${n}: running ${n}`);
  return n;
}

/** Root's only way to the broker and the status file: the net process, over the agent socket (ipc.ts NetLink). */
export interface NetSide {
  jit(slot: number): Promise<JitResponse>;
  heartbeat(r: HeartbeatRequest): Promise<HeartbeatResponse>;
  /** Upload one spool entry by file name. */
  logs(entry: string): Promise<void>;
  status(s: AgentStatus): Promise<void>;
}

export interface BuildOptions {
  net: NetSide;
  /** What this machine runs (version.ts versionsOf). */
  versions: AgentVersions;
  exec?: Exec; log?: (m: string) => void; memTotalGib?: number; cpuCount?: number; readManifest?: (p: string) => Manifest | null;
  /** The sdrr-agent group, for the spool entries it may read (null: root-only, tests). */
  spoolGroup?: number | null;
}

export function buildAgent(loaded: LoadedConfig, paths: AgentPaths, o: BuildOptions): Agent {
  const c = loaded.config;
  const machineId = loaded.local.machine_id;
  if (!machineId) throw new Error("agent.json has no machine_id: this machine isn't registered with the broker (run ./setup.sh)");
  const exec = o.exec ?? realExec;
  const log = o.log ?? ((m: string) => logSink.write(`${printable(m, 2000)}\n`));
  const docker = new Docker(exec);
  const net = o.net;
  const memTotalGib = o.memTotalGib ?? totalmem() / 2 ** 30;
  // RAM as `sdrr doctor` reported it at enrollment (MemTotal GiB, one decimal).
  const ramGib = Math.round(memTotalGib * 10) / 10;
  const images = new ImageManager(docker, log);
  // A flavor below its RAM floor (wp-e2e: the 8 GB class) is never pulled,
  // so it is never ready and never reported in the heartbeat's flavors.
  const wanted = imagesFor(c.images, ramGib);
  for (const f of Object.keys(c.images)) if (!(f in wanted)) log(`image ${f}: not pulled here: ${flavorRamProblem(f, ramGib)}`);
  images.want(wanted);
  // Starts on the fail-closed side (drop); every preflight re-decides it
  // (job.ts, deps.forwardDrop below: the manifest AND the host's firewall).
  const spec = rulesetSpec(c, true);
  const gatewayIp = c.network.job_subnet.replace(/\.\d+\/\d+$/, ".1");
  const slots = slotCount(memTotalGib, c.slots, log);
  // No slot (below the RAM floor): no slot loop runs, so no /jit. The limits
  // are still sized for one slot so the self-test gets real values, never Infinity.
  const limits = { ...jobLimits(c.limits, Math.max(1, slots), memTotalGib, o.cpuCount ?? cpus().length), pids: c.limits.pids };
  const config: JobConfig = {
    runtime: c.runtime, runnerDeadline: c.runner_deadline, probeNode: c.probe_node, dnsIp: c.network.dns_cache_ip,
    mirrors: spec.mirrors, resolvers: spec.resolvers, limits, diskFloorBytes: c.disk_floor_gib * 2 ** 30,
    jobMaxMs: c.job_max_hours * 3_600_000, spec, rackLabel: rackLabelFor(ramGib), ramGib,
  };
  // The quota watchdog restarts a mirror only with the rules loaded as the
  // last preflight applied them (config.spec, which every preflight updates).
  const rulesOk = () => checkRules(exec, config.spec);
  // The published rack always uses the default sdrr-svc plan (config/publish-rack.ts refuses another).
  const mirrors = new MirrorManager({ exec, docker, log, options: mirrorOptions(c.runtime, memTotalGib, paths.stateDir), dockerDataDir: PATHS.dockerDataDir, rulesOk, net: DEFAULT_NETWORK, files: realMirrorFiles,
    lock: new MirrorLock({ fs: realLockFs, path: mirrorsLockPath(paths.runDir), what: "the agent", log }), lockWaitMs: AGENT_MIRRORS_LOCK_WAIT_MS }, mirrorCatalog(DEFAULT_NETWORK));
  const deps: AgentDeps = {
    mirrors, jobEnv: () => mirrors.jobEnv(), ensureMirrors: () => mirrors.ensure(),
    exec, docker, registry: newRegistry(), images,
    broker: { jit: (slot) => net.jit(slot) },
    scratch: { ...realScratchDeps(log), root: paths.scratchRoot },
    paths: { rulesFile: paths.rulesFile, spoolDir: paths.spoolDir, probeDir: paths.probeDir, engineConfig: paths.engineConfig },
    host: () => collectHostFacts(exec, gatewayIp, c.lan, { wan4: c.network.wan4 }),
    controls: (ip, ports) => hostControlPorts(ip, ports),
    freeBytes, fsType: (p) => statfsSync(p).type, isPaused: () => isPaused(paths), now: Date.now, newId: () => randomBytes(5).toString("hex"), log,
    preflightLock: mutex(),
    forwardDrop: () => decideForwardDropAt(exec, paths.manifestFile, o.readManifest),
    spoolGroup: o.spoolGroup ?? null,
    heartbeat: (r) => net.heartbeat(r), uploadEntry: (entry) => net.logs(entry),
    // The net process writes the status file (it owns /run/sdrr-status).
    // Best effort and never awaited: a slot never waits on the status file.
    writeStatus: (s) => { void net.status(s).catch(() => undefined); },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  return new Agent(deps, {
    machineId, slots, runnerVersion: c.runner_version, versions: o.versions, config,
  });
}

/** The sdrr-agent group id, after checking the account is the locked system user (account.ts). Throws otherwise: the agent doesn't start. */
export function netGroup(read: (p: string) => string | null = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } }): number {
  const passwd = read("/etc/passwd") ?? "", group = read("/etc/group") ?? "";
  const problems = accountProblems({ passwd, group, shadow: read("/etc/shadow") });
  if (problems.length) throw new Error(`the ${NET_USER} account isn't the locked system user the net process must run as: ${problems.join("; ")}. Re-run ./setup.sh`);
  return groupEntry(group, NET_USER)!.gid;
}

export async function main(paths = defaultPaths()): Promise<number> {
  if (process.getuid?.() !== 0) { process.stderr.write("sdrr-agent must run as root (it's started by sdrr-agent.service)\n"); return 1; }
  const loaded = await loadAgentConfig();
  const { machine_id: machineId, machine_public_key: publicKey } = loaded.local;
  if (!machineId || !publicKey) throw new Error("agent.json has no machine id or public key: this machine isn't registered (run ./setup.sh)");
  const gid = netGroup();
  const log = (m: string) => logSink.write(`${printable(m, 2000)}\n`);
  const link = new NetLink({ socketPath: IPC_SOCKET, machineId, publicKey, gid, log });
  await link.listen();
  const versions = versionsOf(agentVersionAt(AGENT_CODE_DIR), loaded.rack);
  log(`sdrr-agent ${versions.agent} (${versions.commit?.slice(0, 12) ?? "no commit"}), rack config version ${versions.rack_config_version} (${versions.rack_config_hash.slice(0, 12)})`);
  const agent = buildAgent(loaded, paths, { net: link, versions, spoolGroup: gid, log });
  installSignalCleanup(agent.d.registry, agent.d.docker, agent.d.log);
  await agent.run();
  return 0;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`sdrr-agent: ${printable(String((e as Error).message ?? e), 2000)}\n`); process.exitCode = 1; });
}
