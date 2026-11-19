/**
 * Subprocess helpers, ported from deviceRack's scanner/src/exec.ts.
 *
 * Discovery shells out to ip, arp.exe and ipconfig.exe, and none of those
 * failures should crash a scan, so run() never throws: it reports what
 * happened and the caller decides what it means. Arguments are passed as an
 * array (execFile), never through a shell, so no value is ever interpreted.
 */

import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** The binary doesn't exist (ENOENT). */
  missing: boolean;
  timedOut: boolean;
}

export interface RunOptions {
  timeoutMs?: number;
  /**
   * Windows tools print in the console code page (e.g. CP850 on a French
   * install), which isn't valid UTF-8. "latin1" never fails to decode and
   * keeps the ASCII parts (IPs, MACs) intact, which is all we parse.
   */
  encoding?: BufferEncoding;
}

export type Run = (cmd: string, args: string[], opts?: RunOptions) => Promise<ExecResult>;

export const run: Run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { timeout: opts.timeoutMs ?? 10_000, encoding: opts.encoding ?? "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        // Windows binaries emit CRLF; normalize once so no parser has to care.
        const out = String(stdout ?? "").replace(/\r/g, "");
        const errOut = String(stderr ?? "").replace(/\r/g, "");
        if (!err) {
          resolve({ ok: true, stdout: out, stderr: errOut, code: 0, missing: false, timedOut: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: unknown };
        resolve({
          ok: false,
          stdout: out,
          stderr: errOut || e.message,
          code: typeof e.code === "number" ? e.code : null,
          missing: e.code === "ENOENT",
          timedOut: Boolean(e.killed) && e.signal === "SIGTERM",
        });
      },
    );
    child.stdin?.end();
  });

/** Resolve a command name against PATH without spawning anything. */
export function which(cmd: string, pathEnv: string = process.env.PATH ?? ""): string | null {
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, cmd);
    try {
      accessSync(full, constants.X_OK);
      return full;
    } catch {
      // not here, keep looking
    }
  }
  return null;
}
