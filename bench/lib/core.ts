/**
 * The benchmark harness: config, the matrix, running one cell, writing results.
 *
 * One "cell" = (runtime, cache state, workload, run number). Every cell runs in
 * a fresh job container with the same hardened flags the rack will use, on the
 * isolated bridge, and writes one JSON result file (TEST-PLAN-M2.md "Results
 * format"). Results that already exist are skipped, so a long matrix can be
 * stopped and resumed.
 *
 * Testability: everything that touches the machine goes through `deps`
 * (commands, root check, the cell runners), so tests swap in fakes.
 */

import { spawn } from "node:child_process";
import {
  chmodSync, chownSync, closeSync, constants as FS, existsSync, fstatSync, lstatSync,
  mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as host from "./host.ts";
import { die, Exit, isRoot, log, median, printable, pyFixed, pyRound, read, sh, sleep, TimeoutExpired, type ShResult } from "./util.ts";

export const BENCH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SCHEMA = 1;
export const NFT_TABLE = ["inet", "sdrr_bench"] as const;
export const NFT_MARKER = "sdrr-bench v2";
// Must match blocked4 in isolation/sdrr-bench.nft and the lan-deny table in
// docs/NETWORK-ISOLATION.md. isolationState() refuses a loaded table that
// lacks any of them.
export const NFT_BLOCKED4 = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4"];

// The node binary inside the bench image (images/base.Dockerfile installs it
// at /opt/node22) and the in-container scripts (bench/container, mounted at /bench).
export const CONTAINER_NODE = "/opt/node22/bin/node";

/** Seams for tests. Production code always calls these through `deps`. */
export const deps = {
  sh: (cmd: string[], opts?: Parameters<typeof sh>[1]): ShResult => sh(cmd, opts),
  isRoot: (): boolean => isRoot(),
};

export type Cfg = Record<string, any>;

// ------------------------------------------------------------------ cleanup on signals

/**
 * Containers (by NAME) and scratch directories that exist right now. Every
 * path that creates one also removes it in a `finally`; this registry covers
 * the case a `finally` can't: a signal, which in Node ends the process without
 * running them. Containers are registered by name BEFORE `docker run`, so a
 * run that dies half-way (created but not started, or the CLI interrupted)
 * is still removed. Rule 1: nothing outlives its job.
 */
export const live = { containers: new Set<string>(), scratch: new Set<string>(), lock: null as string | null };
let handlersInstalled = false;

/** Every bench container is named with this prefix (dockerRunArgs). */
export const CONTAINER_PREFIX = "sdrr-bench-";

export function installSignalCleanup(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  const cleanup = (sig: string, code: number) => {
    for (const name of live.containers) deps.sh(["docker", "rm", "-f", name], { check: false, capture: true });
    for (const p of live.scratch) { try { rmSync(p, { recursive: true, force: true }); } catch { /* best effort */ } }
    releaseLock();
    process.stderr.write(`\n${sig}: removed ${live.containers.size} container(s) and ${live.scratch.size} scratch dir(s)\n`);
    process.exit(code);
  };
  process.on("SIGINT", () => cleanup("SIGINT", 130));
  process.on("SIGTERM", () => cleanup("SIGTERM", 143));
  // The ssh session to s5 dropping sends SIGHUP; Node's default would exit
  // without cleaning up, leaving the job running untimed.
  process.on("SIGHUP", () => cleanup("SIGHUP", 129));
}

/** Is `pid` a running process? (Signal 0 checks without sending anything.) */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/**
 * One bench run per machine at a time: workdir/bench.lock holds the pid.
 * Needed so the startup sweep below can't remove another run's containers.
 * A lock left by a dead process (crash, kill -9) is taken over.
 */
export function acquireLock(cfg: Cfg, pid = process.pid): void {
  mkdirSync(cfg.workdir, { recursive: true });
  const path = join(cfg.workdir, "bench.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
      writeSync(fd, `${pid}\n`);
      closeSync(fd);
      live.lock = path;
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const holder = Number.parseInt(read(path), 10);
      if (pidAlive(holder)) die(`another bench run is active (pid ${holder}, ${path}); wait for it or stop it first`);
      log(`removing a stale lock from pid ${Number.isInteger(holder) ? holder : "?"} (${path})`);
      rmSync(path, { force: true });
    }
  }
  die(`couldn't take the lock ${path}`);
}

export function releaseLock(): void {
  if (live.lock) { rmSync(live.lock, { force: true }); live.lock = null; }
}

/**
 * Remove what an earlier run left behind (it crashed, was killed -9, or lost
 * power): every container named sdrr-bench-* and every directory under
 * workdir/scratch. Only safe while holding the lock (acquireLock), which
 * guarantees no other run owns them. Returns what was removed.
 */
export function sweepLeftovers(cfg: Cfg): { containers: string[]; scratch: string[] } {
  const ps = deps.sh(["docker", "ps", "-a", "--filter", `name=^${CONTAINER_PREFIX}`, "--format", "{{.Names}}"], { check: false, capture: true });
  // Docker's name filter is a substring/regex match: keep only exact prefix hits.
  const containers = ps.code === 0 ? ps.stdout.split("\n").map((s) => s.trim()).filter((s) => s.startsWith(CONTAINER_PREFIX)) : [];
  for (const name of containers) deps.sh(["docker", "rm", "-f", name], { check: false, capture: true });
  const scratchRoot = join(cfg.workdir, "scratch");
  const scratch: string[] = [];
  if (existsSync(scratchRoot)) {
    for (const e of readdirSync(scratchRoot)) {
      const p = join(scratchRoot, e);
      if (removeScratch(p)) scratch.push(p);
    }
  }
  if (containers.length || scratch.length) {
    log(`removed leftovers from an earlier run: ${containers.length} container(s) ${JSON.stringify(containers)}, ` +
      `${scratch.length} scratch dir(s)`);
  }
  return { containers, scratch };
}

// ------------------------------------------------------------------ config

/** Home of `user` from /etc/passwd (Python's os.path.expanduser("~user")). */
export function homeOf(user: string, passwd = read("/etc/passwd")): string | null {
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f[0] === user && f.length >= 6) return f[5];
  }
  return null;
}

