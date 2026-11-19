/**
 * The agent's fail-closed checks (docs/NETWORK-ISOLATION.md "Fail closed"):
 * before EVERY job, the rules are re-applied and verified, and the quick
 * discovery self-test runs inside a real job container. If anything fails,
 * the agent doesn't ask for a job and reports the machine unhealthy.
 *
 *   ensureRules   write the generated ruleset (0600), `nft -f` it (one atomic
 *                 transaction), then list both tables and verify them
 *   checkRules    list + verify only
 *   checkEngine   the rack engine as configured AND as running: daemon.json
 *                 (as on disk), `docker info` (the rack runtime registered
 *                 and the default, never runc) and both rack networks
 *   runSelftest   one probe container on sdrr0 under the rack runtime, the
 *                 gate from @sdrr/isolation on its result
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_USER } from "@sdrr/shared";
import {
  LIST_COMMANDS, PROBE_DIR, daemonConfigProblems, engineInfoProblems, networkProblems, rackNetworks, PROBE_MOUNT, buildSelftestInput, containerArgsProblems, generateRuleset, jobContainerArgs,
  selftestProblems, verifyLoaded, type HostFacts, type Mirror, type RackRuntime, type RulesetSpec,
} from "@sdrr/isolation";
import type { Docker } from "./docker.ts";
import { makeScratch, readScratchJson, type ScratchDeps } from "./scratch.ts";
import type { Exec } from "./sys.ts";
import { removeJob, type Registry } from "./registry.ts";

export interface CheckResult { ok: boolean; problems: string[] }

export async function checkRules(exec: Exec, spec: RulesetSpec): Promise<CheckResult> {
  const lists: string[] = [];
  for (const cmd of LIST_COMMANDS) {
    const r = await exec.run(cmd[0]!, cmd.slice(1), { timeoutMs: 15_000 });
    if (r.code !== 0) return { ok: false, problems: [`\`${cmd.join(" ")}\` failed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`] };
    lists.push(r.stdout);
  }
  const problems = verifyLoaded({ inet: lists[0] ?? "", bridge: lists[1] ?? "" }, spec);
  return { ok: problems.length === 0, problems };
}

/** Re-apply the rules from the spec and verify what's loaded. */
export async function ensureRules(exec: Exec, spec: RulesetSpec, rulesFile: string): Promise<CheckResult> {
  let text: string;
  try { text = generateRuleset(spec); } catch (e) { return { ok: false, problems: [String((e as Error).message)] }; }
  try {
    writeFileSync(rulesFile, text, { mode: 0o600 });
  } catch (e) {
    return { ok: false, problems: [`couldn't write ${rulesFile}: ${(e as NodeJS.ErrnoException).code ?? e}`] };
  }
  const r = await exec.run("nft", ["-f", rulesFile], { timeoutMs: 30_000 });
  if (r.code !== 0) return { ok: false, problems: [`nft -f failed: ${(r.stderr || r.stdout).trim().split("\n").slice(0, 3).join(" | ")}`] };
  return checkRules(exec, spec);
}

/** The rack engine's config file, the running engine and its two networks. Fail closed on anything odd. */
export async function checkEngine(docker: Docker, configFile: string, runtime: RackRuntime, spec: RulesetSpec,
  read: (p: string) => string = (p) => readFileSync(p, "utf8")): Promise<CheckResult> {
  const problems: string[] = [];
  let cfg: unknown = null;
  try { cfg = JSON.parse(read(configFile)); } catch (e) { problems.push(`can't read ${configFile}: ${String((e as Error).message ?? e).split("\n")[0]}`); }
  if (cfg !== null) problems.push(...daemonConfigProblems(cfg as Record<string, unknown>, runtime).map((p) => `daemon.json: ${p}`));
  try {
    problems.push(...engineInfoProblems(await docker.info(), runtime));
  } catch (e) {
    problems.push(`docker info failed: ${String((e as Error).message ?? e).split("\n")[0]}`);
  }
  for (const n of rackNetworks(spec.jobSubnet, spec.svcSubnet)) {
    const info = await docker.networkInspect(n.name);
    if (!info) problems.push(`network ${n.name} is missing`);
    else problems.push(...networkProblems(info, n));
  }
  return { ok: problems.length === 0, problems };
}

