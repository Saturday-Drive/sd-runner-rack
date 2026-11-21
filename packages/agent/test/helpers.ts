/** Test helpers: a recording fake Exec, temp dirs, a quiet logger. */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** What a test agent reports it runs (heartbeats, status file). */
export const TEST_VERSIONS = { agent: "0.0.0", commit: "c0ffee".repeat(6) + "abcd", rack_config_version: 3, rack_config_hash: "a".repeat(64) } as const;

/** An install manifest whose sysctl step recorded `value` as net.ipv4.ip_forward before enroll. */
export const manifestWith = (value: string): import("../src/install/manifest.ts").Manifest => ({ schema: 1, tool: "sdrr", created_at: "x",
  entries: [{ step: "sysctl", title: "t", at: "x", undo: [{ op: "sysctl", key: "net.ipv4.ip_forward", value }] }] });

/** The uid/gid the fake useradd gives the system user (a system id, never a job uid). */
export const FAKE_NET_UID = 998;

/**
 * The account commands of a fake Ubuntu under `root`: useradd, usermod
 * --lock, userdel, groupdel edit <root>/etc/{passwd,group,shadow} exactly
 * like the real tools do (one line each, appended, removed again), so a
 * remove leaves those files byte for byte as they were. chown is recorded
 * only (tests don't run as root); chmod changes the real mode. Anything
 * else: undefined (not handled here).
 */
export function fakeAccounts(root: string, c: Call, o: { chowns?: string[]; failUserdel?: boolean } = {}): Partial<ExecResult> | undefined {
  const at = (rel: string) => join(root, rel);
  const read = (rel: string) => (existsSync(at(rel)) ? readFileSync(at(rel), "utf8") : "");
  const write = (rel: string, text: string) => { mkdirSync(join(at(rel), ".."), { recursive: true }); writeFileSync(at(rel), text); };
  const drop = (rel: string, name: string) => write(rel, read(rel).split("\n").filter((l) => l.split(":")[0] !== name || l === "").join("\n"));
  const has = (rel: string, name: string) => read(rel).split("\n").some((l) => l.split(":")[0] === name);
  const name = c.args.at(-1)!;
  switch (c.cmd) {
    case "useradd": {
      if (has("etc/passwd", name)) return { code: 9, stderr: `useradd: user '${name}' already exists` };
      const home = c.args[c.args.indexOf("--home-dir") + 1]!, shell = c.args[c.args.indexOf("--shell") + 1]!;
      write("etc/passwd", `${read("etc/passwd")}${name}:x:${FAKE_NET_UID}:${FAKE_NET_UID}::${home}:${shell}\n`);
      write("etc/group", `${read("etc/group")}${name}:x:${FAKE_NET_UID}:\n`);
      write("etc/shadow", `${read("etc/shadow")}${name}:!:20000::::::\n`);
      return {};
    }
    case "usermod":
      if (c.args[0] === "--lock") write("etc/shadow", read("etc/shadow").split("\n").map((l) => (l.split(":")[0] === name && !l.split(":")[1]!.startsWith("!") ? l.replace(":", ":!") : l)).join("\n"));
      return {};
    case "userdel":
      if (o.failUserdel) return { code: 8, stderr: `userdel: user ${name} is currently used by process 4242` };
      if (!has("etc/passwd", name)) return { code: 6, stderr: `userdel: user '${name}' does not exist` };
      drop("etc/passwd", name); drop("etc/shadow", name); drop("etc/group", name);
      return {};
    case "groupdel": drop("etc/group", name); return {};
    case "chown": o.chowns?.push(`${c.args[0]} ${c.args[1]!.startsWith(root) ? c.args[1]!.slice(root.length) : c.args[1]}`); return {};
    case "chmod": if (c.args[1]!.startsWith(root) && existsSync(c.args[1]!)) chmodSync(c.args[1]!, parseInt(c.args[0]!, 8)); return {};
    default: return undefined;
  }
}

/** A minimal account database under root (root and one person), as on a fresh Ubuntu. */
export function seedAccounts(root: string): void {
  mkdirSync(join(root, "etc"), { recursive: true });
  writeFileSync(join(root, "etc/passwd"), "root:x:0:0:root:/root:/bin/bash\nnico:x:1000:1000:Nico:/home/nico:/bin/bash\n");
  writeFileSync(join(root, "etc/group"), "root:x:0:\nnico:x:1000:\n");
  writeFileSync(join(root, "etc/shadow"), "root:*:20000:0:99999:7:::\nnico:$6$salt$hash:20000:0:99999:7:::\n");
}

/** A machine-key reader for loadMachineKey tests: the file's real bytes, with the mode and owner a test wants. */
export function fakeKeyFile(path: string, mode: number, uid: number): () => { data: Buffer; mode: number; uid: number } {
  return () => ({ data: readFileSync(path), mode, uid });
}

/**
 * An in-memory LockFs (mirror-lock.ts) for one simulated machine: share one
 * between several MirrorLocks (different pids) to model the agent and the
 * CLI. Every pid is running (start time "1") unless listed in `dead`, or
 * given another start time in `starts` (pid reuse). `beforeBreak` runs just
 * before a stale lock is renamed away: the moment another process may slip in.
 */
export function memLockFs(o: { dead?: Set<number>; starts?: Map<number, string> } = {}) {
  const files = new Map<string, string>();
  const dead = o.dead ?? new Set<number>();
  const starts = o.starts ?? new Map<number, string>();
  const fs = {
    files, dead, starts,
    beforeBreak: null as null | (() => void),
    create: (p: string, t: string) => { if (files.has(p)) return false; files.set(p, t); return true; },
    read: (p: string) => files.get(p) ?? null,
    breakStale: (p: string, expected: string) => {
      const hook = fs.beforeBreak; fs.beforeBreak = null; hook?.();
      const got = files.get(p);
      if (got === undefined) return false;
      if (got !== expected) return false; // a fresh lock: left in place
      files.delete(p);
      return true;
    },
    remove: (p: string) => { files.delete(p); },
    processStart: (pid: number) => (dead.has(pid) ? null : starts.get(pid) ?? "1"),
  };
  return fs;
}

/**
 * A well-formed but fake JIT config (#40): base64 JSON of the runner's three
 * config files, each base64 of a JSON object. `marker` goes into
 * .credentials_rsaparams so a test can look for it (it must never leak).
 */
export function fakeJitConfig(marker = "fake-rsa-private-part"): string {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  return b64(JSON.stringify({
    ".runner": b64(JSON.stringify({ agentId: 7, agentName: "sdrr-abcdefghij-0-7", poolId: 1, serverUrl: "https://example.invalid/", workFolder: "_work", ephemeral: true })),
    ".credentials": b64(JSON.stringify({ scheme: "OAuth", data: { clientId: "00000000-0000-0000-0000-000000000000", authorizationUrl: "https://example.invalid/token" } })),
    ".credentials_rsaparams": b64(JSON.stringify({ d: marker, modulus: "AQAB", exponent: "AQAB" })),
  }));
}
