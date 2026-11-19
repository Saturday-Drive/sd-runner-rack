/**
 * The agent's only doors to the operating system, as small interfaces so
 * every piece of agent logic can be tested with fakes (no root, no Docker,
 * no nft, no network in unit tests).
 *
 * `Exec` runs a program directly (never through a shell, so no argument is
 * ever re-parsed), with a timeout, and captures its output.
 */

import { spawn } from "node:child_process";

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions {
  input?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  /** Cap on captured stdout+stderr bytes (the rest is dropped). Default 4 MiB. */
  maxOutput?: number;
}
export interface Exec {
  run(cmd: string, args: readonly string[], opts?: ExecOptions): Promise<ExecResult>;
}

/** Exit code reported when a command hit its timeout (like `timeout(1)`). */
export const TIMEOUT_CODE = 124;

export const realExec: Exec = {
  run(cmd, args, opts = {}) {
    return new Promise((resolve) => {
      const max = opts.maxOutput ?? 4 * 1024 * 1024;
      const child = spawn(cmd, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
        env: opts.env ? { ...process.env, ...opts.env } : process.env,
        shell: false,
      });
      let out = "", err = "", size = 0, done = false;
      const take = (s: string) => { const room = Math.max(0, max - size); size += s.length; return s.slice(0, room); };
      child.stdout.setEncoding("utf8").on("data", (d: string) => { out += take(d); });
      child.stderr.setEncoding("utf8").on("data", (d: string) => { err += take(d); });
      const timer = opts.timeoutMs ? setTimeout(() => { child.kill("SIGKILL"); finish(TIMEOUT_CODE); }, opts.timeoutMs) : null;
      const finish = (code: number) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve({ code, stdout: out, stderr: err });
      };
      child.on("error", (e) => { err += String(e); finish(127); });
      child.on("close", (code) => finish(code ?? 1));
      if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
    });
  },
};

export class CommandFailed extends Error {
  readonly result: ExecResult;
  constructor(what: string, r: ExecResult) {
    super(`${what} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
    this.result = r;
  }
}

/** Run and require exit 0. */
export async function must(exec: Exec, cmd: string, args: readonly string[], opts?: ExecOptions): Promise<string> {
  const r = await exec.run(cmd, args, opts);
  if (r.code !== 0) throw new CommandFailed(`${cmd} ${args.slice(0, 3).join(" ")}`, r);
  return r.stdout;
}

/** Log sink; the service logs to journald via stdout. Tests swap it. */
export const logSink = { write: (s: string): void => { process.stdout.write(s); } };
