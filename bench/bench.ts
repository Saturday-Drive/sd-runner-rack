#!/usr/bin/env node
/**
 * sd-runner-rack M2 benchmark harness (docs/TEST-PLAN-M2.md).
 *
 * Subcommands, in the order you normally run them:
 *
 *   profile            record this machine's hardware profile
 *   prepare            build/pull images, mirror the pinned repos, create the network
 *   isolate apply      load the nftables isolation rules        (root)
 *   isolate check      show whether they're loaded              (root)
 *   seed W1 W2 ...     one cold runc run per workload, archived as C1/C2 seeds
 *   run                the matrix: runtimes x cache states x workloads x repeats
 *   selftest           only W6, for every runtime (quick isolation check)
 *   summarize          tables + decision rule from the result files
 *
 * Global options go BEFORE the subcommand:
 *   node bench/bench.ts [--config FILE] [--session NAME] <subcommand> [options]
 *
 * Node 22.18+ runs this file directly (TypeScript type stripping), no
 * dependencies. `run`, `seed` and `selftest` refuse to start unless the
 * isolation rules are loaded, except with --allow-unisolated in a dev-*
 * session (local development only; those results are marked isolation:
 * "none" and are never eligible).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as core from "./lib/core.ts";
import * as host from "./lib/host.ts";
import * as summary from "./lib/summary.ts";
import { die, Exit, log, printable, pyFixed } from "./lib/util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

// ------------------------------------------------------------------ arguments

export class UsageError extends Error {}

export type Args = {
  config: string; session: string; cmd: string;
  noFio?: boolean; skipImages?: boolean; skipRepos?: boolean; action?: string;
  allowUnisolated?: boolean; workloads?: string[] | null; runtimes?: string[] | null; repeats?: number | null;
  orderSeed?: number; rerun?: boolean; rerunFailed?: boolean; cache?: string[] | null; noExtra?: boolean; out?: string | null;
};

type Opt = { name: string; kind: "flag" | "int" | "str" | "list"; choices?: string[] };
const RUN_LIKE: Opt[] = [
  { name: "--allow-unisolated", kind: "flag" }, { name: "--runtimes", kind: "list" }, { name: "--repeats", kind: "int" },
  { name: "--order-seed", kind: "int" }, { name: "--rerun", kind: "flag" }, { name: "--rerun-failed", kind: "flag" },
];
const SUBCOMMANDS: Record<string, Opt[]> = {
  profile: [{ name: "--no-fio", kind: "flag" }],
  prepare: [{ name: "--skip-images", kind: "flag" }, { name: "--skip-repos", kind: "flag" }],
  isolate: [],
  seed: [{ name: "--allow-unisolated", kind: "flag" }],
  run: [...RUN_LIKE, { name: "--workloads", kind: "list" }, { name: "--cache", kind: "list", choices: ["C0", "C1", "C2"] },
    { name: "--no-extra", kind: "flag" }],
  selftest: RUN_LIKE,
  summarize: [{ name: "--out", kind: "str" }],
};

const camel = (s: string) => s.replace(/^--/, "").replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const today = () => new Date().toLocaleDateString("sv-SE"); // YYYY-MM-DD, local time like Python's date.today()

/** argparse-compatible parsing (exact option names; no abbreviations). */
export function parseArgs(argv: string[], defaults = { config: join(HERE, "config.json"), session: today() }): Args {
  const a: Args = { config: defaults.config, session: defaults.session, cmd: "" };
  let i = 0;
  const value = (name: string) => {
    const eq = argv[i].indexOf("=");
    if (eq >= 0) return argv[i].slice(eq + 1);
    if (i + 1 >= argv.length) throw new UsageError(`argument ${name}: expected one argument`);
    return argv[++i];
  };
  // Global options, before the subcommand.
  for (; i < argv.length && argv[i].startsWith("-"); i++) {
    const name = argv[i].split("=")[0];
    if (name === "--config") a.config = value(name);
    else if (name === "--session") a.session = value(name);
    else if (name === "-h" || name === "--help") throw new UsageError("help");
    else throw new UsageError(`unrecognized arguments: ${argv[i]}`);
  }
  const cmd = argv[i++];
  if (!cmd) throw new UsageError("the following arguments are required: cmd");
  if (!(cmd in SUBCOMMANDS)) throw new UsageError(`invalid choice: '${cmd}' (choose from ${Object.keys(SUBCOMMANDS).join(", ")})`);
  a.cmd = cmd;
  const opts = SUBCOMMANDS[cmd];
  const positionals: string[] = [];
  const rec = a as Record<string, unknown>;
  for (; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("-")) { positionals.push(tok); continue; }
    const name = tok.split("=")[0];
    const o = opts.find((x) => x.name === name);
    if (!o) throw new UsageError(`unrecognized arguments: ${tok}`);
    const key = camel(o.name);
    if (o.kind === "flag") rec[key] = true;
    else if (o.kind === "str") rec[key] = value(o.name);
    else if (o.kind === "int") {
      const v = value(o.name);
      if (!/^-?\d+$/.test(v)) throw new UsageError(`argument ${o.name}: invalid int value: '${v}'`);
      rec[key] = parseInt(v, 10);
    } else {
      // nargs="*": every following token up to the next option.
      const vals: string[] = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) vals.push(argv[++i]);
      for (const v of vals) {
        if (o.choices && !o.choices.includes(v)) throw new UsageError(`argument ${o.name}: invalid choice: '${v}'`);
      }
      rec[key] = vals;
    }
  }
  if (cmd === "isolate") {
    if (positionals.length !== 1 || !["apply", "check"].includes(positionals[0])) {
      throw new UsageError("argument action: choose from 'apply', 'check'");
    }
    a.action = positionals[0];
  } else if (cmd === "seed") {
    if (!positionals.length) throw new UsageError("the following arguments are required: workloads");
    a.workloads = positionals;
  } else if (positionals.length) {
    throw new UsageError(`unrecognized arguments: ${positionals.join(" ")}`);
  }
  if (cmd === "run" || cmd === "selftest") a.orderSeed ??= 20261118;
  return a;
}