/** '~' means the invoking user's home, even under sudo. */
export function expandUser(path: string, env = process.env): string {
  if (!path.startsWith("~")) return path;
  const user = env.SUDO_USER;
  const home = (user && homeOf(user)) || os.homedir();
  return home + path.slice(1);
}

export function loadConfig(path: string): Cfg {
  const cfg = JSON.parse(readFileSync(path, "utf8"));
  cfg.workdir = expandUser(cfg.workdir);
  if (!isAbsolute(cfg.results_dir)) cfg.results_dir = join(BENCH_DIR, cfg.results_dir);
  for (const [name, w] of Object.entries<any>(cfg.workloads)) {
    w.kind ??= "steps";
    if (w.kind === "steps" && w.repo && !(w.repo in cfg.repos)) die(`config: workload ${name} uses unknown repo ${w.repo}`);
  }
  return cfg;
}

// ------------------------------------------------------------------ preparation

/** Why an inspected Docker network doesn't match what the bench needs ([] = fine). */
export function networkProblems(info: any, n: Cfg): string[] {
  const problems: string[] = [];
  if (info?.Options?.["com.docker.network.bridge.enable_icc"] !== "false") problems.push("inter-container traffic (ICC) is not disabled");
  if (info?.EnableIPv6) problems.push("IPv6 is enabled");
  const subnets = (info?.IPAM?.Config ?? []).map((c: any) => c.Subnet);
  if (subnets.length !== 1 || subnets[0] !== n.subnet) problems.push(`subnets are ${JSON.stringify(subnets)}, expected ["${n.subnet}"]`);
  return problems;
}

/** Create the bench network if needed and return its gateway. Refuses a network that isn't safe. */
export function ensureNetwork(cfg: Cfg): string {
  const n = cfg.network;
  const exists = deps.sh(["docker", "network", "inspect", n.name], { check: false, capture: true }).code === 0;
  if (!exists) {
    log(`creating docker network ${n.name} (bridge ${n.bridge}, ICC off, no IPv6)`);
    deps.sh(["docker", "network", "create", "--driver", "bridge", "--subnet", n.subnet,
      "-o", `com.docker.network.bridge.name=${n.bridge}`,
      "-o", "com.docker.network.bridge.enable_icc=false", n.name], { capture: true });
  }
  const info = JSON.parse(deps.sh(["docker", "network", "inspect", n.name], { capture: true }).stdout)[0];
  const bridge = info?.Options?.["com.docker.network.bridge.name"];
  if (bridge !== n.bridge) {
    die(`network ${n.name} uses bridge ${JSON.stringify(bridge ?? null)}, expected "${n.bridge}": ` +
      "the nftables rules match on the bridge name, so remove and recreate it");
  }
  // An existing network is reused, so check the properties the isolation relies
  // on instead of trusting whoever created it (fail closed).
  const problems = networkProblems(info, n);
  if (problems.length) {
    die(`network ${n.name} is not safe to use: ${problems.join("; ")}.\n` +
      `  docker network rm ${n.name}   (then run the command again to recreate it)`);
  }
  return info.IPAM.Config[0].Gateway;
}

export function buildImages(cfg: Cfg): void {
  for (const img of Object.values<any>(cfg.images)) {
    if (img.build) {
      log(`building image ${img.tag} from ${img.build}`);
      deps.sh(["docker", "build", "-t", img.tag, "-f", join(BENCH_DIR, img.build), join(BENCH_DIR, "images")]);
    } else {
      log(`pulling image ${img.pull}`);
      deps.sh(["docker", "pull", img.pull]);
    }
  }
}

export function imageRef(cfg: Cfg, name: string): string {
  const img = cfg.images[name];
  return img.tag ?? img.pull;
}

/**
 * Bare mirrors under workdir/repos, made with the invoking user's own git
 * credentials. Jobs clone from these read-only, so checkout never touches
 * the network and no credential ever enters a container.
 */
export function mirrorRepos(cfg: Cfg): void {
  const reposDir = join(cfg.workdir, "repos");
  mkdirSync(reposDir, { recursive: true });
  for (const [name, r] of Object.entries<any>(cfg.repos)) {
    const dest = join(reposDir, `${name}.git`);
    if (existsSync(dest)) {
      log(`updating mirror ${name}`);
      deps.sh(["git", "-C", dest, "remote", "update", "--prune"]);
    } else {
      log(`mirroring ${r.url} -> ${dest}`);
      deps.sh(["git", "clone", "--mirror", r.url, dest]);
    }
    if (deps.sh(["git", "-C", dest, "cat-file", "-e", `${r.commit}^{commit}`], { check: false }).code !== 0) {
      die(`repo ${name}: pinned commit ${r.commit} is not in the mirror`);
    }
    log(`  ${name} @ ${r.commit.slice(0, 12)} ok`);
  }
}

// ------------------------------------------------------------------ isolation

/**
 * 'nft' if the sdrr-bench table is loaded AND enforces what the config
 * needs (checked before every cell), else null.
 *
 * A table that is loaded but wrong (old version, other bridge name, missing
 * range or rule) stops the harness: results labelled "nft" must really have
 * run behind these rules.
 */
export function isolationState(cfg: Cfg): "nft" | null {
  if (!deps.isRoot()) return null;
  const out = deps.sh(["nft", "list", "table", ...NFT_TABLE], { check: false, capture: true });
  if (out.code !== 0 || !out.stdout.includes(NFT_MARKER)) return null;
  const problems = nftProblems(out.stdout, cfg);
  if (problems.length) {
    die("nftables table inet sdrr_bench is loaded but doesn't match the config: " +
      problems.join("; ") + "\n  sudo node bench/bench.ts isolate apply");
  }
  return "nft";
}

