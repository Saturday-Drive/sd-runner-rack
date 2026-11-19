/**
 * The commands that act on this machine, wired to @sdrr/agent:
 *
 *   enroll          doctor -> the install plan -> the person confirms at the
 *                   terminal -> install -> isolate --test -> machine key ->
 *                   GitHub device flow -> pending at the broker -> agent
 *   status          the world-readable status file (no root needed)
 *   pause, resume   the root-only pause flag
 *   remove          revoke at the broker, then undo the install manifest
 *   isolate --test  rules check + the FULL discovery self-test
 *   cache purge     wipe and restart every mirror (only with the rules loaded)
 *
 * Everything that touches the system goes through sys.machine (machine.ts),
 * so tests run each command against fakes. Errors are thrown and mapped to
 * exit codes by main.ts: GuardRefused / EnrollRefused -> 3, UsageError -> 2,
 * anything else -> 1.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ADMIN_TEAM, type AgentStatus } from "@sdrr/shared";
import { printable, type RulesetSpec } from "@sdrr/isolation";
import {
  BrokerClient, CONFIG_FILE, Docker, EnrollRefused, KEY_PATH, cachePurge, checkRules, defaultPaths, enroll, enrollHostProblems,
  isolateTest, jobLimits, loadAgentConfig, loadManifest, loadMachineKey, newRegistry, pauseMachine, realEnrollProbes, removeMachine,
  mirrorOptions, resumeMachine, rulesetSpec, rulesetSpecNow, runSelftest, status, type AgentConfig, type CheckResult, type EnrollDeps, type InstallCtx,
  type InstallInput,
} from "@sdrr/agent";
import { mirrorCatalog } from "@sdrr/mirrors";
import { runDoctor } from "./doctor/index.ts";
import { GuardRefused, UsageError, parseFlags } from "./flags.ts";
import { buildAgentConfig } from "./rack.ts";
import type { Machine } from "./machine.ts";
import type { Sys } from "./sys.ts";

export interface Out { out: (s: string) => void; err: (s: string) => void }

const EXIT_OK = 0, EXIT_PROBLEM = 1;

/** The manifest path as the install sees it (relative to the machine root). */
const MANIFEST = defaultPaths().manifestFile;

/** A system path under the machine's root ("" on a real machine). */
const at = (m: Machine, p: string) => (m.root ? join(m.root, p) : p);

const ctxOf = (m: Machine): InstallCtx => ({ exec: m.exec, root: m.root, log: m.log, now: m.now, ...(m.pins ? { pins: m.pins } : {}) });

const safe = (s: unknown, max = 300) => printable(String(s), max);

/** Commands that change the machine need root. Refused (exit 3) before anything is read or changed. */
function requireRoot(m: Machine, cmd: string): void {
  if (m.uid() !== 0) throw new GuardRefused(`sdrr ${cmd} changes this machine's rack setup: run it as root (sudo npx sdrr ${cmd})`);
}

/** agent.json, or a clear "not enrolled" problem. */
function enrolledConfig(m: Machine): AgentConfig {
  const path = at(m, CONFIG_FILE);
  if (!existsSync(path)) throw new Error(`this machine isn't enrolled (no ${CONFIG_FILE}): run sudo npx sdrr enroll first`);
  return loadAgentConfig(path);
}

/** The FULL discovery self-test in a real job container on the rack engine (checks.runSelftest). */
async function fullSelftest(m: Machine, c: AgentConfig, spec: RulesetSpec): Promise<CheckResult> {
  const limits = { ...jobLimits(c.limits, c.slots, m.memTotalGib, m.cpuCount), pids: c.limits.pids };
  const r = await runSelftest(
    { docker: new Docker(m.exec), registry: newRegistry(), scratch: { root: m.paths.scratchRoot, chown: m.chown, log: m.log },
      controls: m.controls, newId: () => randomBytes(5).toString("hex") },
    { mode: "full", runtime: c.runtime, image: c.images.base, probeNode: c.probe_node, dnsIp: c.network.dns_cache_ip,
      host: await m.hostFacts(c), mirrors: spec.mirrors, resolvers: spec.resolvers, limits, probeDir: m.paths.probeDir },
  );
  return { ok: r.ok, problems: r.problems };
}

/**
 * `isolate --test`: the loaded rules verified (never re-applied: this only
 * tests), then the full self-test. The spec is the agent's: rulesetSpecNow
 * decides the foreign-forward drop exactly as the nft step and every agent
 * preflight do (install manifest + the host's firewall now, fail closed).
 * If the answer changed since the agent last loaded the rules (e.g. the
 * system Docker was just removed), this FAILS until the agent's next
 * preflight re-applies them, which is the truth: until then the host routes.
 */