// ------------------------------------------------------------------ helpers

export async function loadProfile(cfg: core.Cfg, session: string, fresh = false, withFio = false): Promise<Record<string, any>> {
  const path = join(cfg.workdir, "profile.json");
  if (fresh || !existsSync(path)) {
    log("collecting hardware profile" + (withFio ? " (with fio, about 2 minutes)" : ""));
    mkdirSync(cfg.workdir, { recursive: true });
    const prof = await host.collectProfile(cfg.workdir, cfg.github_speedtest_url, withFio);
    writeFileSync(path, JSON.stringify(prof, null, 2));
  }
  const prof = JSON.parse(readFileSync(path, "utf8"));
  const out = join(cfg.results_dir, session, prof.profile_id, "profile.json");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(prof, null, 2));
  return prof;
}

export const isDevSession = (s: string) => s.startsWith("dev-") || s === "wsl-dev";

export function requireIsolation(cfg: core.Cfg, allowUnisolated: boolean | undefined, session: string): string {
  const state = core.isolationState(cfg);
  if (state) return state;
  if (allowUnisolated && !isDevSession(session)) {
    die("--allow-unisolated is for local development only: use it with --session dev-<name> " +
      "(those results are never committed and never eligible)");
  }
  if (allowUnisolated) {
    log("WARNING: isolation rules NOT loaded; results are marked isolation=none and never eligible");
    return "none";
  }
  die("isolation rules are not loaded (or not running as root).\n" +
    "  sudo node bench/bench.ts isolate apply\n" +
    "Use --allow-unisolated (with --session dev-<name>) only for local development.");
}

