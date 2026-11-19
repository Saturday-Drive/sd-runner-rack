/** Test helpers: a recording fake Exec, temp dirs, a quiet logger. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec, ExecOptions, ExecResult } from "../src/sys.ts";

export interface Call { cmd: string; args: string[]; opts?: ExecOptions }

/**
 * A fake Exec: `handler` answers each call (default: exit 0, no output) and
 * every call is recorded, so tests can assert exactly what would have run.
 */
export function fakeExec(handler: (c: Call) => Partial<ExecResult> | undefined = () => undefined): Exec & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async run(cmd, args, opts) {
      const c = { cmd, args: [...args], opts };
      calls.push(c);
      const r = handler(c) ?? {};
      return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    },
  };
}

/** The args of every recorded docker call, without the `--host <socket>` prefix. */
export const dockerCalls = (calls: Call[]) => calls.filter((c) => c.cmd === "docker").map((c) => c.args.slice(2));

export function withTmp<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-agent-"));
  try {
    const r = fn(dir);
    if (r instanceof Promise) return r.finally(() => rmSync(dir, { recursive: true, force: true })) as T;
    rmSync(dir, { recursive: true, force: true });
    return r;
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export function quietLog(): ((m: string) => void) & { lines: string[] } {
  const lines: string[] = [];
  const f = ((m: string) => { lines.push(m); }) as ((m: string) => void) & { lines: string[] };
  f.lines = lines;
  return f;
}

/** An install manifest whose sysctl step recorded `value` as net.ipv4.ip_forward before enroll. */
export const manifestWith = (value: string): import("../src/install/manifest.ts").Manifest => ({ schema: 1, tool: "sdrr", created_at: "x",
  entries: [{ step: "sysctl", title: "t", at: "x", undo: [{ op: "sysctl", key: "net.ipv4.ip_forward", value }] }] });
