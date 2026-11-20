/**
 * The machine-side doors of the commands that change this machine (enroll,
 * pause, resume, remove, isolate --test, cache purge) and of `sdrr status`,
 * behind one interface like the rest of `Sys`, so the router is tested with
 * fakes and never touches the real system (no root, no nft, no docker, no
 * network in tests).
 *
 * The logic itself lives in @sdrr/agent (enroll.ts, ops.ts, checks.ts); this
 * file only supplies what those functions need: commands (Exec), the
 * filesystem root, the broker/GitHub fetch, the terminal and the clock.
 */

import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { cpus, hostname, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { PROBE_DIR, printable, type HostFacts } from "@sdrr/isolation";
import {
  collectHostFacts, defaultPaths, hostControlPorts, pathsUnder, readRegularFileNoFollow, realExec, realScratchDeps,
  type AgentConfig, type RegularFile, type AgentPaths, type EnrollProbes, type Exec, type FetchLike, type Pins, type ScratchDeps, type SelftestDeps, type Step,
} from "@sdrr/agent";

export interface Machine {
  /** The filesystem root the install works under: "" on a real machine, a temp dir in tests. */
  root: string;
  /** Every agent path (pathsUnder(root) in tests). */
  paths: AgentPaths;
  /** Runs programs directly, never through a shell (the agent's Exec). */
  exec: Exec;
  /** Used for the broker and for GitHub's device flow. */
  fetch: FetchLike;
  /** The effective uid (root checks for pause, resume, remove, isolate, cache). */
  uid: () => number | undefined;
  /**
   * The raw TTY/env/uid facts enroll decides rule 6 on. ONLY tests set it;
   * on a real machine it stays unset and enroll reads the real process
   * itself (the decision, enrollHostProblems, can't be injected).
   */
  enrollProbes?: EnrollProbes;
  /** Ask the person at the terminal; resolves to their answer, or null without a terminal. */
  ask: (prompt: string) => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  /** Release a held mirrors lock on SIGINT/SIGTERM (default: mirror-lock releaseOnSignal; tests: none). */
  onSignal?: (release: () => void) => () => void;
  now: () => Date;
  /** Progress lines from the install and remove steps. */
  log: (m: string) => void;
  /** config/rack.json (the rack-wide settings), or null when it isn't there. */
  rackSettings: () => string | null;
  /** Can the current user read `path`? (status runs without root: the manifest is root-only.) */
  readable: (path: string) => boolean;
  /**
   * Read the machine key for root's `sdrr remove`: O_NOFOLLOW | O_NONBLOCK + fstat
   * (safe-read.ts), because /etc/sdrr-agent belongs to sdrr-agent. Mode and owner
   * come from that same descriptor (loadMachineKey refuses a key others can read).
   */
  keyFile: (path: string) => RegularFile;
  /** Host-side controls for the self-test (touch the network). */
  controls: SelftestDeps["controls"];
  /** The host's network facts for the self-test. */
  hostFacts: (c: AgentConfig) => Promise<HostFacts>;
  /** chown for job scratch dirs (null when not root: development only). */
  chown: ScratchDeps["chown"];
  memTotalGib: number;
  cpuCount: number;
  /** Where the probe files come from. */
  probeSource: string;
  /** The checkout enroll copies the agent code from (to a root-owned /opt/sdrr/agent/...). */
  agentSource: string;
  /** The node binary the service runs with: root-owned, outside /home (the agent checks). */
  nodeBin: string;
  /** Tests only: replace the install steps / download pins. Production uses the reviewed ones. */
  steps?: readonly Step[];
  pins?: Pins;
}

const HERE = dirname(fileURLToPath(import.meta.url));
/** The repo checkout this CLI runs from (packages/cli/src -> repo root). */
export const REPO_ROOT = join(HERE, "..", "..", "..");
/** The rack-wide settings a rack admin publishes in the repo (docs/INSTALL.md). */
export const RACK_SETTINGS_FILE = join(REPO_ROOT, "config", "rack.json");

/** The gateway the job bridge gets (.1 of the job subnet), as the agent computes it. */
export const gatewayOf = (c: AgentConfig) => c.network.job_subnet.replace(/\.\d+\/\d+$/, ".1");

/**
 * Can the current user read `path`? A path whose directory doesn't exist
 * counts as readable (it is plainly absent: e.g. no /etc/sd-runner-rack means
 * not enrolled); a root-only file in an existing root-only dir doesn't, so
 * a non-root `sdrr status` doesn't claim "not enrolled" when it can't know.
 */
export function canRead(path: string): boolean {
  if (!existsSync(dirname(path))) return true;
  try { accessSync(path, constants.R_OK); return true; } catch { return false; }
}

/** One line from the terminal. Never reads a pipe: without a TTY there is no person to answer. */
async function askTerminal(prompt: string): Promise<string | null> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try { return await rl.question(prompt); } catch { return null; } finally { rl.close(); }
}

export function realMachine(root = ""): Machine {
  const log = (m: string) => process.stdout.write(`${printable(m, 2000)}\n`);
  return {
    root,
    paths: root ? pathsUnder(root) : defaultPaths(),
    exec: realExec,
    fetch: globalThis.fetch as unknown as FetchLike,
    uid: () => process.getuid?.(),
    ask: askTerminal,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => new Date(),
    log,
    rackSettings: () => { try { return readFileSync(RACK_SETTINGS_FILE, "utf8"); } catch { return null; } },
    readable: canRead,
    keyFile: (p) => readRegularFileNoFollow(p, 64 * 1024),
    controls: (ip, ports) => hostControlPorts(ip, ports),
    hostFacts: (c) => collectHostFacts(realExec, gatewayOf(c), c.lan, { wan4: c.network.wan4, hostname: hostname() }),
    chown: realScratchDeps(log).chown,
    memTotalGib: totalmem() / 2 ** 30,
    cpuCount: cpus().length,
    probeSource: PROBE_DIR,
    agentSource: REPO_ROOT,
    nodeBin: process.execPath,
  };
}
