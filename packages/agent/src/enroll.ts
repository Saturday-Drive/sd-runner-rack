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
 *   5. generate the Ed25519 machine key (root-only file);
 *   6. the owner signs in with GitHub's device flow; the broker checks org
 *      membership and records the machine as `pending`. The user token is
 *      used for that one call and never stored;
 *   7. the agent service is installed last; it waits for admin approval.
 */

import { RUNNER_GROUP_NAME, generateMachineKey, type EnrollStartRequest } from "@sdrr/shared";
import { printable } from "@sdrr/isolation";
import { BrokerClient, enrollmentProof, isRedirect, readCapped, type FetchLike } from "./broker.ts";
import { fsx, type InstallCtx } from "./install/ctx.ts";
import { applyPlan, recordStep } from "./install/run.ts";
import { agentStep, INSTALL_STEPS, type InstallInput, type Step } from "./install/steps.ts";
import type { CheckResult } from "./checks.ts";

export const KEY_PATH = "/etc/sd-runner-rack/machine.key";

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
}

export const realEnrollProbes = (): EnrollProbes => ({
  stdinIsTTY: process.stdin.isTTY === true,
  stdoutIsTTY: process.stdout.isTTY === true,
  env: process.env,
  uid: process.getuid?.(),
});

/** Env vars that mean "an automated environment, not a person at a terminal". */
export const CI_ENV_VARS = ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "CIRCLECI"] as const;

/**
 * Rule 6 (THREAT-MODEL: only a person running `sdrr enroll` in a terminal
 * provisions a machine), hard-coded: stdin AND stdout are a terminal, no CI
 * marker is set (any value counts, "false" included: fail closed), and we
 * run as root. [] = fine.
 */
export function enrollHostProblems(p: EnrollProbes): string[] {
  const problems: string[] = [];
  if (!p.stdinIsTTY || !p.stdoutIsTTY) problems.push("not running in a terminal (stdin and stdout must be a TTY): only a person may enroll a machine");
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
}

export interface EnrollResult { machine_id: string; owner: string; status: "pending"; group: string }

export async function enroll(d: EnrollDeps, input: InstallInput): Promise<EnrollResult> {
  // Rule 6 first, and not injectable: no callback can skip it.
  const problems = [...enrollHostProblems(d.probes ?? realEnrollProbes()), ...await d.preflight()];
  if (problems.length) throw new EnrollRefused(`this machine can't enroll yet:\n  - ${problems.join("\n  - ")}`);
  const steps = d.steps ?? INSTALL_STEPS;
  // The agent goes last, after approval-independent checks and the broker registration.
  const before = steps.filter((s) => s.id !== agentStep.id);
  if (!(await d.confirm(steps.map((s) => ({ id: s.id, title: s.title }))))) throw new EnrollRefused("cancelled: nothing was changed");

  await applyPlan(d.ctx, before, input, d.manifestPath);

  const st = await d.selftest();
  if (!st.ok) {
    throw new EnrollRefused(`the discovery self-test failed, so this machine won't be registered:\n  - ${st.problems.join("\n  - ")}\n` +
      "Fix the cause (sdrr isolate --test shows details), or undo everything with: sudo sdrr remove");
  }

  // The machine key: private half root-only, never leaves this machine.
  const key = await generateMachineKey();
  const broker = new BrokerClient({ baseUrl: d.brokerUrl, fetch: d.fetch });
  const start = await broker.enrollStart({ public_key: key.publicKey, facts: d.facts, runtime: input.runtime });
  fsx.write(d.ctx, KEY_PATH, JSON.stringify({ machine_id: start.machine_id, public_key: key.publicKey, private_key: key.privateKey }) + "\n", 0o600);
  recordStep(d.ctx, d.manifestPath, "machine-key", "The machine key", [{ op: "rm", path: KEY_PATH }]);

  const userToken = await githubDeviceFlow(start.github_client_id, d.fetch, d.showDeviceCode, d.sleep);
  const fin = await broker.enrollFinish({ enrollment_id: start.enrollment_id, proof: await enrollmentProof(key.privateKey, start.enrollment_id) }, userToken);

  await applyPlan(d.ctx, steps, input, d.manifestPath); // only the agent step is left
  return { machine_id: fin.machine_id, owner: fin.owner, status: fin.status, group: RUNNER_GROUP_NAME };
}