/**
 * Did this W6 run clear `rt` to run workloads on this machine right now?
 *
 * Zero failed checks, except that a reference runtime (runc) may fail only
 * kernel_identity, which it fails by design (it shares the host kernel).
 * Reference runtimes stay ineligible either way (summary.ts).
 */
export function w6GateOk(res: Record<string, any>, rt: string, reference: string[]): boolean {
  const st = res.selftest ?? {};
  if (res.status !== "ok" || !st.checks?.length) return false;
  const allowed = reference.includes(rt) ? new Set(["kernel_identity"]) : new Set<string>();
  return st.checks.filter((c: any) => c.outcome === "fail").every((c: any) => allowed.has(c.check));
}

/** The cell runners, swappable in tests (a fake runner proves the gate logic without Docker). */
export const cellRunners = {
  selftest: core.runSelftestCell,
  startup: core.runStartupCell,
  steps: core.runStepsCell,
  linkMbps: (dev: string | null) => host.linkInfo(dev).link_mbps ?? null,
  now: () => new Date().toISOString().slice(0, 19),
};

/**
 * Run cells in order. W6 cells gate their runtime (fail closed):
 *
 * - W6 always runs again, in every invocation, never reused from an earlier
 *   result: Wi-Fi, Docker or firewall state may have changed since.
 * - A runtime runs workload cells only after a W6 in THIS invocation
 *   cleared it. Workloads install third-party dependencies on a machine on
 *   a home LAN, so a sandbox that failed the self-test runs nothing.
 * `alreadyCleared`: runtimes a W6 cleared earlier in this SAME invocation
 * (the extra-repeats pass after the main one). Returns the set of runtimes
 * that W6 cleared, including those.
 */
export async function runCells(cfg: core.Cfg, a: Args, cells: core.Cell[], prof: Record<string, any>, iso: string,
  gateway: string, netDev: string | null, alreadyCleared: Set<string> = new Set()): Promise<Set<string>> {
  const reference = Object.entries<any>(cfg.runtimes).filter(([, v]) => v.reference_only).map(([k]) => k);
  const baseCommon = { profile_id: prof.profile_id, profile: prof, isolation: iso, session: a.session, reference_runtimes: reference };
  const total = cells.length;
  const cleared = new Set<string>(alreadyCleared), refused = new Set<string>();
  for (let i = 0; i < cells.length; i++) {
    const [rt, st, wname, n] = cells[i];
    const path = core.resultPath(cfg, a.session, prof.profile_id, rt, st, wname, n);
    const w = cfg.workloads[wname];
    const isW6 = w.kind === "selftest";
    if (!isW6 && !cleared.has(rt)) {
      if (!refused.has(rt)) {
        log(`skipping every ${rt} workload: no passing W6 self-test in this run`);
        refused.add(rt);
      }
      continue;
    }
    if (existsSync(path) && !a.rerun && !isW6) {
      const old = core.readJson(path) ?? {};
      if (old.status === "ok" || !a.rerunFailed) continue;
    }
    core.requireStillIsolated(cfg, iso, `${wname} ${st} ${rt} run ${n}`);
    log(`[${i + 1}/${total}] ${wname} ${st} ${rt} run ${n}`);
    const rtCfg = cfg.runtimes[rt];
    const base = {
      ...baseCommon, runtime: rt, runtime_docker: rtCfg.docker_runtime, runtime_flags: rtCfg.flags ?? "",
      cache_state: st, scratch: "ssd-dir", workload: wname, workload_title: w.title ?? null,
      workload_commit: w.repo ? cfg.repos[w.repo].commit : null, run: n, started_at: cellRunners.now(),
      link_mbps: cellRunners.linkMbps(netDev),
    };
    let res: Record<string, any>;
    try {
      if (w.kind === "selftest") res = await cellRunners.selftest(cfg, rt, wname, netDev, gateway);
      else if (w.kind === "startup") res = await cellRunners.startup(cfg, rt, wname, netDev);
      else res = await cellRunners.steps(cfg, rt, st, wname, netDev);
    } catch (e) {
      if (e instanceof core.MissingInput) { log(`  skipped: ${e.message}`); continue; }
      throw e;
    }
    core.writeResult(path, base, res);
    let extra = res.failed_step ? ` (${res.failed_step})` : "";
    if (w.kind === "selftest") {
      extra = ` passed=${res.passed ? "True" : "False"}`;
      if (w6GateOk(res, rt, reference)) cleared.add(rt);
      else {
        cleared.delete(rt); // a later failing W6 withdraws an earlier clearance
        const fails = (res.selftest?.checks ?? []).filter((c: any) => c.outcome === "fail").map((c: any) => c.check);
        log(`  W6 FAILED for ${rt} (${fails.join(", ") || res.status}): none of its workloads will run`);
      }
    }
    log(`  -> ${res.status}${extra} in ${res.total_s}s`);
  }
  return cleared;
}