/** Map 'set <name>' / 'chain <name>' to the text inside its braces, from `nft list table`. */
export function nftBlocks(text: string): Record<string, string> {
  const blocks: Record<string, string> = {};
  let name: string | null = null, depth = 0, buf: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(set|chain)\s+(\S+)\s*\{/.exec(line);
    if (name === null && m) { name = `${m[1]} ${m[2]}`; depth = 0; buf = []; }
    if (name !== null) {
      buf.push(line);
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      if (depth <= 0) { blocks[name] = buf.join("\n"); name = null; }
    }
  }
  return blocks;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The members of a set block's `elements = { a, b, ... }` (may span lines), trimmed. */
export function nftSetElements(block: string): string[] {
  const m = /elements\s*=\s*\{([^}]*)\}/.exec(block);
  return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
}

/** Statements that end or divert a chain: any of these could skip the drops. */
const NFT_VERDICTS = /\b(?:accept|jump|goto|return|queue|continue)\b/;

/**
 * What's wrong with the loaded table compared with the config ([] = fine).
 *
 * Strict on purpose, because "loaded" is what labels results "nft":
 *   - blocked4 contains every lan-deny range (extra ranges are stricter: fine);
 *   - resolvers4 is EXACTLY config 'dns' (an extra resolver is a DNS leak);
 *   - each chain has its hook line and its drop rules in their exact form
 *     (only the counter values may differ), so a narrowed copy
 *     (`... tcp dport 9 ... drop`) doesn't count as the rule;
 *   - the two chains contain NOTHING else: an `accept`, `jump`, `goto` or
 *     `return` before the drops would end the chain and skip them, so any
 *     line that isn't an expected one is refused.
 */
export function nftProblems(text: string, cfg: Cfg): string[] {
  const b = nftBlocks(text);
  const problems: string[] = [];
  const blocked = new Set(nftSetElements(b["set blocked4"] ?? ""));
  for (const c of NFT_BLOCKED4) if (!blocked.has(c)) problems.push(`blocked4 lacks ${c}`);
  const resolvers = new Set(nftSetElements(b["set resolvers4"] ?? ""));
  for (const ip of cfg.dns) if (!resolvers.has(ip)) problems.push(`resolvers4 lacks ${ip} (config 'dns')`);
  for (const ip of resolvers) if (!cfg.dns.includes(ip)) problems.push(`resolvers4 has ${ip}, which isn't in config 'dns'`);

  const bridge: string = cfg.network.bridge;
  const br = esc(bridge);
  const C = "counter packets \\d+ bytes \\d+";
  const hook = (h: string) => `type filter hook ${h} priority filter - 10; policy accept;`;
  // [chain, exact line regex (anchored), what it is]
  const needed: Array<["forward" | "input", string, string]> = [
    ["forward", esc(hook("forward")), "forward hook"],
    ["input", esc(hook("input")), "input hook"],
    ["forward", `iifname "${br}" oifname "${br}" ${C} drop`, "job-to-job drop"],
    ["forward", `iifname "${br}" meta nfproto ipv6 ${C} drop`, "IPv6 drop (out)"],
    ["forward", `iifname "${br}" ip daddr @blocked4 ${C} drop`, "blocked ranges drop"],
    ["forward", `iifname "${br}" meta l4proto \\{ tcp, udp \\} th dport \\{ 53, 853 \\} ip daddr != @resolvers4 ${C} drop`, "DNS-only-to-resolvers drop"],
    ["forward", `oifname "${br}" meta nfproto ipv6 ${C} drop`, "IPv6 drop (in)"],
    ["forward", `oifname "${br}" ip saddr @blocked4 ${C} drop`, "inbound-from-private drop"],
    ["input", `iifname "${br}" ${C} drop`, "job-to-host drop"],
  ];
  for (const chain of ["forward", "input"] as const) {
    // The chain's statement lines: everything inside its braces but the braces.
    const lines = (b[`chain ${chain}`] ?? "").split("\n").slice(1, -1).map((l) => l.trim()).filter(Boolean);
    const rules = needed.filter(([c]) => c === chain).map(([, rx, what]) => ({ re: new RegExp(`^${rx}$`), what }));
    for (const { re, what } of rules) {
      if (!lines.some((l) => re.test(l))) problems.push(`missing ${what} for bridge '${bridge}'`);
    }
    for (const l of lines) {
      if (rules.some(({ re }) => re.test(l))) continue;
      // The hook line's "policy accept;" is the only allowed verdict word.
      const verdict = NFT_VERDICTS.exec(l);
      problems.push(verdict
        ? `chain ${chain} has a '${verdict[0]}' statement, which can skip the drops (bridge '${bridge}'): ${l}`
        : `chain ${chain} has an unexpected rule (bridge '${bridge}'): ${l}`);
    }
  }
  return problems;
}

/**
 * Before each cell (and each seed run): if this run is isolated, the rules
 * must still be loaded and right; otherwise stop (fail closed). `iso` is
 * "none" only in dev sessions run with --allow-unisolated.
 */
export function requireStillIsolated(cfg: Cfg, iso: string, what: string): void {
  if (iso !== "none" && isolationState(cfg) !== "nft") {
    die(`isolation rules disappeared mid-run (before ${what}): stopping (fail closed)`);
  }
}

export function applyIsolation(): void {
  if (!deps.isRoot()) die("loading nftables rules needs root: sudo node bench/bench.ts isolate apply");
  deps.sh(["nft", "-f", join(BENCH_DIR, "isolation", "sdrr-bench.nft")]);
  log("nftables table inet sdrr_bench loaded");
}

// ------------------------------------------------------------------ the matrix

export function availableRuntimes(cfg: Cfg, wanted: string[]): string[] {
  const info = JSON.parse(deps.sh(["docker", "info", "--format", "{{json .Runtimes}}"], { capture: true }).stdout);
  const out: string[] = [];
  for (const rt of wanted) {
    const dockerName = cfg.runtimes[rt].docker_runtime;
    if (dockerName in info) out.push(rt);
    else log(`skipping runtime ${rt}: Docker has no runtime named '${dockerName}'`);
  }
  return out;
}

export function cacheStatesFor(w: Cfg, wantedStates: string[]): string[] {
  return "cache" in w ? wantedStates.filter((s) => s === "C0" || s in w.cache) : ["-"];
}

export type Cell = [runtime: string, state: string, workload: string, run: number];