async function isolation(m: Machine, c: AgentConfig): Promise<CheckResult> {
  const { spec, forward } = await rulesetSpecNow(c, m.exec, at(m, MANIFEST));
  const r = await isolateTest(() => checkRules(m.exec, spec), () => fullSelftest(m, c, spec));
  // Say which way the drop was decided when the rules don't match: that's the first thing to look at.
  return r.ok ? r : { ok: false, problems: [...r.problems, `(foreign forwarding expected ${forward.drop ? "dropped" : "left alone"}: ${forward.reason})`] };
}

function helpOnly(f: Record<string, string | true>, io: Out, help: string): boolean {
  if (f.help) io.out(help);
  return Boolean(f.help);
}

// ---------------------------------------------------------------- enroll

export async function enrollCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  // There is deliberately no --yes: a person confirms at the terminal (THREAT-MODEL rule 6).
  if (rest.some((a) => /^(--yes|-y|--assume-yes|--non-interactive)$/.test(a))) {
    throw new UsageError(`there is no ${safe(rest.find((a) => a.startsWith("-")))}: a person confirms enrollment at the terminal (THREAT-MODEL rule 6)`);
  }
  const f = parseFlags(rest, ["help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;

  // Rule 6 first, before even doctor runs. enroll() checks it again itself, not injectable.
  const early = enrollHostProblems(m.enrollProbes ?? realEnrollProbes());
  if (early.length) throw new EnrollRefused(`refused:\n  - ${early.join("\n  - ")}`);

  const report = await runDoctor(sys, { bench: false });
  const built = buildAgentConfig(m.rackSettings(), report.facts);
  if (!built.ok) { io.err(`sdrr enroll: ${safe(built.error, 500)}\nNothing was changed.\n`); return EXIT_PROBLEM; }
  const c = built.value;
  const input: InstallInput = {
    // The nft step replaces dropForeignForward with forward.ts's decision (true here is only the fail-closed placeholder).
    runtime: c.runtime, spec: rulesetSpec(c, true), agentConfigJson: `${JSON.stringify(c, null, 2)}\n`,
    images: Object.values(c.images).filter((x): x is string => typeof x === "string"),
    probeSource: m.probeSource, agentSource: m.agentSource, nodeBin: m.nodeBin,
  };
  const deps: EnrollDeps = {
    ctx: ctxOf(m), manifestPath: MANIFEST,
    preflight: async () => report.checks.filter((x) => x.status === "fail").map((x) => `${x.title}: ${x.detail}`),
    ...(m.enrollProbes ? { probes: m.enrollProbes } : {}),
    confirm: async (plan) => {
      io.out(`sdrr enroll will set up this machine for the rack (runtime ${c.runtime}, ${c.slots} slot${c.slots > 1 ? "s" : ""}, broker ${c.broker_url}):\n`);
      plan.forEach((s, i) => io.out(`  ${i + 1}. ${s.title}\n`));
      io.out("Then it runs the full isolation self-test, creates this machine's key, and asks you to sign in to GitHub.\n");
      io.out("Everything is recorded; sudo npx sdrr remove undoes all of it.\n");
      const answer = await m.ask("Install all of this and enroll this machine? Type yes to continue: ");
      return answer !== null && /^\s*y(es)?\s*$/i.test(answer);
    },
    selftest: () => isolation(m, c),
    brokerUrl: c.broker_url, fetch: m.fetch, facts: report.facts,
    showDeviceCode: (d) => io.out(`\nSign in to GitHub to finish: open ${safe(d.verification_uri, 100)} and enter the code ${safe(d.user_code, 20)} ` +
      `(valid for ${Math.max(1, Math.round(d.expires_in / 60))} min). Waiting...\n`),
    sleep: m.sleep,
    ...(m.steps ? { steps: m.steps } : {}),
  };
  try {
    const r = await enroll(deps, input);
    io.out(`\nEnrolled: machine ${r.machine_id} (owner ${safe(r.owner, 39)}), runner group ${r.group}.\n` +
      `It is pending approval: a rack admin (${ADMIN_TEAM}) must approve it before it gets any job.\n` +
      "The agent is installed and waits for that. Check with: npx sdrr status\n");
    return EXIT_OK;
  } catch (e) {
    // Something may already be installed: say how to undo it (unless the message already does).
    const msg = String((e as Error).message ?? e);
    if (existsSync(at(m, MANIFEST)) && !msg.includes("sdrr remove")) {
      (e as Error).message = `${msg}\nSome of it was already installed. Undo all of it with: sudo npx sdrr remove`;
    }
    throw e;
  }
}

// ---------------------------------------------------------------- status

const APPROVAL: Record<string, string> = { approved: "approved", pending: "pending approval", unhealthy: "approved, reported unhealthy", revoked: "REVOKED" };

export function formatStatus(r: { enrolled: boolean; paused: boolean; agent: AgentStatus | null; problems: string[] }, fileState: "ok" | "missing" | "invalid"): string {
  if (!r.enrolled) return "sdrr status: this machine isn't enrolled. To add it: sudo npx sdrr enroll";
  const out: string[] = [];
  const a = r.agent;
  if (!a) {
    out.push("sdrr status: enrolled, but the agent hasn't reported yet" + (fileState === "invalid" ? " (its status file is INVALID: not shown)" : ""));
    if (r.paused) out.push("  paused: yes (sudo npx sdrr resume)");
    return out.join("\n");
  }
  out.push(`sdrr status: machine ${a.machine_id}`);
  out.push(`  approval:  ${a.broker_status ? APPROVAL[a.broker_status] : "unknown (no heartbeat answer yet)"}`);
  out.push(`  health:    ${a.health}, isolation ${a.isolation === "ok" ? "ok" : a.isolation === "failed" ? "FAILED" : "not checked yet"}, runtime ${a.runtime}`);
  out.push(`  paused:    ${r.paused ? "yes" : "no"}`);
  out.push(`  images:    ${a.flavors.length ? a.flavors.join(", ") : "none ready yet"}`);
  for (const s of a.slots) out.push(`  slot ${s.slot}:    ${s.state}${s.runner_name ? ` (${s.runner_name})` : ""} since ${s.since}`);
  if (r.problems.length) {
    out.push("  problems:");
    for (const p of r.problems) out.push(`    - ${p}`);
  }
  out.push(`  updated:   ${a.updated_at}`);
  return out.join("\n");
}

export async function statusCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["json", "help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  // No root needed: the status file is world-readable and validated (shared contract) on read.
  const r = status(m.paths, m.readable);
  const fileState = r.agent ? "ok" : existsSync(m.paths.statusFile) ? "invalid" : "missing";
  // A status file (even an invalid one) means an agent ran here.
  if (fileState === "invalid") r.enrolled = true;
  if (f.json) io.out(`${JSON.stringify({ ...r, status_file: fileState }, null, 2)}\n`);
  else io.out(`${formatStatus(r, fileState)}\n`);
  const bad = fileState === "invalid" || r.agent?.health === "unhealthy" || r.agent?.isolation === "failed";
  return bad ? EXIT_PROBLEM : EXIT_OK;
}

// ---------------------------------------------------------------- pause / resume

function requireEnrolled(m: Machine, cmd: string): void {
  // Never create the config dir on a machine that isn't enrolled: remove couldn't know about it.
  if (loadManifest(m.paths.manifestFile) === null) throw new Error(`this machine isn't enrolled: nothing to ${cmd}`);
}

export async function pauseCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  requireRoot(sys.machine, "pause");
  requireEnrolled(sys.machine, "pause");
  pauseMachine(sys.machine.paths);
  io.out("Paused: the agent finishes the current job, then asks for no more. Resume with: sudo npx sdrr resume\n");
  return EXIT_OK;
}