// ------------------------------------------------------------------ subcommands

async function cmdProfile(cfg: core.Cfg, a: Args) {
  const prof = await loadProfile(cfg, a.session, true, !a.noFio);
  console.log(JSON.stringify(prof, null, 2));
}

function cmdPrepare(cfg: core.Cfg, a: Args) {
  if (!a.skipImages) core.buildImages(cfg);
  if (!a.skipRepos) core.mirrorRepos(cfg);
  const gw = core.ensureNetwork(cfg);
  log(`network ${cfg.network.name} ready, gateway ${gw}`);
}

function cmdIsolate(cfg: core.Cfg, a: Args): number {
  if (a.action === "apply") {
    core.ensureNetwork(cfg);
    core.applyIsolation();
  }
  const state = core.isolationState(cfg);
  console.log(state ? "isolation: loaded" : "isolation: NOT loaded");
  return a.action === "check" && !state ? 1 : 0;
}

const selftestNames = (cfg: core.Cfg) => Object.entries<any>(cfg.workloads).filter(([, v]) => v.kind === "selftest").map(([k]) => k);

async function cmdSeed(cfg: core.Cfg, a: Args) {
  const iso = requireIsolation(cfg, a.allowUnisolated, a.session);
  const gateway = core.ensureNetwork(cfg);
  const [netDev] = host.defaultRoute();
  // Seed runs install third-party dependencies under runc: run the W6
  // self-test for runc first and stop unless it clears it (fail closed).
  const prof = await loadProfile(cfg, a.session);
  a.rerun = false; a.rerunFailed = false;
  const cleared = await runCells(cfg, a, selftestNames(cfg).map((n) => ["runc", "-", n, 1] as core.Cell), prof, iso, gateway, netDev);
  if (!cleared.has("runc")) die("W6 self-test did not clear runc: not seeding (fail closed)");
  for (const w of a.workloads ?? []) await core.makeSeeds(cfg, w, netDev, iso);
}

