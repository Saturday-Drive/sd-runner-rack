/**
 * Enrollment (docs/ARCHITECTURE.md "Enrollment flow"; docs/INSTALL.md step 4),
 * as a library: the CLI (`sudo sdrr enroll`) supplies the terminal parts
 * (the confirmation, showing the device code) and the doctor checks.
 *
 *   1. preflight: running as root, in a terminal, not in CI (rule 6: only a
 *      person enrolls a machine; checked by enroll itself, enrollHostProblems),
 *      then the doctor checks;
 *   2. show the install plan; the owner confirms;
 *   3. install everything (manifest recorded step by step);
 *   4. the FULL discovery self-test in a real job container. It stops here
 *      if anything fails (nothing is registered with the broker);
 *   5. generate the Ed25519 machine key: /etc/sdrr-agent/machine.key, 0600,
 *      owned by the locked sdrr-agent user (only the net process uses it);
 *   6. the owner signs in with GitHub's device flow; the broker checks org
 *      membership and records the machine as `pending`. The user token is
 *      used for that one call and never stored;
 *   7. the agent's two services are installed last (agent.json then holds
 *      the machine id and the key's PUBLIC half); they wait for approval.
 *
 * `d.phase` (optional) is told when each of these starts, so the CLI can
 * number them for the person at the terminal.
 */

import { NET_USER, RUNNER_GROUP_NAME, generateMachineKey, type EnrollStartRequest } from "@sdrr/shared";
import { printable } from "@sdrr/isolation";
import { BrokerClient, enrollmentProof, isRedirect, readCapped, type FetchLike } from "./broker.ts";
import { KEY_FILE, NET_KEY_DIR } from "./config.ts";
import { at, fsx, type InstallCtx } from "./install/ctx.ts";
import { applyPlan, recordStep } from "./install/run.ts";
import { agentStep, INSTALL_STEPS, type InstallInput, type Step } from "./install/steps.ts";
import type { CheckResult } from "./checks.ts";
import { attendedClaudeProblems, readAncestors, type ProcInfo } from "./attended.ts";

/** The machine key (config.ts KEY_FILE): the net process's, never root's. */
export const KEY_PATH = KEY_FILE;

/** The phases of enroll() the CLI numbers for the person (ENROLL_PHASES order). */
export const ENROLL_PHASES = ["checks", "plan", "install", "selftest", "key", "signin", "agent"] as const;
export type EnrollPhase = (typeof ENROLL_PHASES)[number];

export class EnrollRefused extends Error {}

export interface DeviceCode { user_code: string; verification_uri: string; expires_in: number }

/**
 * GitHub's OAuth device flow for the GitHub App's client id. `show` displays
 * the code to the owner. Returns the user token (kept in memory only).
 */
