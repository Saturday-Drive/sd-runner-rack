/**
 * What install steps may touch, behind one object: commands (Exec), files
 * under a root (so tests run the whole install against a temp dir), pinned
 * downloads, and a log. A step never calls node:fs or child_process itself.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec } from "../sys.ts";
import { PINS, type Pins } from "./pins.ts";

export interface InstallCtx {
  exec: Exec;
  /** The filesystem root ("" in production; a temp dir in tests). */
  root: string;
  log: (m: string) => void;
  now: () => Date;
  /** Download pins; production leaves this unset (the reviewed PINS). */
  pins?: Pins;
}

export const pins = (ctx: InstallCtx): Pins => ctx.pins ?? PINS;

/** `path` (absolute, as on the real system) under ctx.root. */
export const at = (ctx: InstallCtx, path: string) => (ctx.root ? join(ctx.root, path) : path);

export const fsx = {
  exists: (ctx: InstallCtx, p: string) => existsSync(at(ctx, p)),
  isSymlink: (ctx: InstallCtx, p: string) => { try { return lstatSync(at(ctx, p)).isSymbolicLink(); } catch { return false; } },
  readlink: (ctx: InstallCtx, p: string) => { try { return readlinkSync(at(ctx, p)); } catch { return null; } },
  read: (ctx: InstallCtx, p: string) => { try { return readFileSync(at(ctx, p)); } catch { return null; } },
  mode: (ctx: InstallCtx, p: string) => { try { return statSync(at(ctx, p)).mode & 0o7777; } catch { return 0o644; } },
  list: (ctx: InstallCtx, p: string) => { try { return readdirSync(at(ctx, p)); } catch { return []; } },
  write: (ctx: InstallCtx, p: string, data: string | Buffer, mode: number) => {
    mkdirSync(dirname(at(ctx, p)), { recursive: true });
    writeFileSync(at(ctx, p), data, { mode });
  },
  mkdir: (ctx: InstallCtx, p: string, mode: number) => mkdirSync(at(ctx, p), { recursive: true, mode }),
  rm: (ctx: InstallCtx, p: string) => rmSync(at(ctx, p), { force: true }),
  rmdir: (ctx: InstallCtx, p: string) => rmdirSync(at(ctx, p)),
  rmTree: (ctx: InstallCtx, p: string) => rmSync(at(ctx, p), { recursive: true, force: true }),
  symlink: (ctx: InstallCtx, target: string, p: string) => symlinkSync(target, at(ctx, p)),
};

export async function sha(ctx: InstallCtx, algo: "sha256" | "sha512", p: string): Promise<string> {
  const h = createHash(algo);
  await new Promise<void>((resolve, reject) => {
    createReadStream(at(ctx, p)).on("data", (d) => h.update(d)).on("end", () => resolve()).on("error", reject);
  });
  return h.digest("hex");
}

export class ChecksumMismatch extends Error {}

/**
 * Download over HTTPS only (redirects too), then check the pinned hash
 * before anything reads the file. On a mismatch the file is deleted.
 */
export async function downloadVerified(ctx: InstallCtx, url: string, dest: string, algo: "sha256" | "sha512", want: string): Promise<void> {
  if (!url.startsWith("https://")) throw new Error(`refusing a non-https download: ${url}`);
  mkdirSync(dirname(at(ctx, dest)), { recursive: true, mode: 0o700 });
  const r = await ctx.exec.run("curl", ["-fL", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2", "--retry", "3", "-o", at(ctx, dest), url], { timeoutMs: 3_600_000 });
  if (r.code !== 0) throw new Error(`download of ${url} failed (exit ${r.code}): ${r.stderr.trim().split("\n").pop() ?? ""}`);
  const got = await sha(ctx, algo, dest);
  if (got !== want) {
    fsx.rm(ctx, dest);
    throw new ChecksumMismatch(`checksum mismatch for ${url}: got ${algo} ${got}, pinned ${want}. Not installing it.`);
  }
}