export async function resumeCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  requireRoot(sys.machine, "resume");
  requireEnrolled(sys.machine, "resume");
  const was = existsSync(sys.machine.paths.pauseFile);
  resumeMachine(sys.machine.paths);
  io.out(was ? "Resumed: the agent takes jobs again once its checks pass.\n" : "Not paused: nothing to resume.\n");
  return EXIT_OK;
}

// ---------------------------------------------------------------- remove

/** The broker URL to revoke at: agent.json's, else the rack settings' (enroll stopped before the agent step). */
function brokerUrlFor(m: Machine): string | null {
  try { return enrolledConfig(m).broker_url; } catch { /* fall through */ }
  try {
    const s = JSON.parse(m.rackSettings() ?? "null") as { broker_url?: unknown } | null;
    return typeof s?.broker_url === "string" ? s.broker_url : null;
  } catch { return null; }
}

export async function removeCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  requireRoot(m, "remove");
  const keyPath = at(m, KEY_PATH);
  let identity: { machineId: string; privateKey: string } | null = null;
  const problems: string[] = [];
  if (existsSync(keyPath)) {
    try {
      const k = loadMachineKey(keyPath, m.keyStat(keyPath));
      identity = { machineId: k.machine_id, privateKey: k.private_key };
    } catch (e) { problems.push(`machine key: ${safe((e as Error).message)}`); }
  }
  const manifest = loadManifest(at(m, MANIFEST)); // throws on a corrupt manifest: never guess what to undo
  if (!identity && !manifest && !problems.length) {
    io.out("Nothing to remove: this machine isn't enrolled (no install manifest, no machine key).\n");
    return EXIT_OK;
  }
  const url = identity ? brokerUrlFor(m) : null;
  if (identity && !url) problems.push("no broker URL (agent.json and config/rack.json are both missing): couldn't revoke");
  let broker: BrokerClient | null = null;
  if (identity && url) {
    try { broker = new BrokerClient({ baseUrl: url, fetch: m.fetch, identity }); } catch (e) { problems.push(`broker URL: ${safe((e as Error).message)}`); }
  }

  const r = await removeMachine(ctxOf(m), MANIFEST, broker);

  if (r.revoked) io.out(`Revoked machine ${identity!.machineId} with the broker; its runners are deleted from GitHub.\n`);
  else if (identity) problems.push(`couldn't revoke machine ${identity.machineId} with the broker (${safe(r.brokerError)}): ask a rack admin to revoke it`);
  else io.out("No machine key: this machine was never registered with the broker, so there is nothing to revoke.\n");
  io.out(`Undid ${r.undone} recorded change${r.undone === 1 ? "" : "s"}.\n`);
  if (r.rulesKept) {
    // Fail closed: a job may still run, so the LAN stays blocked.
    problems.push(`the isolation rules were KEPT, with everything installed before them, because a job might still be running:\n      ${r.rulesKept.map((p) => safe(p)).join("\n      ")}\n    Once that's fixed, run sudo npx sdrr remove again`);
  }
  for (const e of r.errors) if (!r.rulesKept?.some((p) => e.endsWith(p))) problems.push(`couldn't undo: ${safe(e)}`);
  if (problems.length) {
    io.err(`sdrr remove: not everything was undone:\n  - ${problems.join("\n  - ")}\n` +
      (r.errors.length ? "The manifest is kept: fix the cause and run sudo npx sdrr remove again.\n" : ""));
    return EXIT_PROBLEM;
  }
  io.out("Everything sdrr enroll installed is removed. npx sdrr doctor should show nothing left behind.\n");
  return EXIT_OK;
}