/** A small seeded PRNG (mulberry32): the same seed always gives the same order. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Selftests first (they gate every runtime), then everything else shuffled
 * so time-of-day and heat don't line up with one runtime. (The order differs
 * from the Python harness for the same seed; results are keyed by cell, so
 * resuming a session is unaffected.)
 */
export function buildCells(cfg: Cfg, runtimes: string[], workloads: string[], states: string[], repeats: number, seed: number): Cell[] {
  const gate: Cell[] = [], rest: Cell[] = [];
  for (const rt of runtimes) {
    for (const wname of workloads) {
      const w = cfg.workloads[wname];
      if (w.kind === "selftest") { gate.push([rt, "-", wname, 1]); continue; }
      for (const st of cacheStatesFor(w, states)) for (let n = 1; n <= repeats; n++) rest.push([rt, st, wname, n]);
    }
  }
  const rnd = seededRandom(seed);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...gate, ...rest];
}

export function resultPath(cfg: Cfg, session: string, profileId: string, rt: string, state: string, wname: string, n: number): string {
  return join(cfg.results_dir, session, profileId, rt, state, `${wname}-${n}.json`);
}

// ------------------------------------------------------------------ running one container

/** --memory (host RAM minus the reserve, at least 1 GiB) and --cpus for every job. */
export function jobLimits(cfg: Cfg, memTotalKb = host.meminfo().MemTotal ?? 0, cpuCount = os.cpus().length): [string, string] {
  const j = cfg.job;
  let mem = j.memory ?? "auto";
  if (mem === "auto") {
    const total = memTotalKb / 1024 / 1024; // GiB
    mem = `${pyFixed(Math.max(1.0, total - (j.reserve_gib ?? 1.5)), 1)}g`;
  }
  let cpus = j.cpus ?? "auto";
  if (cpus === "auto") cpus = String(cpuCount);
  return [mem, String(cpus)];
}

/** "uid:gid" -> [uid, gid]. */
export function parseUser(user: string): [number, number] {
  const m = /^(\d+):(\d+)$/.exec(user ?? "");
  if (!m) die(`config: job user must be "uid:gid", got ${JSON.stringify(user)}`);
  return [parseInt(m[1], 10), parseInt(m[2], 10)];
}

// The directories in a job's scratch that the job itself writes to.
const WRITABLE_SCRATCH = ["work", "work/home", "work/out", "work/out/metrics", "tmp"];

/** Fresh scratch for one job (docs/SANDBOX.md): /work and /tmp, on disk, never tmpfs. */
export function makeScratch(cfg: Cfg, runId: string): string {
  const base = join(cfg.workdir, "scratch", runId);
  for (const sub of ["work/home", "work/out/metrics", "tmp", "job"]) mkdirSync(join(base, sub), { recursive: true });
  live.scratch.add(base);
  if (deps.isRoot()) {
    // The job runs as job.user (not the owner's account, not root): it owns
    // its scratch. job/ is read-only for it (mounted :ro) and holds job.json.
    const [uid, gid] = parseUser(cfg.job.user);
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) { chownSync(join(d, e.name), uid, gid); walk(join(d, e.name)); }
      }
    };
    walk(base);
    chownSync(base, uid, gid);
  } else {
    // Local non-root development only: the job's uid can't write directories
    // owned by the invoking user, so open the writable ones up.
    for (const sub of WRITABLE_SCRATCH) chmodSync(join(base, sub), 0o777);
  }
  return base;
}

export function dockerRunArgs(cfg: Cfg, rt: string, runId: string, scratch: string, image: string, cmd: string[],
  o: { extraMounts?: Array<[string, string]>; user?: string; env?: Record<string, string>; rwMounts?: Array<[string, string]> } = {}): string[] {
  const [mem, cpus] = jobLimits(cfg);
  const j = cfg.job;
  const args = [
    "docker", "run", "-d", "--name", `sdrr-bench-${runId}`,
    "--runtime", cfg.runtimes[rt].docker_runtime,
    "--network", cfg.network.name, "--hostname", "sdrr-job",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", String(j.pids_limit ?? 4096), "--memory", mem, "--memory-swap", mem,
    "--cpus", cpus, "--user", o.user ?? j.user,
    "-e", "HOME=/work/home", "-e", "TMPDIR=/tmp",
    "-v", `${scratch}/work:/work`, "-v", `${scratch}/tmp:/tmp`,
    "-v", `${scratch}/job:/bench-job:ro`,
    "-v", `${join(BENCH_DIR, "container")}:/bench:ro`,
    "-v", `${join(cfg.workdir, "repos")}:/repos:ro`,
  ];
  for (const d of cfg.dns) args.push("--dns", d);
  for (const [src, dst] of o.extraMounts ?? []) args.push("-v", `${src}:${dst}:ro`);
  for (const [src, dst] of o.rwMounts ?? []) args.push("-v", `${src}:${dst}`); // writable, always inside this job's scratch
  for (const [k, v] of Object.entries(o.env ?? {})) args.push("-e", `${k}=${v}`);
  return [...args, image, ...cmd];
}

/**
 * The exit code `docker wait` printed. 0 stays 0 (the earlier `parseInt(...) || 1`
 * turned every success into 1); anything that isn't a plain non-negative
 * integer (empty output, an error message) is 1, never success.
 */
export function parseExitCode(out: string): number {
  const s = out.trim();
  const n = /^\d{1,10}$/.test(s) ? Number(s) : NaN;
  return Number.isInteger(n) ? n : 1;
}

