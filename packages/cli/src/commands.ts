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
 *   update          after ./setup.sh fast-forwarded the checkout to main:
 *                   refresh the root-owned agent copy and rack.json,
 *                   re-apply and verify the rules, full self-test, restart
 *                   both services, show before/after versions
 *   rack            the admin view: every machine's status, versions and
 *                   rack-config standing (GET /machines, GitHub sign-in)
 *
 * Everything that touches the system goes through sys.machine (machine.ts),
 * so tests run each command against fakes. Errors are thrown and mapped to
 * exit codes by main.ts: GuardRefused / EnrollRefused -> 3, UsageError -> 2,
 * anything else -> 1.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ADMIN_TEAM, NET_USER, OUTDATED_FIX, PATHS, deriveLabels, imagesFor, type AgentStatus, type HardwareFacts, type MachineSummary } from "@sdrr/shared";
import { printable, type RulesetSpec } from "@sdrr/isolation";
import {
  AGENT_UNIT, BrokerClient, CONFIG_FILE, Docker, ENROLL_PHASES, EnrollRefused, INSTALL_STEPS, KEY_PATH, NET_UNIT, agentCodeStep, agentStep, applyPlan,
  buildAgentConfig as buildFromRack, cachePurge, checkRules, defaultPaths, enroll, enrollHostProblems, githubDeviceFlow, installedAgentDir, installedRackFile,
  isolateTest, jobLimits, loadAgentConfig, loadManifest, loadMachineKey, newRegistry, nftStep, passwdEntry, pauseMachine, realEnrollProbes, removeMachine,
  MirrorLock, MirrorManager, mirrorOptions, mirrorsLockPath, realLockFs, realMirrorFiles, releaseOnSignal, resumeMachine, rulesetSpec, rulesetSpecNow, runSelftest, status, type AgentConfig, type CheckResult, type EnrollDeps, type EnrollPhase,
  type InstallCtx, type InstallInput, type LoadedConfig, type PersonMode, type Step,
} from "@sdrr/agent";
import { DEFAULT_NETWORK, mirrorCatalog } from "@sdrr/mirrors";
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
  if (m.uid() !== 0) throw new GuardRefused(`sdrr ${cmd} changes this machine's rack setup: run it as root, through the installed copy (./setup.sh asks for sudo itself; sudo sdrr-setup ${cmd} is the same), never sudo with a CLI from a clone`);
}

/**
 * The configuration the agent on this machine enforces: agent.json (this
 * machine's own values ONLY: a rack setting in it is refused, config.ts
 * parseLocalConfig) and the rack.json installed next to the agent's code
 * (never the checkout's, which may be ahead of what was installed).
 */
async function enrolledConfig(m: Machine): Promise<LoadedConfig> {
  const path = at(m, CONFIG_FILE);
  if (!existsSync(path)) throw new Error(`this machine isn't enrolled (no ${CONFIG_FILE}): run ./setup.sh first`);
  const manifest = loadManifest(m.paths.manifestFile);
  const rack = manifest ? installedRackFile(manifest) : null;
  if (!rack) throw new Error("this machine's agent code isn't recorded in the install manifest: run ./setup.sh again");
  return await loadAgentConfig({ localFile: path, rackFile: at(m, rack) });
}

/**
 * One self-test check as the person sees it. `detail`: only on a failed
 * check, the probe's recorded reason as one printable line (why it failed:
 * a tool that couldn't run, what answered, the error), so a FAIL can be
 * diagnosed without root re-running anything.
 */
export interface CheckLine { check: string; ok: boolean; detail?: string }

/** The most of a failed check's detail shown (one line; longer is cut with "..."). */
export const CHECK_DETAIL_MAX = 400;

/**
 * A failed check's detail as one line. The probe runs inside the job
 * container, so its output is untrusted: JSON-encoded (no raw newline),
 * then stripped of escape sequences and control bytes (printable), and cut
 * to `max`. Empty when there is nothing to show.
 */