// ---------------------------------------------------------------- isolate --test

export async function isolateCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["test", "help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  if (!f.test) throw new UsageError("use: sdrr isolate --test (it only tests: it never changes the rules)");
  const m = sys.machine;
  requireRoot(m, "isolate --test");
  const c = enrolledConfig(m);
  io.out("Checking the isolation rules, then running the full discovery self-test in a job container...\n");
  const r = await isolation(m, c);
  if (r.ok) { io.out("Isolation OK: the rules are loaded as generated and the full self-test passed.\n"); return EXIT_OK; }
  io.err(`Isolation FAILED (the agent takes no jobs until this passes):\n  - ${r.problems.map((p) => safe(p)).join("\n  - ")}\n`);
  return EXIT_PROBLEM;
}

// ---------------------------------------------------------------- cache purge

export async function cacheCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const [sub, ...more] = rest;
  if (sub === "--help") { io.out(help); return EXIT_OK; }
  if (sub !== "purge") throw new UsageError("use: sdrr cache purge");
  const f = parseFlags(more, ["help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  requireRoot(m, "cache purge");
  const c = enrolledConfig(m);
  // The purge STARTS mirrors again: never without the isolation rules (C4,
  // C6: lan-deny and the sdrr-svc rules apply to mirrors too). Verified,
  // never re-applied, with the agent's spec (rulesetSpecNow). Fail closed.
  const { spec } = await rulesetSpecNow(c, m.exec, at(m, MANIFEST));
  const rules = await checkRules(m.exec, spec);
  if (!rules.ok) {
    throw new GuardRefused(`the isolation rules aren't loaded as generated, so no mirror is (re)started:\n  - ${rules.problems.map((p) => safe(p)).join("\n  - ")}\n` +
      "Nothing was purged. Check with sudo npx sdrr isolate --test (the agent re-applies the rules before its next job)");
  }
  // The same purge the agent's quota watchdog uses: each mirror's container
  // and its data volume (sdrr-mirror-<name>-data) go, and the mirrors that
  // may run start again empty. A mirror that isn't there isn't an error
  // (runPurge tolerates "no such container/volume"); anything else is.
  const mirrors = mirrorCatalog();
  const failed = await cachePurge(new Docker(m.exec), mirrors, mirrorOptions(c.runtime));
  for (const x of mirrors) if (!failed.some((e) => e.startsWith(`${x.name}:`))) io.out(`- ${x.name}: cache emptied\n`);
  if (failed.length) { io.err(`sdrr cache purge: failed:\n  - ${failed.map((e) => safe(e)).join("\n  - ")}\n`); return EXIT_PROBLEM; }
  io.out("Cache purged.\n");
  return EXIT_OK;
}