export async function githubDeviceFlow(clientId: string, fetch: FetchLike, show: (c: DeviceCode) => void,
  sleep: (ms: number) => Promise<void>, now: () => number = Date.now): Promise<string> {
  const post = async (url: string, body: Record<string, string>) => {
    const r = await fetch(url, { method: "POST", headers: { "accept": "application/json", "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual", signal: AbortSignal.timeout(30_000) });
    // A redirect is never followed: the next hop would get the device code (or, later, the token).
    if (isRedirect(r.status)) throw new Error(`GitHub answered ${url} with a redirect (HTTP ${r.status}): not followed`);
    // Read through the cap: a huge body is cut off, never held in memory.
    const text = await readCapped(r);
    try { return JSON.parse(text) as Record<string, unknown>; } catch { throw new Error(`GitHub returned non-JSON (HTTP ${r.status})`); }
  };
  const code = await post("https://github.com/login/device/code", { client_id: clientId });
  if (typeof code.device_code !== "string" || typeof code.user_code !== "string" || typeof code.verification_uri !== "string") {
    throw new Error(`GitHub device flow didn't start: ${printable(JSON.stringify(code), 200)}`);
  }
  show({ user_code: code.user_code, verification_uri: code.verification_uri, expires_in: Number(code.expires_in ?? 900) });
  let interval = Math.max(5, Number(code.interval ?? 5)) * 1000;
  const deadline = now() + Number(code.expires_in ?? 900) * 1000;
  while (now() < deadline) {
    await sleep(interval);
    const t = await post("https://github.com/login/oauth/access_token", {
      client_id: clientId, device_code: code.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (typeof t.access_token === "string") return t.access_token;
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") { interval += 5000; continue; }
    if (t.error === "access_denied") throw new EnrollRefused("sign-in was cancelled on GitHub");
    if (t.error === "expired_token") break;
    throw new Error(`GitHub device flow: ${printable(String(t.error ?? "unknown error"), 100)}`);
  }
  throw new EnrollRefused("the device code expired before sign-in finished; run sdrr enroll again");
}

/**
 * The raw facts rule 6 is decided on. ONLY these low-level probes can be
 * replaced (tests); the decision itself is enrollHostProblems, which
 * enroll() always calls. Defaults read the real process.
 */
export interface EnrollProbes {
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  env: Readonly<Record<string, string | undefined>>;
  uid: number | undefined;
  /**
   * This process's ancestors, parent first (attended.ts readAncestors). Only
   * the "claude" mode looks at them; missing = none found (fail closed).
   */
  ancestors?: readonly ProcInfo[];
}

export const realEnrollProbes = (): EnrollProbes => ({
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
  env: process.env,
  uid: process.getuid?.(),
  ancestors: readAncestors(),
});

/**
 * Who is driving: "terminal" = a person typing at this machine's terminal
 * (the default); "claude" = an attended Claude Code session on this machine
 * (`./setup.sh <cmd> --claude`, THREAT-MODEL rule 6), where the person
 * approves each step at Claude Code's permission prompt and types the sudo
 * password into sudo's own askpass window. Claude Code's shell has no TTY,
 * so that one check is replaced by attendedClaudeProblems; everything else
 * (no CI, root) stays.
 */
export type PersonMode = "terminal" | "claude";

/** Env vars that mean "an automated environment, not a person at a terminal". */
export const CI_ENV_VARS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "CIRCLECI"] as const;

/**
 * Rule 6 (THREAT-MODEL: only a person provisions a machine, from itself),
 * hard-coded: in "terminal" mode stdin AND stdout are a terminal; in
 * "claude" mode an attended interactive Claude Code session is this
 * process's ancestor (attended.ts, read from /proc: sudo's env_reset can't
 * hide it). Either way no CI marker is set (any value counts, "false"
 * included: fail closed), and we run as root. [] = fine.
 */
export function enrollHostProblems(p: EnrollProbes, mode: PersonMode = "terminal"): string[] {
  const problems: string[] = [];
  if (mode === "claude") problems.push(...attendedClaudeProblems(p.ancestors ?? []));
  else if (!p.stdinIsTTY || !p.stdoutIsTTY) {
    problems.push("not running in a terminal (stdin and stdout must be a TTY): only a person may enroll a machine " +
      "(from an attended Claude Code session on this machine: ./setup.sh --claude)");
  }
  for (const v of CI_ENV_VARS) {
    if (p.env[v] !== undefined && p.env[v] !== "") problems.push(`running inside CI (${v} is set): only a person may enroll a machine`);
  }
  if (p.uid !== 0) problems.push("not running as root: use sudo sdrr enroll");
  return problems;
}

export interface EnrollDeps {
  ctx: InstallCtx;
  manifestPath: string;
  /** Extra doctor checks: [] = fine. The rule-6 checks are NOT here: enroll() always runs them itself. */
  preflight: () => Promise<string[]>;
  /** Only for tests: the raw TTY/env/uid facts (the decision stays in enroll). */
  probes?: EnrollProbes;
  /** "claude": run from an attended Claude Code session (PersonMode). Default "terminal". */
  mode?: PersonMode;
  /** Shows the plan and returns the owner's answer. */
  confirm: (plan: Array<{ id: string; title: string }>) => Promise<boolean>;
  /** The full discovery self-test after install (checks.runSelftest, mode "full"). */
  selftest: () => Promise<CheckResult>;
  brokerUrl: string;
  fetch: FetchLike;
  facts: EnrollStartRequest["facts"];
  showDeviceCode: (c: DeviceCode) => void;
  sleep: (ms: number) => Promise<void>;
  steps?: readonly Step[];
  /** Told when each phase starts (the CLI prints "Step n/N: ..."). */
  phase?: (p: EnrollPhase) => void;
}

export interface EnrollResult { machine_id: string; owner: string; status: "pending"; group: string }

/**
 * Write the machine key where only the net process can read it: its own
 * directory /etc/sdrr-agent (0700) and the key (0600), both owned by
 * sdrr-agent. Written by root first with those modes, then handed over:
 * never readable by anyone else in between.
 */
export async function writeNetKey(ctx: InstallCtx, content: string): Promise<void> {
  // A fresh directory every time: on a re-run the old one belongs to
  // sdrr-agent, and root must never write (or chown) through a symlink it
  // could have planted there.
  fsx.rmTree(ctx, NET_KEY_DIR);
  fsx.mkdir(ctx, NET_KEY_DIR, 0o700);
  fsx.write(ctx, KEY_PATH, content, 0o600);
  for (const path of [KEY_PATH, NET_KEY_DIR]) {
    // -h: never follow a symlink.
    const r = await ctx.exec.run("chown", ["-h", `${NET_USER}:${NET_USER}`, at(ctx, path)], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`chown ${NET_USER} ${path} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`);
  }
}

export async function enroll(d: EnrollDeps, input: InstallInput): Promise<EnrollResult> {
  // Rule 6 first, and not injectable: no callback can skip it.
  d.phase?.("checks");
  const problems = [...enrollHostProblems(d.probes ?? realEnrollProbes(), d.mode ?? "terminal"), ...await d.preflight()];
  if (problems.length) throw new EnrollRefused(`this machine can't enroll yet:\n  - ${problems.join("\n  - ")}`);
  const steps = d.steps ?? INSTALL_STEPS;
  // The agent goes last, after approval-independent checks and the broker registration.
  const before = steps.filter((s) => s.id !== agentStep.id);
  d.phase?.("plan");
  if (!(await d.confirm(steps.map((s) => ({ id: s.id, title: s.title }))))) throw new EnrollRefused("cancelled: nothing was changed");

  d.phase?.("install");
  await applyPlan(d.ctx, before, input, d.manifestPath);

  d.phase?.("selftest");
  const st = await d.selftest();
  if (!st.ok) {
    throw new EnrollRefused(`the discovery self-test failed, so this machine won't be registered:\n  - ${st.problems.join("\n  - ")}\n` +
      "Fix the cause (sdrr isolate --test shows details), or undo everything with: sudo sdrr remove");
  }

  // The machine key: private half only for the net process, never leaves this machine.
  d.phase?.("key");
  const key = await generateMachineKey();
  const broker = new BrokerClient({ baseUrl: d.brokerUrl, fetch: d.fetch });
  const start = await broker.enrollStart({ public_key: key.publicKey, facts: d.facts, runtime: input.runtime });
  recordStep(d.ctx, d.manifestPath, "machine-key", "The machine key", [{ op: "rm-tree", path: NET_KEY_DIR }]);
  await writeNetKey(d.ctx, JSON.stringify({ machine_id: start.machine_id, public_key: key.publicKey, private_key: key.privateKey }) + "\n");

  d.phase?.("signin");
  const userToken = await githubDeviceFlow(start.github_client_id, d.fetch, d.showDeviceCode, d.sleep);
  const fin = await broker.enrollFinish({ enrollment_id: start.enrollment_id, proof: await enrollmentProof(key.privateKey, start.enrollment_id) }, userToken);

  d.phase?.("agent");
  // agent.json gets the identity: the id, and the PUBLIC half root checks the net process's hello with.
  const withId: InstallInput = { ...input, local: { ...input.local, machine_id: fin.machine_id, machine_public_key: key.publicKey } };
  await applyPlan(d.ctx, steps, withId, d.manifestPath); // only the agent step is left
  return { machine_id: fin.machine_id, owner: fin.owner, status: fin.status, group: RUNNER_GROUP_NAME };
}