export interface SelftestDeps {
  docker: Docker;
  registry: Registry;
  scratch: ScratchDeps & { root: string };
  /** Host controls (touch the network; injected). */
  controls: (ip: string, ports?: readonly number[]) => Promise<number[]>;
  newId: () => string;
}

export interface SelftestOptions {
  mode: "quick" | "full";
  runtime: RackRuntime;
  image: string;
  probeNode: string;
  dnsIp: string;
  host: HostFacts;
  mirrors: Mirror[];
  resolvers: string[];
  limits: { memory: string; cpus: string; pids: number };
  probeDir?: string;
}

const RUNNER = (() => { const [u, g] = RUNNER_USER.split(":").map(Number); return { uid: u!, gid: g! }; })();
/** Where the probe's input/output live inside the container (the job's own scratch /tmp). */
const IO_DIR = "/tmp/sdrr-selftest";

/**
 * Run the discovery self-test in a real job container and gate its result.
 * Fail closed: a container that can't start, times out, crashes or writes
 * no result is a failed self-test.
 */
export async function runSelftest(d: SelftestDeps, o: SelftestOptions): Promise<CheckResult & { output: unknown }> {
  const id = `st-${d.newId()}`;
  const name = `sdrr-job-${id}`;
  // G8: its own name, and every live job's, must not resolve inside the sandbox.
  const input = await buildSelftestInput(o.mode, o.host, o.mirrors, o.resolvers, d.controls, [name, ...d.registry.containers]);
  let scratch: string | null = null;
  let gone = false;
  d.registry.containers.add(name);
  try {
    // Inside the try (S3): a scratch that can't be made is a failed self-test, not a crash.
    const dir = makeScratch(d.scratch.root, id, RUNNER, d.scratch);
    scratch = dir;
    d.registry.scratch.add(dir);
    mkdirSync(join(dir, "tmp", "sdrr-selftest"), { mode: 0o700 });
    d.scratch.chown?.(join(dir, "tmp", "sdrr-selftest"), RUNNER.uid, RUNNER.gid);
    writeFileSync(join(dir, "tmp", "sdrr-selftest", "input.json"), JSON.stringify(input), { mode: 0o644 });
    const probeDir = o.probeDir ?? PROBE_DIR;
    const args = jobContainerArgs({
      name, runtime: o.runtime, image: o.image, scratchRoot: d.scratch.root,
      memory: o.limits.memory, cpus: o.limits.cpus, pidsLimit: o.limits.pids, dnsIp: o.dnsIp, probeDir,
      cmd: [o.probeNode, `${PROBE_MOUNT}/selftest.ts`, `${IO_DIR}/input.json`, `${IO_DIR}/output.json`],
    });
    const argProblems = containerArgsProblems(args, { scratchRoot: d.scratch.root, dnsIp: o.dnsIp, probeDir });
    if (argProblems.length) return { ok: false, problems: argProblems.map((p) => `container args: ${p}`), output: null };
    await d.docker.run(args);
    const code = await d.docker.wait(name, o.mode === "full" ? 900_000 : 180_000);
    if (code === "timeout") return { ok: false, problems: ["self-test timed out"], output: null };
    // Read its output only once the container is verifiably gone (S2), and
    // through the safe path checks anyway.
    gone = await d.docker.remove(name);
    if (!gone) return { ok: false, problems: [`self-test container ${name} couldn't be removed`], output: null };
    const output = readScratchJson(dir, "tmp/sdrr-selftest/output.json", d.scratch.log);
    const problems = selftestProblems(output, input);
    if (code !== 0 && !problems.length) problems.push(`probe exited ${code}`);
    return { ok: problems.length === 0, problems, output };
  } catch (e) {
    return { ok: false, problems: [`self-test couldn't run: ${String((e as Error).message ?? e)}`], output: null };
  } finally {
    // Nothing of the probe run survives (rule 1); the scratch goes only once the
    // container is verifiably gone (S2), else it's stuck and blocks jobs.
    await removeJob(d.registry, d.docker, name, scratch, d.scratch.log, gone);
  }
}