async function cmdRun(cfg: core.Cfg, a: Args, only: string[] | null = null) {
  const iso = requireIsolation(cfg, a.allowUnisolated, a.session);
  const gateway = core.ensureNetwork(cfg);
  const prof = await loadProfile(cfg, a.session);
  const [netDev] = host.defaultRoute();
  const runtimes = core.availableRuntimes(cfg, a.runtimes?.length ? a.runtimes : Object.keys(cfg.runtimes));
  let workloads = only ?? (a.workloads?.length ? a.workloads : Object.keys(cfg.workloads));
  // The self-test always runs first for each runtime (it gates the rest).
  const selftests = selftestNames(cfg);
  workloads = [...selftests, ...workloads.filter((w) => !selftests.includes(w))];
  const states = a.cache?.length ? a.cache : ["C0", "C1", "C2"];
  const repeats = a.repeats ?? cfg.repeats ?? 3;
  const cells = core.buildCells(cfg, runtimes, workloads, states, repeats, a.orderSeed ?? 20261118);
  log(`${cells.length} cells; runtimes ${JSON.stringify(runtimes)}; session ${a.session}; isolation ${iso}`);
  const cleared = await runCells(cfg, a, cells, prof, iso, gateway, netDev);

  // Noisy groups (spread over max_spread) get extra runs up to repeats + extra_repeats.
  if (!only && !a.noExtra) {
    const extra = noisyExtraCells(summary.load(cfg.results_dir, a.session), prof.profile_id, repeats,
      cfg.max_spread ?? 0.10, cfg.extra_repeats ?? 2);
    if (extra.length) {
      log(`${extra.length} extra runs for noisy groups (spread > ${pyFixed((cfg.max_spread ?? 0.10) * 100, 0)}%)`);
      // Same invocation, so the W6 clearance from the main pass still holds
      // (no W6 cells are in `extra`; without this every extra cell was skipped).
      await runCells(cfg, a, extra, prof, iso, gateway, netDev, cleared);
    }
  }
}

/** Cells to add for groups whose spread is over `maxSpread` after the base repeats. */
export function noisyExtraCells(rs: Record<string, any>[], profileId: string, baseN: number, maxSpread: number, extraRepeats: number): core.Cell[] {
  const groups = new Map<string, number[]>();
  for (const r of rs) {
    if (r.workload !== "W6" && r.status === "ok" && r.profile_id === profileId) {
      const k = JSON.stringify([r.runtime, r.cache_state, r.workload]);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(r.total_s);
    }
  }
  const extra: core.Cell[] = [];
  for (const [k, totals] of groups) {
    const [rt, st, wl] = JSON.parse(k);
    if (totals.length >= baseN && core.spread(totals) > maxSpread) {
      for (let n = baseN + 1; n <= baseN + extraRepeats; n++) extra.push([rt, st, wl, n]);
    }
  }
  return extra;
}

function cmdSummarize(cfg: core.Cfg, a: Args) {
  const text = summary.summarize(summary.load(cfg.results_dir, a.session));
  if (a.out) {
    writeFileSync(a.out, text);
    log(`wrote ${a.out}`);
  }
  console.log(text);
}

const USAGE = `usage: bench.ts [--config CONFIG] [--session SESSION]
                {profile,prepare,isolate,seed,run,selftest,summarize} ...`;

export async function main(argv: string[]): Promise<number> {
  let a: Args;
  try {
    a = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    if (e.message === "help") {
      const doc = readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, "");
      console.log(`${USAGE}\n\n${doc.trim()}`);
      return 0;
    }
    process.stderr.write(`${USAGE}\nbench.ts: error: ${e.message}\n`);
    return 2;
  }
  core.installSignalCleanup();
  try {
    const cfg = core.loadConfig(a.config);
    if (a.cmd === "run" || a.cmd === "seed" || a.cmd === "selftest") {
      // One run at a time per machine; then remove what a crashed or killed
      // earlier run left behind (containers, scratch). Safe only under the lock.
      core.acquireLock(cfg);
      core.sweepLeftovers(cfg);
    }
    switch (a.cmd) {
      case "profile": await cmdProfile(cfg, a); break;
      case "prepare": cmdPrepare(cfg, a); break;
      case "isolate": return cmdIsolate(cfg, a);
      case "seed": await cmdSeed(cfg, a); break;
      case "run": await cmdRun(cfg, a); break;
      case "selftest":
        a.workloads = null; a.cache = null; a.noExtra = true;
        await cmdRun(cfg, a, selftestNames(cfg));
        break;
      case "summarize": cmdSummarize(cfg, a); break;
    }
    return 0;
  } catch (e) {
    // Messages can carry job-derived text: printed only as printable text.
    if (e instanceof Exit) { process.stderr.write(`${printable(e.message)}\n`); return 1; }
    throw e;
  } finally {
    core.releaseLock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