/** `docker wait <container>` as an async child process, so the sampler keeps running meanwhile. */
export function dockerWait(container: string, timeoutMs: number): Promise<number | "timeout"> {
  return new Promise((resolveWait) => {
    const p = spawn("docker", ["wait", container], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    const timer = setTimeout(() => { p.kill(); resolveWait("timeout"); }, timeoutMs);
    p.on("close", () => { clearTimeout(timer); resolveWait(parseExitCode(out)); });
    p.on("error", () => { clearTimeout(timer); resolveWait(1); });
  });
}

/** The container name in `docker run ... --name <name> ...` args (dockerRunArgs always sets one). */
export function containerName(args: string[]): string {
  const i = args.indexOf("--name");
  const name = i >= 0 ? args[i + 1] : undefined;
  if (!name || !name.startsWith(CONTAINER_PREFIX)) die(`docker run args have no ${CONTAINER_PREFIX}* --name: refusing to start an untracked container`);
  return name;
}

/** Seams for the async parts: waiting on a container, and the host-side W6 probes (they touch the LAN). */
export const runDeps = { dockerWait, lanTargets: host.lanTargets, hostControlPorts: host.hostControlPorts };

/** Start a container, sample it until it exits, return [exit code, wall s, metrics]. */
export async function runContainer(cfg: Cfg, args: string[], timeoutS: number, netDev: string | null): Promise<[number, number, Record<string, unknown>]> {
  const sampler = new host.Sampler(netDev);
  const t0 = performance.now();
  // Registered by name BEFORE `docker run`: if the run dies half-way (the
  // container created but not started, the CLI interrupted, a signal), the
  // `finally` below or the signal handler still removes it.
  const name = containerName(args);
  live.containers.add(name);
  try {
    deps.sh(args, { capture: true });
    const pid = deps.sh(["docker", "inspect", "-f", "{{.State.Pid}}", name], { capture: true }).stdout.trim();
    if (/^\d+$/.test(pid) && pid !== "0") sampler.attach(host.cgroupDirForPid(pid));
    sampler.start();
    let code: number;
    let metrics: Record<string, unknown>;
    try {
      const r = await runDeps.dockerWait(name, (timeoutS + 120) * 1000);
      if (r === "timeout") {
        deps.sh(["docker", "kill", name], { check: false, capture: true });
        code = 124;
      } else code = r;
    } finally {
      // finish() also stops the sampling timer, which must happen on errors
      // too (a live interval would keep the process from exiting).
      metrics = sampler.finish();
    }
    const wall = (performance.now() - t0) / 1000;
    const logs = deps.sh(["docker", "logs", "--tail", "40", name], { check: false, capture: true });
    // The job writes this text (and could write escape sequences into it):
    // stored and printed only as printable text, capped.
    metrics.container_log_tail = printable(logs.stdout + logs.stderr, LOG_TAIL_MAX);
    return [code, wall, metrics];
  } finally {
    deps.sh(["docker", "rm", "-f", name], { check: false, capture: true });
    live.containers.delete(name);
  }
}

/** The most of the container log tail kept in a result. */
export const LOG_TAIL_MAX = 4000;

/**
 * Remove a scratch directory. Returns whether it's gone. Never throws: it runs
 * in `finally` blocks, where an error would hide the real one. As root (s5)
 * it always works; as a normal user (local dev) files the job's uid created
 * can't be removed, so it says how to clean up instead.
 */
export function removeScratch(path: string): boolean {
  live.scratch.delete(path);
  try {
    rmSync(path, { recursive: true, force: true });
    return true;
  } catch (e) {
    log(`  WARNING: couldn't remove ${path} (${(e as NodeJS.ErrnoException).code ?? e}): files the job's uid wrote ` +
      `need root to remove: sudo rm -rf ${path}`);
    return false;
  }
}

/**
 * The host path of `rel` inside a job's scratch directory, or null.
 *
 * The job owned this tree and the harness runs as root, so a symlink anywhere
 * on the way (`/work/out/metrics -> /root/.docker`, `node_modules ->
 * /home/<owner>/.ssh`) would make root read or archive a host file into
 * results, logs or seeds. So every component is lstat'ed: each must be a real
 * directory, the last a real file or directory as `kind` ("file", "dir" or
 * "any") says, and nothing may be a symlink.
 *
 * Race-free in practice: this only runs after the job's container has been
 * removed (runContainer ends with `docker rm -f`), so nothing is left that
 * could swap a path between the check and the use.
 */
export function scratchPath(scratch: string, rel: string, kind: "file" | "dir" | "any"): string | null {
  const parts = rel.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === "..")) return null;
  let cur = scratch;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    let st;
    try { st = lstatSync(cur); } catch { return null; } // not produced: normal for optional outputs
    if (st.isSymbolicLink()) {
      log(`  WARNING: ${rel} goes through a symlink the job created (${cur}); ignored. ` +
        "A job planting symlinks in its scratch is suspicious.");
      return null;
    }
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) return null;
    if (last) {
      const ok = (kind !== "dir" && st.isFile()) || (kind !== "file" && st.isDirectory());
      if (!ok) return null;
    }
  }
  return cur;
}