export function detailLine(detail: unknown, max = CHECK_DETAIL_MAX): string {
  if (detail === undefined || detail === null) return "";
  let s: string;
  try { s = typeof detail === "string" ? detail : JSON.stringify(detail) ?? ""; } catch { s = "(unreadable detail)"; }
  const clean = printable(s).replace(/[\t\n]/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/** The probe's checks from its output (only well-formed entries; anything else shows up in the problems). */
export function checkLines(output: unknown): CheckLine[] {
  const checks = (output as { checks?: unknown } | null)?.checks;
  if (!Array.isArray(checks)) return [];
  return checks.filter((c): c is { check: string; outcome: string; detail?: unknown } => typeof c?.check === "string" && typeof c?.outcome === "string")
    .filter((c) => c.outcome !== "info").map((c) => {
      const ok = c.outcome === "pass" || c.outcome === "pass-unverified";
      const detail = ok ? "" : detailLine(c.detail);
      return { check: printable(c.check, 80), ok, ...(detail ? { detail } : {}) };
    });
}

/** A PASS/FAIL list: every check (a failed one with its detail below it), then every problem that isn't already a failed check. */
export function formatSelftest(r: CheckResult & { checks?: CheckLine[] }): string {
  const lines = [`Self-test: ${r.ok ? "PASS" : "FAIL"}`];
  for (const c of r.checks ?? []) {
    lines.push(`  ${c.ok ? "PASS" : "FAIL"}  ${c.check}`);
    if (!c.ok && c.detail) lines.push(`          ${detailLine(c.detail)}`);
  }
  const failed = new Set((r.checks ?? []).filter((c) => !c.ok).map((c) => `check ${c.check} failed`));
  for (const p of r.problems) if (![...failed].some((f) => p.endsWith(f))) lines.push(`  FAIL  ${printable(p, 300)}`);
  return lines.join("\n");
}

/** The FULL discovery self-test in a real job container on the rack engine (checks.runSelftest). */
async function fullSelftest(m: Machine, c: AgentConfig, spec: RulesetSpec): Promise<CheckResult & { checks: CheckLine[] }> {
  const limits = { ...jobLimits(c.limits, c.slots, m.memTotalGib, m.cpuCount), pids: c.limits.pids };
  const r = await runSelftest(
    { docker: new Docker(m.exec), registry: newRegistry(), scratch: { root: m.paths.scratchRoot, chown: m.chown, log: m.log },
      controls: m.controls, newId: () => randomBytes(5).toString("hex") },
    { mode: "full", runtime: c.runtime, image: c.images.base, probeNode: c.probe_node, dnsIp: c.network.dns_cache_ip,
      host: await m.hostFacts(c), mirrors: spec.mirrors, resolvers: spec.resolvers, limits, probeDir: m.paths.probeDir },
  );
  return { ok: r.ok, problems: r.problems, checks: checkLines(r.output) };
}

/**
 * Start the rack DNS cache the way the agent does (MirrorManager.ensure, the
 * same config, spec label and hardening), pulling its pinned image now: a
 * person is waiting. Only the DNS cache: the package mirrors are the agent's
 * (its quota watchdog has to measure them first). Problems = it isn't running.
 */
async function ensureDnsCache(m: Machine, c: AgentConfig, spec: RulesetSpec): Promise<string[]> {
  return await cliMirrors(m, c, spec, "sdrr isolate --test / enroll").ensure({ pullNow: true, only: new Set(["dns"]) });
}

/** The CLI waits this long for the mirrors lock (the agent holds it only briefly), then refuses, naming the holder (#27). */
export const CLI_MIRRORS_LOCK_WAIT_MS = 120_000;

/**
 * The agent's own MirrorManager, from the CLI: the same options, config
 * path, network plan and the same cross-process mirrors lock (#27).
 */
function cliMirrors(m: Machine, c: AgentConfig, spec: RulesetSpec, what: string): MirrorManager {
  return new MirrorManager({
    exec: m.exec, docker: new Docker(m.exec), log: m.log, options: mirrorOptions(c.runtime, m.memTotalGib, m.paths.stateDir),
    dockerDataDir: PATHS.dockerDataDir, rulesOk: () => checkRules(m.exec, spec), net: DEFAULT_NETWORK, files: realMirrorFiles,
    lock: new MirrorLock({ fs: realLockFs, path: mirrorsLockPath(m.paths.runDir), what, log: m.log, sleep: m.sleep, now: () => m.now().getTime(), onSignal: m.onSignal ?? releaseOnSignal }),
    lockWaitMs: CLI_MIRRORS_LOCK_WAIT_MS,
  }, mirrorCatalog(DEFAULT_NETWORK));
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
async function isolation(m: Machine, c: AgentConfig): Promise<CheckResult & { checks: CheckLine[] }> {
  const { spec, forward } = await rulesetSpecNow(c, m.exec, at(m, MANIFEST));
  let checks: CheckLine[] = [];
  let rulesOk = false;
  let dnsOk = false;
  const r = await isolateTest(async () => { const x = await checkRules(m.exec, spec); rulesOk = x.ok; return x; },
    async () => {
      // Only once the rules verified (isolateTest): the rack DNS cache must run
      // for the self-test's dns_rack_cache control (#25). Enroll reaches this
      // before the agent exists, so nothing else would have started it.
      const dns = await ensureDnsCache(m, c, spec);
      dnsOk = dns.length === 0;
      if (!dnsOk) return { ok: false, problems: dns.map((p) => `mirrors: ${p}`) };
      const x = await fullSelftest(m, c, spec); checks = x.checks; return x;
    });
  const all = [{ check: "isolation rules loaded exactly as generated", ok: rulesOk }, ...(rulesOk ? [{ check: "the rack DNS cache is running", ok: dnsOk }] : []), ...checks];
  // Say which way the drop was decided when the rules don't match: that's the first thing to look at.
  return r.ok ? { ...r, checks: all } : { ok: false, checks: all, problems: [...r.problems, `(foreign forwarding expected ${forward.drop ? "dropped" : "left alone"}: ${forward.reason})`] };
}

/** The titles of enroll's phases, numbered for the person ("Step 3/7: ..."). */
export const PHASE_TITLES: Record<EnrollPhase, string> = {
  checks: "Check this machine (a person at a terminal, root, not CI, doctor)",
  plan: "Review the install plan (one confirmation)",
  install: "Install (every change is recorded, so remove undoes it)",
  selftest: "Run the full isolation self-test in a real job container",
  key: "Create this machine's key (owned by the locked sdrr-agent user)",
  signin: "Sign in to GitHub and register with the broker",
  agent: "Start the agent's two services",
};

/** The GitHub device code, impossible to miss. */
/** The --plan-ok hash of an enroll plan as printed: the first 12 hex of its SHA-256. */
export function planHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function deviceCodeBox(uri: string, code: string, minutes: number): string {
  const rows = [`Open:  ${uri}`, `Code:  ${code}`, `(valid for ${minutes} min)`];
  const w = Math.max(...rows.map((r) => r.length)) + 4;
  const bar = `  +${"-".repeat(w)}+`;
  return ["", "  Sign in to GitHub to register this machine:", bar, ...rows.map((r) => `  |  ${r.padEnd(w - 2)}|`), bar, "  Waiting for you to enter the code...", ""].join("\n");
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
  // --claude (THREAT-MODEL rule 6): run by `./setup.sh --claude` from an attended
  // Claude Code session on this machine. It is not a --yes: it is accepted only
  // when the process table shows such a session (attended.ts), and the person
  // approves each step at Claude Code's permission prompt and types the sudo
  // password into the system askpass window. Claude's shell has no terminal, so
  // the "type yes" below can't be asked there. Instead enroll prints the plan
  // and stops, with a hash of exactly that plan; the person then approves a
  // second step, `./setup.sh install --claude --plan-ok <hash>`, having seen
  // the real plan. A different plan (other hash) stops again.
  const f = parseFlags(rest, ["help", "claude"], ["plan-ok"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  const mode: PersonMode = f.claude ? "claude" : "terminal";
  if (f["plan-ok"] !== undefined && mode !== "claude") throw new UsageError("--plan-ok goes only with --claude: at a terminal you type yes");
  if (f["plan-ok"] !== undefined && !/^[0-9a-f]{12}$/.test(String(f["plan-ok"]))) throw new UsageError("--plan-ok takes the 12-character hash enroll printed with the plan");

  // Rule 6 first, before even doctor runs. enroll() checks it again itself, not injectable.
  const early = enrollHostProblems(m.enrollProbes ?? realEnrollProbes(), mode);
  if (early.length) throw new EnrollRefused(`refused:\n  - ${early.join("\n  - ")}`);

  const report = await runDoctor(sys, { bench: false });
  const built = await buildAgentConfig(m.rackSettings(), report.facts);
  if (!built.ok) { io.err(`sdrr enroll: ${safe(built.error, 500)}\nNothing was changed.\n`); return EXIT_PROBLEM; }
  const c = built.value.config;
  const input: InstallInput = {
    // The nft step replaces dropForeignForward with forward.ts's decision (true here is only the fail-closed placeholder).
    runtime: c.runtime, spec: rulesetSpec(c, true), local: built.value.local, rackJson: built.value.rack.text,
    // A flavor below its RAM floor (wp-e2e: the 8 GB class) is never pre-pulled here (shared imagesFor).
    images: Object.values(imagesFor(c.images, report.facts.ram_gib)).filter((x): x is string => typeof x === "string"),
    probeSource: m.probeSource, agentSource: m.agentSource, nodeBin: m.nodeBin,
  };
  const deps: EnrollDeps = {
    ctx: ctxOf(m), manifestPath: MANIFEST,
    preflight: async () => report.checks.filter((x) => x.status === "fail").map((x) => `${x.title}: ${x.detail}`),
    ...(m.enrollProbes ? { probes: m.enrollProbes } : {}),
    mode,
    phase: (ph) => io.out(`\nStep ${ENROLL_PHASES.indexOf(ph) + 1}/${ENROLL_PHASES.length}: ${PHASE_TITLES[ph]}\n`),
    confirm: async (plan) => {
      const text = [
        `This sets up the machine for the rack (runtime ${c.runtime}, ${c.slots} slot${c.slots > 1 ? "s" : ""}, rack config version ${built.value.rack.version}, broker ${c.broker_url}):`,
        ...plan.map((s, i) => `  ${i + 1}. ${s.title}`),
        "Then it runs the full isolation self-test, creates this machine's key, and asks you to sign in to GitHub.",
        "Everything is recorded; ./setup.sh remove undoes all of it.",
      ].join("\n") + "\n";
      io.out(text);
      if (mode === "claude") {
        const hash = planHash(text);
        if (f["plan-ok"] === hash) {
          // The person approved `./setup.sh install --claude --plan-ok <this hash>` after seeing this plan.
          io.out(`Confirmed in Claude Code: you approved exactly this plan (--plan-ok ${hash}) and typed the sudo password yourself.\n`);
          return true;
        }
        io.out(`${f["plan-ok"] === undefined ? "" : `The plan changed since --plan-ok ${safe(String(f["plan-ok"]), 20)} was approved. `}` +
          `Nothing was changed by enroll. To go ahead with exactly this plan, approve:\n  ./setup.sh install --claude --plan-ok ${hash}\n`);
        return false;
      }
      // One confirmation, and only the word itself: there is no --yes (rule 6).
      const answer = await m.ask("Install all of this and enroll this machine? Type yes to continue: ");
      return answer !== null && /^\s*yes\s*$/i.test(answer);
    },
    selftest: async () => { const r = await isolation(m, c); io.out(`${formatSelftest(r)}\n`); return r; },
    brokerUrl: c.broker_url, fetch: m.fetch, facts: report.facts,
    showDeviceCode: (d) => io.out(`${deviceCodeBox(safe(d.verification_uri, 100), safe(d.user_code, 20), Math.max(1, Math.round(d.expires_in / 60)))}\n`),
    sleep: m.sleep,
    ...(m.steps ? { steps: m.steps } : {}),
  };
  try {
    const r = await enroll(deps, input);
    io.out(enrollSummary(r, report.facts, c.slots));
    return EXIT_OK;
  } catch (e) {
    // Something may already be installed: say how to undo it (unless the message already does).
    const msg = String((e as Error).message ?? e);
    if (existsSync(at(m, MANIFEST)) && !/(sdrr|setup\.sh) remove/.test(msg)) {
      (e as Error).message = `${msg}\nSome of it was already installed. Undo all of it with: ./setup.sh remove`;
    }
    throw e;
  }
}

/** What the person needs at the end: who, what, what happens next, how to check and undo. */
export function enrollSummary(r: { machine_id: string; owner: string; group: string }, facts: HardwareFacts, slots: number): string {
  return [
    "", "Done. This machine is enrolled:",
    `  machine id:  ${r.machine_id}`,
    `  owner:       ${safe(r.owner, 39)}`,
    `  labels:      ${deriveLabels(facts).join(", ")}`,
    `  slots:       ${slots}`,
    `  group:       ${r.group}`,
    `  status:      waiting for a ${ADMIN_TEAM} approval (it gets no job before that)`,
    "Check it:  ./setup.sh status",
    "Undo it:   ./setup.sh remove", "",
  ].join("\n");
}

// ---------------------------------------------------------------- status

const APPROVAL: Record<string, string> = { approved: "approved", pending: "pending approval", unhealthy: "approved, reported unhealthy", revoked: "REVOKED" };

export function formatStatus(r: { enrolled: boolean; paused: boolean; agent: AgentStatus | null; problems: string[] }, fileState: "ok" | "missing" | "invalid"): string {
  if (!r.enrolled) return "sdrr status: this machine isn't enrolled. To add it: ./setup.sh";
  const out: string[] = [];
  const a = r.agent;
  if (!a) {
    out.push("sdrr status: enrolled, but the agent hasn't reported yet" + (fileState === "invalid" ? " (its status file is INVALID: not shown)" : "") +
      `. The network side writes it: systemctl status ${NET_UNIT} ${AGENT_UNIT}`);
    if (r.paused) out.push("  paused: yes (./setup.sh resume)");
    return out.join("\n");
  }
  out.push(`sdrr status: machine ${a.machine_id}`);
  out.push(`  approval:  ${a.broker_status ? APPROVAL[a.broker_status] : "unknown (no heartbeat answer yet)"}`);
  out.push(`  health:    ${a.health}, isolation ${a.isolation === "ok" ? "ok" : a.isolation === "failed" ? "FAILED" : "not checked yet"}, runtime ${a.runtime}`);
  out.push(`  paused:    ${r.paused ? "yes" : "no"}`);
  if (a.versions) {
    out.push(`  agent:     ${a.versions.agent}${a.versions.commit ? ` (commit ${a.versions.commit.slice(0, 12)})` : ""}`);
    out.push(`  rack:      config version ${a.versions.rack_config_version} (${a.versions.rack_config_hash.slice(0, 12)})`);
  }
  if (a.problems.some((p) => p.startsWith("OUTDATED"))) out.push(`  OUTDATED:  the broker gives this machine no jobs: ${OUTDATED_FIX}`);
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
  io.out("Paused: the agent finishes the current job, then asks for no more. Resume with: ./setup.sh resume\n");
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
async function brokerUrlFor(m: Machine): Promise<string | null> {
  try { return (await enrolledConfig(m)).config.broker_url; } catch { /* fall through */ }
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
  // lstat, not exists: a symlink planted where the key was (even a dangling one) is
  // reported by loadMachineKey below, never followed.
  if (lstatSync(keyPath, { throwIfNoEntry: false })) {
    try {
      // The key belongs to the locked net user (or root, on a machine enrolled before the split).
      const netUid = passwdEntry(readText(at(m, "/etc/passwd")), NET_USER)?.uid;
      const k = loadMachineKey(keyPath, netUid === undefined ? [0] : [0, netUid], m.keyFile);
      identity = { machineId: k.machine_id, privateKey: k.private_key };
    } catch (e) { problems.push(`machine key: ${safe((e as Error).message)}`); }
  }
  const manifest = loadManifest(at(m, MANIFEST)); // throws on a corrupt manifest: never guess what to undo
  if (!identity && !manifest && !problems.length) {
    io.out("Nothing to remove: this machine isn't enrolled (no install manifest, no machine key).\n");
    return EXIT_OK;
  }
  const url = identity ? await brokerUrlFor(m) : null;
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
    problems.push(`the isolation rules were KEPT, with everything installed before them, because a job might still be running:\n      ${r.rulesKept.map((p) => safe(p)).join("\n      ")}\n    Once that's fixed, run ./setup.sh remove again`);
  }
  for (const e of r.errors) if (!r.rulesKept?.some((p) => e.endsWith(p))) problems.push(`couldn't undo: ${safe(e)}`);
  if (problems.length) {
    io.err(`sdrr remove: not everything was undone:\n  - ${problems.join("\n  - ")}\n` +
      (r.errors.length ? "The manifest is kept: fix the cause and run ./setup.sh remove again.\n" : ""));
    return EXIT_PROBLEM;
  }
  io.out(`Everything sdrr enroll installed is removed, the ${NET_USER} user and both services included. npx sdrr doctor should show nothing left behind.\n`);
  return EXIT_OK;
}

// ---------------------------------------------------------------- isolate --test

export async function isolateCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["test", "help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  if (!f.test) throw new UsageError("use: sdrr isolate --test (it only tests: it never changes the rules)");
  const m = sys.machine;
  requireRoot(m, "isolate --test");
  const c = (await enrolledConfig(m)).config;
  io.out("Checking the isolation rules, then running the full discovery self-test in a job container...\n");
  const r = await isolation(m, c);
  io.out(`${formatSelftest(r)}\n`);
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
  const c = (await enrolledConfig(m)).config;
  // The purge STARTS mirrors again: never without the isolation rules (C4,
  // C6: lan-deny and the sdrr-svc rules apply to mirrors too). Verified,
  // never re-applied, with the agent's spec (rulesetSpecNow). Fail closed.
  const { spec } = await rulesetSpecNow(c, m.exec, at(m, MANIFEST));
  const rules = await checkRules(m.exec, spec);
  if (!rules.ok) {
    throw new GuardRefused(`the isolation rules aren't loaded as generated, so no mirror is (re)started:\n  - ${rules.problems.map((p) => safe(p)).join("\n  - ")}\n` +
      "Nothing was purged. Check with ./setup.sh test (the agent re-applies the rules before its next job)");
  }
  // Under the mirrors lock the agent respects (#27): each mirror's container
  // and its data volume (sdrr-mirror-<name>-data) go, and the mirrors that
  // may run start again empty, the way the agent starts them (config, spec
  // label). A mirror that isn't there isn't an error (runPurge tolerates
  // "no such container/volume"); anything else is.
  const mirrors = mirrorCatalog(DEFAULT_NETWORK);
  const r = await cachePurge(cliMirrors(m, c, spec, "sdrr cache purge"));
  // Nothing removed at all: say so, and never "cache emptied" (C9: a person purging a suspect cache must not be misled).
  if (!r.purged) { io.err(`sdrr cache purge: nothing was purged: ${safe(r.why)}\nTry again once that's fixed or done.\n`); return EXIT_PROBLEM; }
  const failed = r.failed;
  for (const x of mirrors) if (!failed.some((e) => e.startsWith(`${x.name}:`))) io.out(`- ${x.name}: cache emptied\n`);
  if (failed.length) { io.err(`sdrr cache purge: failed (those mirrors stay stopped; jobs use the public registries):\n  - ${failed.map((e) => safe(e)).join("\n  - ")}\n`); return EXIT_PROBLEM; }
  io.out("Cache purged.\n");
  return EXIT_OK;
}

/** A file's text, or "" when it can't be read. */
function readText(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

// ---------------------------------------------------------------- update

/** The steps `sdrr update` may re-apply (each only when its stale() says so), in install order. */
export const UPDATE_STEPS: readonly string[] = [nftStep.id, agentCodeStep.id, agentStep.id];

/** "0.0.0 (commit c0ffee...), rack config version 3 (abcdef...)" for the before/after lines. */
function versionLine(dir: string | null, rootDir: string, l: LoadedConfig | null): string {
  let agent = "?", commit = "no commit";
  if (dir) {
    try { agent = (JSON.parse(readText(join(rootDir, dir, "packages/agent/package.json")) || "{}") as { version?: string }).version ?? "?"; } catch { /* shown as ? */ }
    const c = readText(join(rootDir, dir, "COMMIT")).trim();
    if (c) commit = `commit ${c.slice(0, 12)}`;
  }
  return `agent ${safe(agent, 20)} (${commit}), rack config ${l ? `version ${l.rack.version} (${l.rack.hash.slice(0, 12)})` : "?"}`;
}

/**
 * `sudo sdrr update`: run by ./setup.sh update after it fast-forwarded the
 * checkout to origin/main (that part is git, as the checkout's owner). Here:
 *   1. the new rack.json from the clean checkout, with this machine's own
 *      values kept (agent.json); a runtime or rack-network change is
 *      refused (that needs remove + setup, the engine is built for them);
 *   2. re-apply what is stale: the rules (if rack.json changed them) and
 *      the root-owned agent copy (new commit or rack.json);
 *   3. verify the rules and run the FULL self-test; on a failure stop here
 *      (the agent's own preflight refuses jobs too: fail closed);
 *   4. the services (re-written when the copy moved), then both restarted;
 *   5. before/after versions.
 */
export async function updateCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["help", "claude"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  requireRoot(m, "update");
  // Rule 6: an update installs new root code and restarts the services, so only a person runs it
  // (at a terminal, or approving it in an attended Claude Code session: --claude), never a timer or CI.
  const person = enrollHostProblems(m.enrollProbes ?? realEnrollProbes(), f.claude ? "claude" : "terminal");
  if (person.length) throw new GuardRefused(`refused:\n  - ${person.join("\n  - ")}`);
  requireEnrolled(m, "update");
  const before = await enrolledConfig(m);
  const manifest0 = loadManifest(m.paths.manifestFile)!;
  const beforeLine = versionLine(installedAgentDir(manifest0), m.root, before);
  const built = await buildFromRack(m.rackSettings(), before.local);
  if (!built.ok) { io.err(`sdrr update: ${safe(built.error, 500)}\nNothing was changed.\n`); return EXIT_PROBLEM; }
  const c = built.value.config;
  const changed = (what: string, a: string, b: string) => {
    throw new GuardRefused(`the rack's ${what} changed (${a} -> ${b}): the rack engine was built for the old one. Nothing was changed. Run ./setup.sh remove, then ./setup.sh`);
  };
  if (c.runtime !== before.config.runtime) changed("runtime", before.config.runtime, c.runtime);
  for (const k of ["job_subnet", "svc_subnet"] as const) if (c.network[k] !== before.config.network[k]) changed(`network ${k}`, before.config.network[k], c.network[k]);
  const input: InstallInput = {
    runtime: c.runtime, spec: rulesetSpec(c, true), local: before.local, rackJson: built.value.rack.text,
    images: Object.values(c.images).filter((x): x is string => typeof x === "string"),
    probeSource: m.probeSource, agentSource: m.agentSource, nodeBin: m.nodeBin,
  };
  const all: readonly Step[] = m.steps ?? INSTALL_STEPS;
  const pick = (ids: readonly string[]) => all.filter((s) => ids.includes(s.id));
  io.out("Step 1/4: Refresh the rules and the root-owned agent copy (only what changed)\n");
  await applyPlan(ctxOf(m), pick(UPDATE_STEPS.filter((id) => id !== agentStep.id)), input, MANIFEST);
  io.out("Step 2/4: Verify the rules and run the full isolation self-test\n");
  const r = await isolation(m, c);
  io.out(`${formatSelftest(r)}\n`);
  if (!r.ok) {
    io.err(`sdrr update: the self-test FAILED: the services were NOT restarted on the new version, and the agent takes no jobs until this passes:\n  - ${r.problems.map((p) => safe(p)).join("\n  - ")}\n`);
    return EXIT_PROBLEM;
  }
  io.out("Step 3/4: Point both services at the new copy and restart them\n");
  await applyPlan(ctxOf(m), pick([agentStep.id]), input, MANIFEST);
  for (const unit of [AGENT_UNIT, NET_UNIT]) {
    const x = await m.exec.run("systemctl", ["restart", unit], { timeoutMs: 120_000 });
    if (x.code !== 0) { io.err(`sdrr update: systemctl restart ${unit} failed (exit ${x.code}): ${safe((x.stderr || x.stdout).trim(), 200)}\n`); return EXIT_PROBLEM; }
  }
  const after = await enrolledConfig(m);
  io.out(`Step 4/4: Done.\n  before: ${beforeLine}\n  after:  ${versionLine(installedAgentDir(loadManifest(m.paths.manifestFile)!), m.root, after)}\n`);
  return EXIT_OK;
}

// ---------------------------------------------------------------- rack (admin view)

/** One row per machine, for people. */
export function formatRack(ms: MachineSummary[]): string {
  if (!ms.length) return "No machines are enrolled.";
  const rows = [["MACHINE", "OWNER", "STATUS", "RACK CONFIG", "AGENT", "RUNNER", "LAST SEEN", "LABELS"],
    ...ms.map((x) => [x.machine_id, x.owner, x.status, x.rack_config, `${x.agent_version ?? "?"}${x.agent_commit ? ` ${x.agent_commit.slice(0, 7)}` : ""}`,
      x.runner_version ?? "?", x.last_seen ?? "never", x.labels.join(",")])].map((r) => r.map((v) => printable(String(v), 80)));
  const w = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const out = rows.map((r) => r.map((v, i) => (i === r.length - 1 ? v : v.padEnd(w[i]!))).join("  "));
  const outdated = ms.filter((x) => x.rack_config === "outdated" && x.status !== "revoked");
  if (outdated.length) out.push("", `${outdated.length} machine${outdated.length > 1 ? "s get" : " gets"} no jobs until updated (${outdated.map((x) => x.machine_id).join(", ")}): ${OUTDATED_FIX}`);
  if (ms.some((x) => x.rack_config === "no_rack_config")) out.push("", "The broker has no published config/rack.json: no machine gets jobs.");
  return out.join("\n");
}

/**
 * `sdrr rack`: every machine of the rack as the broker sees it (GET
 * /machines): owner, status, labels, versions, current/outdated, last
 * seen. Read-only; org members only (the broker checks the GitHub user
 * token from the device flow, used for this one call and never stored).
 * The broker URL comes from rack.json: the installed copy on an enrolled
 * machine, else the checkout's.
 */
export async function rackCmd(rest: string[], sys: Sys, io: Out, help: string): Promise<number> {
  const f = parseFlags(rest, ["json", "help"]);
  if (helpOnly(f, io, help)) return EXIT_OK;
  const m = sys.machine;
  let url: string | null = null;
  try { url = (await enrolledConfig(m)).config.broker_url; } catch {
    const b = await buildFromRack(m.rackSettings(), { slots: 1, lan: { hosts: [], names: [] } });
    if (b.ok) url = b.value.config.broker_url;
    else { io.err(`sdrr rack: ${safe(b.error, 500)}\n`); return EXIT_PROBLEM; }
  }
  const broker = new BrokerClient({ baseUrl: url, fetch: m.fetch });
  const { github_client_id } = await broker.clientId();
  const token = await githubDeviceFlow(github_client_id, m.fetch,
    (d) => io.err(`${deviceCodeBox(safe(d.verification_uri, 100), safe(d.user_code, 20), Math.max(1, Math.round(d.expires_in / 60)))}\n`), m.sleep);
  const r = await broker.machines(token);
  io.out(f.json ? `${JSON.stringify(r, null, 2)}\n` : `${formatRack(r.machines)}\n`);
  return EXIT_OK;
}
