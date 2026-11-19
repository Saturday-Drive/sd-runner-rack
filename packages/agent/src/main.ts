/**
 * The sdrr-agent service entry point (ExecStart of sdrr-agent.service).
 *
 * buildAgent wires the real dependencies from the config and the machine
 * key; main() refuses to run unless it's root (it manages the rack engine
 * and nftables), loads both files, installs the signal cleanup and runs.
 */

import { randomBytes } from "node:crypto";
import { statfsSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { printable } from "@sdrr/isolation";
import { mirrorCatalog } from "@sdrr/mirrors";
import { PATHS, slotsFor } from "@sdrr/shared";
import { Agent, type AgentDeps } from "./agent.ts";
import { checkRules } from "./checks.ts";
import type { JobConfig } from "./job.ts";
import { BrokerClient, type FetchLike } from "./broker.ts";
import { loadAgentConfig, loadMachineKey, rulesetSpec, type AgentConfig, type MachineKey } from "./config.ts";
import { Docker } from "./docker.ts";
import { collectHostFacts, hostControlPorts, jobLimits } from "./hostfacts.ts";
import { ImageManager } from "./images.ts";
import { decideForwardDropAt } from "./forward.ts";
import type { Manifest } from "./install/manifest.ts";
import { MirrorManager, mirrorOptions } from "./mirrors.ts";
import { installSignalCleanup, newRegistry } from "./registry.ts";
import { realScratchDeps } from "./scratch.ts";
import { defaultPaths, freeBytes, isPaused, writeStatus, type AgentPaths } from "./state.ts";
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
  if (configured !== n) log(`agent.json says ${configured} slot(s); the rack contract gives this machine (${ram_gib} GiB) ${n}: running ${n}`);
  return n;
}

export function buildAgent(c: AgentConfig, key: MachineKey, paths: AgentPaths,
  o: { exec?: Exec; fetch?: FetchLike; log?: (m: string) => void; memTotalGib?: number; cpuCount?: number; readManifest?: (p: string) => Manifest | null } = {}): Agent {
  const exec = o.exec ?? realExec;
  const log = o.log ?? ((m: string) => logSink.write(`${printable(m, 2000)}\n`));
  const docker = new Docker(exec);
  const broker = new BrokerClient({ baseUrl: c.broker_url, fetch: o.fetch, identity: { machineId: key.machine_id, privateKey: key.private_key } });
  const images = new ImageManager(docker, log);
  images.want(c.images);
  // Starts on the fail-closed side (drop); every preflight re-decides it
  // (job.ts, deps.forwardDrop below: the manifest AND the host's firewall).
  const spec = rulesetSpec(c, true);
  const gatewayIp = c.network.job_subnet.replace(/\.\d+\/\d+$/, ".1");
  const memTotalGib = o.memTotalGib ?? totalmem() / 2 ** 30;
  const slots = slotCount(memTotalGib, c.slots, log);
  const limits = { ...jobLimits(c.limits, slots, memTotalGib, o.cpuCount ?? cpus().length), pids: c.limits.pids };
  const config: JobConfig = {
    runtime: c.runtime, runnerDeadline: c.runner_deadline, probeNode: c.probe_node, dnsIp: c.network.dns_cache_ip,
    mirrors: spec.mirrors, resolvers: spec.resolvers, limits, diskFloorBytes: c.disk_floor_gib * 2 ** 30,
    jobMaxMs: c.job_max_hours * 3_600_000, spec,
  };
  // The quota watchdog restarts a mirror only with the rules loaded as the
  // last preflight applied them (config.spec, which every preflight updates).
  const rulesOk = () => checkRules(exec, config.spec);
  const mirrors = new MirrorManager({ exec, docker, log, options: mirrorOptions(c.runtime), dockerDataDir: PATHS.dockerDataDir, rulesOk }, mirrorCatalog());
  const deps: AgentDeps = {
    mirrors, jobEnv: () => mirrors.jobEnv(),
    exec, docker, registry: newRegistry(), images,
    broker: { jit: (slot) => broker.jit(slot) },
    scratch: { ...realScratchDeps(log), root: paths.scratchRoot },
    paths: { rulesFile: paths.rulesFile, spoolDir: paths.spoolDir, probeDir: paths.probeDir, engineConfig: paths.engineConfig },
    host: () => collectHostFacts(exec, gatewayIp, c.lan, { wan4: c.network.wan4 }),
    controls: (ip, ports) => hostControlPorts(ip, ports),
    freeBytes, fsType: (p) => statfsSync(p).type, isPaused: () => isPaused(paths), now: Date.now, newId: () => randomBytes(5).toString("hex"), log,
    preflightLock: mutex(),
    forwardDrop: () => decideForwardDropAt(exec, paths.manifestFile, o.readManifest),
    heartbeat: (r) => broker.heartbeat(r), logs: (r) => broker.logs(r),
    writeStatus: (s) => writeStatus(paths.statusFile, s),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  return new Agent(deps, {
    machineId: key.machine_id, slots, runnerVersion: c.runner_version, config,
  });
}

export async function main(paths = defaultPaths()): Promise<number> {
  if (process.getuid?.() !== 0) { process.stderr.write("sdrr-agent must run as root (it's started by sdrr-agent.service)\n"); return 1; }
  const agent = buildAgent(loadAgentConfig(), loadMachineKey(), paths);
  installSignalCleanup(agent.d.registry, agent.d.docker, agent.d.log);
  await agent.run();
  return 0;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`sdrr-agent: ${printable(String((e as Error).message ?? e), 2000)}\n`); process.exitCode = 1; });
}