/** JSON from a job-written file, read safely (see scratchPath), no symlink followed, capped. */
export function readScratchJson(scratch: string, rel: string, maxBytes = 8 * 1024 * 1024): any {
  const path = scratchPath(scratch, rel, "file");
  if (!path) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) { log(`  WARNING: ${rel} is over ${maxBytes} bytes; ignored`); return null; }
    // Sized from fstat (not maxBytes for every file), plus one byte to notice
    // a file that grew after the stat.
    const buf = Buffer.alloc(st.size + 1);
    let got = 0, n = 0;
    while (got < buf.length && (n = readSync(fd, buf, got, buf.length - got, null)) > 0) got += n;
    if (got > st.size) { log(`  WARNING: ${rel} changed while being read; ignored`); return null; }
    return JSON.parse(buf.subarray(0, got).toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// ------------------------------------------------------------------ workloads

export function seedFile(cfg: Cfg, wname: string, state: string): string | null {
  for (const ext of [".tar.zst", ".tar.gz"]) {
    const p = join(cfg.workdir, "seeds", `${wname}-${state}${ext}`);
    if (existsSync(p)) return p;
  }
  return null;
}

export function artifactFile(cfg: Cfg, wname: string, name: string): string | null {
  const p = join(cfg.workdir, "seeds", `${wname}-${name}`);
  return existsSync(p) ? p : null;
}

/** A workload that can't run yet (missing seed/artifact): the cell is skipped, not failed. */
export class MissingInput extends Error {}

/** The job.json for a 'steps' workload, plus the extra read-only mounts. */
export function stepsJob(cfg: Cfg, wname: string, state: string): [Record<string, unknown>, Array<[string, string]>] {
  const w = cfg.workloads[wname];
  const job: Record<string, unknown> = {
    steps: w.steps, env: w.env ?? {}, path_prepend: w.path_prepend ?? [],
    timeout_s: Math.trunc((w.timeout_min ?? 60) * 60),
  };
  const mounts: Array<[string, string]> = [];
  if (w.repo) {
    const r = cfg.repos[w.repo];
    job.repo = { mirror: `/repos/${w.repo}.git`, commit: r.commit, dest: "/work/src" };
  }
  if (state === "C1" || state === "C2") {
    const sf = seedFile(cfg, wname, state);
    if (!sf) throw new MissingInput(`no seed for ${wname} ${state}: run \`bench.ts seed ${wname}\` first`);
    const ext = sf.endsWith(".zst") ? ".tar.zst" : ".tar.gz";
    job.seed = `/seed/seed${ext}`;
    mounts.push([sf, `/seed/seed${ext}`]);
  }
  for (const a of w.artifacts_in ?? []) {
    const f = artifactFile(cfg, a.from, a.name);
    if (!f) throw new MissingInput(`${wname} needs artifact ${a.name} from ${a.from}: run \`bench.ts seed ${a.from}\``);
    mounts.push([f, a.mount]);
  }
  return [job, mounts];
}

const runId = () => randomBytes(5).toString("hex");

// ------------------------------------------------------------------ job outputs, checked

/** The statuses runsteps.ts writes when it finishes. "running" means it never finished. */
const STATUSES = new Set(["ok", "failed", "timeout"]);
/** Steps/phases runsteps.ts adds itself, before the workload's own steps. */
const BUILTIN_STEPS = ["checkout", "cache_restore"];
const own = (o: unknown, k: string) => typeof o === "object" && o !== null && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, k);

/**
 * phases.json as written by the job, reduced to what the config allows.
 *
 * The job runs as the same uid in the same container as runsteps.ts, so it
 * can rewrite this file after runsteps' last write. So:
 *   - status: only ok / failed / timeout; any other value is "failed";
 *     absent = null (the caller then goes by the exit code);
 *   - failed_step: only a step name from the config (or a built-in step);
 *   - phases / steps: only configured names, only finite numbers >= 0.
 * Nothing else from the file survives.
 */
export function sanitizePhases(raw: unknown, w: Cfg): {
  status: string | null; failed_step: string | null; phases: Record<string, number>; steps: Record<string, number>;
} {
  const steps: Array<{ name: string; phase?: string }> = Array.isArray(w?.steps) ? w.steps : [];
  const stepNames = new Set([...BUILTIN_STEPS, ...steps.map((s) => s.name)]);
  const phaseNames = new Set([...BUILTIN_STEPS, ...steps.map((s) => s.phase ?? s.name)]);
  const pick = (obj: unknown, names: Set<string>) => {
    const out: Record<string, number> = {};
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return out;
    for (const k of Object.keys(obj)) {
      const v = (obj as Record<string, unknown>)[k];
      if (names.has(k) && typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
    }
    return out;
  };
  const r = raw as Record<string, unknown> | null;
  const rawStatus = own(r, "status") ? r!.status : undefined;
  const status = rawStatus === undefined ? null : (typeof rawStatus === "string" && STATUSES.has(rawStatus) ? rawStatus : "failed");
  const fs = own(r, "failed_step") ? r!.failed_step : null;
  return {
    status,
    failed_step: typeof fs === "string" && stepNames.has(fs) ? fs : null,
    phases: pick(own(r, "phases") ? r!.phases : null, phaseNames),
    steps: pick(own(r, "steps") ? r!.steps : null, stepNames),
  };
}

/** At most this many metrics files are read (the job controls how many exist). */
export const METRICS_MAX_FILES = 64;
/** Metrics file names become keys in committed results: plain names only. */
export const METRICS_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** work/out/metrics/*: fio numbers per file, with the name and count checked. */
export function readMetrics(scratch: string): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  const mdir = scratchPath(scratch, "work/out/metrics", "dir");
  if (!mdir) return extra;
  const names = readdirSync(mdir).sort();
  const ok = names.filter((n) => METRICS_NAME_RE.test(n));
  const skipped = names.length - ok.length;
  if (skipped) log(`  WARNING: ignored ${skipped} metrics file(s) with unexpected names`);
  if (ok.length > METRICS_MAX_FILES) log(`  WARNING: ${ok.length} metrics files; reading only the first ${METRICS_MAX_FILES}`);
  for (const fn of ok.slice(0, METRICS_MAX_FILES)) {
    extra[fn] = summarizeMetricFile(readScratchJson(scratch, `work/out/metrics/${fn}`));
  }
  return extra;
}

/** The most of a job.log kept on the host. */
export const JOB_LOG_MAX = 16 * 1024 * 1024;

/**
 * Copy work/out/job.log to `dest` without trusting it: only a real file
 * (scratchPath, O_NOFOLLOW), to a NEW file (O_EXCL, O_NOFOLLOW) with mode
 * 0644 whatever the source's mode (as root, a copy could otherwise keep a
 * setuid bit the job set), and at most `maxBytes` (then a truncation note).
 * Returns the bytes copied, or null if there was nothing safe to copy.
 */
export function copyJobLog(scratch: string, dest: string, maxBytes = JOB_LOG_MAX): number | null {
  const src = scratchPath(scratch, "work/out/job.log", "file");
  if (!src) return null;
  let inFd: number | null = null, outFd: number | null = null;
  try {
    inFd = openSync(src, FS.O_RDONLY | FS.O_NOFOLLOW);
    const st = fstatSync(inFd);
    if (!st.isFile()) return null;
    outFd = openSync(dest, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
    const buf = Buffer.alloc(1024 * 1024);
    let copied = 0, n = 0;
    while (copied < maxBytes && (n = readSync(inFd, buf, 0, Math.min(buf.length, maxBytes - copied), null)) > 0) {
      writeSync(outFd, buf, 0, n);
      copied += n;
    }
    if (st.size > copied) writeSync(outFd, `\n[sdrr-bench: job.log truncated: kept the first ${copied} of ${st.size} bytes]\n`);
    return copied;
  } catch (e) {
    log(`  WARNING: couldn't copy job.log (${(e as NodeJS.ErrnoException).code ?? e})`);
    return null;
  } finally {
    if (inFd !== null) closeSync(inFd);
    if (outFd !== null) closeSync(outFd);
  }
}

/** A 'steps' workload (W1–W4) in one fresh container. */
export async function runStepsCell(cfg: Cfg, rt: string, state: string, wname: string, netDev: string | null, keepScratch = false): Promise<Record<string, any>> {
  const id = runId();
  const [job, mounts] = stepsJob(cfg, wname, state);
  const scratch = makeScratch(cfg, id);
  let handedOver = false;
  try {
    writeFileSync(join(scratch, "job", "job.json"), JSON.stringify(job));
    const dropped = state === "C0" ? host.dropPageCache() : null;
    const image = imageRef(cfg, cfg.workloads[wname].image ?? "base");
    const args = dockerRunArgs(cfg, rt, id, scratch, image, [CONTAINER_NODE, "/bench/runsteps.ts"], { extraMounts: mounts });
    const [code, wall, metrics] = await runContainer(cfg, args, job.timeout_s as number, netDev);
    // Everything under scratch/work was written by the job: read it only
    // through scratchPath / readScratchJson (no symlinks followed), and keep
    // only values that are checked against the config (results get committed,
    // and some of it is printed on root's terminal).
    const phases = sanitizePhases(readScratchJson(scratch, "work/out/phases.json"), cfg.workloads[wname]);
    const extra = readMetrics(scratch);
    let status = phases.status ?? (code === 0 ? "ok" : "failed");
    if (code !== 0 && status === "ok") status = "failed";
    const logDir = join(cfg.workdir, "logs");
    mkdirSync(logDir, { recursive: true });
    const logName = `${wname}-${rt}-${state}-${id}.log`;
    copyJobLog(scratch, join(logDir, logName));
    const result: Record<string, any> = {
      status, exit_code: code, failed_step: phases.failed_step,
      phases: phases.phases, steps: phases.steps,
      total_s: pyRound(wall, 2), page_cache_dropped: dropped, metrics: extra, ...metrics,
      log_file: `logs/${logName}`,
    };
    if (keepScratch) { result._scratch = scratch; handedOver = true; }
    return result;
  } finally {
    // Nothing outlives its job, even on errors; a seed run takes the scratch over.
    if (!handedOver) removeScratch(scratch);
  }
}

/** W5: container start -> ready, runner process boot, teardown. */
export async function runStartupCell(cfg: Cfg, rt: string, wname: string, netDev: string | null): Promise<Record<string, any>> {
  const id = runId();
  const w = cfg.workloads[wname];
  const user: string = w.user ?? "61001:61001";
  const scratch = makeScratch(cfg, id);
  let cid: string | null = null; // the container NAME: registered before `docker run`
  try {
    // The runner writes its logs to <runner>/_diag and jobs to <runner>/_work.
    // With a read-only root filesystem both must come from the job's scratch
    // (found in M2: without this the runner aborts on start). On the rack this
    // is also where the agent picks the _diag logs up before deleting scratch.
    const rw: Array<[string, string]> = [];
    for (const d of ["_diag", "_work"]) {
      const p = join(scratch, "runner", d);
      mkdirSync(p, { recursive: true });
      if (deps.isRoot()) {
        const [uid, gid] = parseUser(user);
        chownSync(p, uid, gid);
        chownSync(dirname(p), uid, gid);
      } else {
        chmodSync(p, 0o777); // local, non-root development only
      }
      rw.push([p, `${w.runner_home ?? "/home/runner"}/${d}`]);
    }
    const image = imageRef(cfg, w.image ?? "runner");
    const args = dockerRunArgs(cfg, rt, id, scratch, image, ["sh", "-c", "echo READY; exec sleep 600"],
      { user, rwMounts: rw, env: { HOME: "/tmp", DOTNET_CLI_TELEMETRY_OPTOUT: "1" } });
    const phases: Record<string, number> = {};
    const t0 = performance.now();
    // By name, before the run: a run that dies half-way is still removed.
    cid = containerName(args);
    live.containers.add(cid);
    deps.sh(args, { capture: true });
    let status = "ok";
    for (;;) {
      if (deps.sh(["docker", "logs", cid], { check: false, capture: true }).stdout.includes("READY")) break;
      if (performance.now() - t0 > 120_000) { status = "timeout"; break; }
      await sleep(50);
    }
    phases.start_to_ready_s = pyRound((performance.now() - t0) / 1000, 3);
    if (status === "ok") {
      const t1 = performance.now();
      const r = deps.sh(["docker", "exec", cid, w.runner_cmd, "--version"], { check: false, capture: true, timeoutMs: 120_000 });
      phases.runner_boot_s = pyRound((performance.now() - t1) / 1000, 3);
      if (r.code !== 0) status = "failed";
    }
    const t2 = performance.now();
    deps.sh(["docker", "rm", "-f", cid], { check: false, capture: true });
    live.containers.delete(cid);
    removeScratch(scratch);
    phases.teardown_s = pyRound((performance.now() - t2) / 1000, 3);
    const total = Object.values(phases).reduce((a, b) => a + b, 0);
    return { status, phases, total_s: pyRound(total, 3) };
  } finally {
    // Idempotent: already done on the normal path, needed on errors.
    if (cid) { deps.sh(["docker", "rm", "-f", cid], { check: false, capture: true }); live.containers.delete(cid); }
    removeScratch(scratch);
  }
}

/** W6: the discovery self-test, run inside a job container (container/selftest.ts). */
export async function runSelftestCell(cfg: Cfg, rt: string, wname: string, netDev: string | null, gatewayIp: string): Promise<Record<string, any>> {
  const id = runId();
  const { targets, dev, src } = runDeps.lanTargets(cfg.lan_hosts ?? []);
  const tcpTargets: Array<Record<string, unknown>> = [];
  for (const [name, ip] of targets) tcpTargets.push({ name, ip, control_ports: await runDeps.hostControlPorts(ip) });
  // The sandbox's own gateway is the host: it must be unreachable too.
  tcpTargets.push({ name: "sandbox_gateway", ip: gatewayIp, control_ports: await runDeps.hostControlPorts(gatewayIp) });
  tcpTargets.push({ name: "metadata", ip: "169.254.169.254", control_ports: [] });
  const hostname = os.hostname();
  const lanNames = cfg.lan_names?.length ? cfg.lan_names : [hostname, `${hostname}.lan`, `${hostname}.local`, `${hostname}.home`];
  const job = {
    selftest: {
      tcp_targets: tcpTargets,
      sweep: host.sweepList(src, dev ? host.ifacePrefix(dev, src ?? "") : 24),
      gateway_ip: gatewayIp, host_macs: host.hostMacs(), host_ips: host.hostIps(),
      host_kernel: os.release(), lan_names: lanNames,
      blocked_resolver: cfg.blocked_resolver_for_test ?? "8.8.8.8",
    },
  };
  const scratch = makeScratch(cfg, id);
  try {
    writeFileSync(join(scratch, "job", "job.json"), JSON.stringify(job));
    const image = imageRef(cfg, cfg.workloads[wname].image ?? "base");
    const args = dockerRunArgs(cfg, rt, id, scratch, image, [CONTAINER_NODE, "/bench/selftest.ts"]);
    const [code, wall, metrics] = await runContainer(cfg, args, 600, netDev);
    const st = readScratchJson(scratch, "work/out/selftest.json");
    return {
      status: st ? "ok" : "failed", exit_code: code, total_s: pyRound(wall, 2),
      phases: {}, selftest: st, passed: Boolean(st && st.passed),
      container_log_tail: metrics.container_log_tail,
    };
  } finally {
    removeScratch(scratch);
  }
}

// ------------------------------------------------------------------ seeding

/**
 * Run a workload once cold (runc), then archive its caches as the C1/C2
 * seeds and any artifacts other workloads need (for W3: node_modules).
 */
export async function makeSeeds(cfg: Cfg, wname: string, netDev: string | null, iso: string): Promise<Record<string, any>> {
  const w = cfg.workloads[wname];
  // A seed run installs third-party dependencies under runc, so it gets the
  // same per-cell check as runCells: the rules must still be loaded and right
  // (they may have been flushed since the W6 that cleared runc). Fail closed.
  requireStillIsolated(cfg, iso, `seed ${wname}`);
  log(`seed ${wname}: one cold run under runc`);
  const res = await runStepsCell(cfg, "runc", "C0", wname, netDev, true);
  const scratch: string = res._scratch;
  delete res._scratch;
  try {
    if (res.status !== "ok") die(`seed run of ${wname} failed at step ${res.failed_step}; see ${res.log_file} under the workdir`);
    const seedsDir = join(cfg.workdir, "seeds");
    mkdirSync(seedsDir, { recursive: true });
    const zstd = deps.sh(["sh", "-c", "command -v zstd"], { check: false, capture: true }).code === 0;
    for (const [state, paths] of Object.entries<string[]>(w.cache ?? {})) {
      // Only paths that are real files/dirs inside scratch (no symlinks on
      // the way): root's tar must never archive a host path into a seed.
      // tar itself stores symlinks *inside* the tree as links (no -h).
      const rel = paths.filter((p) => scratchPath(scratch, p, "any")).map((p) => p.replace(/^\/+/, ""));
      const missing = [...new Set(paths.map((p) => p.replace(/^\/+/, "")))].filter((p) => !rel.includes(p)).sort();
      if (missing.length) log(`  ${state}: not produced by the run, skipped: ${JSON.stringify(missing)}`);
      if (!rel.length) continue;
      const out = join(seedsDir, `${wname}-${state}.tar.${zstd ? "zst" : "gz"}`);
      deps.sh(["tar", ...(zstd ? ["--zstd"] : ["-z"]), "-cf", out, "-C", scratch, ...rel]);
      log(`  ${state} seed: ${out} (${pyFixed(statSync(out).size / 1e6, 0)} MB)`);
    }
    for (const art of w.artifacts_out ?? []) {
      const src = scratchPath(scratch, art.path, "dir");
      if (!src) die(`seed ${wname}: artifact ${art.path} is missing or not a real directory inside the job's scratch (symlink?); refusing to archive it`);
      const out = join(seedsDir, `${wname}-${art.name}`);
      deps.sh(["tar", "-cf", out, "-C", src, "."]);
      log(`  artifact ${art.name}: ${out} (${pyFixed(statSync(out).size / 1e6, 0)} MB)`);
    }
  } finally {
    removeScratch(scratch);
  }
  return res;
}

// ------------------------------------------------------------------ helpers

export function readJson(path: string): any {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/**
 * fio JSON -> the few numbers worth keeping. Anything else is dropped:
 * results get committed, so job-supplied JSON never goes into them as-is.
 */
export function summarizeMetricFile(data: any): Record<string, unknown> {
  const j = data?.jobs?.[0];
  const nums = [j?.read?.iops, j?.write?.iops, j?.read?.bw, j?.write?.bw].map((v) => (v === null || v === undefined || v === "" ? NaN : Number(v)));
  if (nums.some((v) => !Number.isFinite(v))) return { ignored: "not a fio result" };
  const [ri, wi, rb, wb] = nums;
  return { read_iops: pyRound(ri), write_iops: pyRound(wi), read_mibps: pyRound(rb / 1024, 1), write_mibps: pyRound(wb / 1024, 1) };
}

/** Write a result atomically: a .tmp file next to it, then rename over. */
export function writeResult(path: string, base: Record<string, unknown>, result: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const data = { schema: SCHEMA, ...base, ...result };
  writeFileSync(`${path}.tmp`, JSON.stringify(data, null, 2));
  renameSync(`${path}.tmp`, path);
}

/** (max - min) / median; 0 for fewer than two values. */
export function spread(values: number[]): number {
  if (values.length < 2) return 0.0;
  const med = median(values)!;
  return med ? (Math.max(...values) - Math.min(...values)) / med : 0.0;
}

export { Exit, TimeoutExpired };
