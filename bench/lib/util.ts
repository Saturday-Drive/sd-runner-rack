/**
 * Small shared helpers: running commands, logging, failing closed, and the
 * number formatting the harness has always used.
 *
 * The harness was first written in Python. Results files, profile ids and
 * the summary tables must stay comparable across that port (old-machine
 * baselines are compared with every later machine, PERFORMANCE.md), so a few
 * helpers here reproduce Python's exact behaviour:
 *   - pyFixed / pyRound: Python's round() and f"{x:.Nf}" round the EXACT
 *     binary value, and break exact ties to even (2.5 -> 2). JavaScript's
 *     toFixed breaks ties upwards, and Math.round doesn't take decimals.
 *   - pyJsonDumps: json.dumps(..., sort_keys=True) with its default
 *     separators (", " and ": ") and ensure_ascii, used for the profile id.
 */

import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { readFileSync } from "node:fs";

// ------------------------------------------------------------------ failing closed

/**
 * Thrown instead of exiting, so every `finally` on the way up still runs
 * (removing containers and scratch). bench.ts prints the message and exits 1.
 * This is what Python's sys.exit("message") did.
 */
export class Exit extends Error {}

export function die(msg: string): never {
  throw new Exit(msg);
}

/** A command that ran past its timeout (Python's subprocess.TimeoutExpired). */
export class TimeoutExpired extends Error {}

// ------------------------------------------------------------------ logging

/**
 * `s` made safe to print on a terminal or store as text: terminal escape
 * sequences (CSI `ESC [ ...`, OSC `ESC ] ... BEL|ST`, other `ESC x`) and every
 * control character except newline and tab (C0, DEL, C1) are removed, then
 * the result is capped at `max` characters (the END is kept: log tails are
 * read from the bottom).
 *
 * Why: the harness runs as root on s5, and some text it prints or stores
 * comes from the job (step names, the container log tail, file names in its
 * scratch). A job could otherwise send OSC 52 (write the clipboard), retitle
 * the terminal, or hide lines with cursor moves.
 */
export function printable(s: unknown, max = Infinity): string {
  const clean = String(s ?? "")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "")     // OSC ... BEL / ST (or to the end)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]?/g, "")            // CSI ... final byte
    .replace(/\x1b[\s\S]?/g, "")                          // any other ESC x
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");       // C0 (but \t \n), DEL, C1
  return clean.length > max ? clean.slice(clean.length - max) : clean;
}

/** Where log lines go. Tests swap `write` to keep the test reporter's stdout clean. */
export const logSink = { write: (s: string): void => { process.stdout.write(s); } };

/** One timestamped line on the terminal. Always passed through printable(). */
export function log(msg: string): void {
  const t = new Date();
  const hh = String(t.getHours()).padStart(2, "0");
  const mm = String(t.getMinutes()).padStart(2, "0");
  const ss = String(t.getSeconds()).padStart(2, "0");
  logSink.write(`[${hh}:${mm}:${ss}] ${printable(msg)}\n`);
}

// ------------------------------------------------------------------ commands

export type ShResult = { code: number; stdout: string; stderr: string };

/**
 * Run a command and wait for it.
 *   check   (default true): a non-zero exit is an error (CalledProcessError).
 *   capture (default false): collect stdout/stderr instead of showing them.
 *   timeoutMs: kill it after this long and throw TimeoutExpired.
 */
export function sh(cmd: string[], opts: { check?: boolean; capture?: boolean; timeoutMs?: number; input?: string } = {}): ShResult {
  const { check = true, capture = false, timeoutMs, input } = opts;
  const o: SpawnSyncOptions = {
    encoding: "utf8",
    stdio: capture ? ["pipe", "pipe", "pipe"] : ["inherit", "inherit", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  };
  if (timeoutMs) o.timeout = timeoutMs;
  if (input !== undefined) { o.input = input; if (!capture) o.stdio = ["pipe", "inherit", "inherit"]; }
  const r = spawnSync(cmd[0], cmd.slice(1), o);
  const err = r.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ETIMEDOUT") throw new TimeoutExpired(`${cmd.join(" ")}: timed out after ${timeoutMs} ms`);
  if (err) {
    if (check) throw new Exit(`${cmd[0]}: ${err.message}`);
    return { code: 127, stdout: "", stderr: err.message };
  }
  const res = { code: r.status ?? 1, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "") };
  if (check && res.code !== 0) {
    throw new Exit(`command failed (exit ${res.code}): ${cmd.join(" ")}${res.stderr ? `\n${res.stderr.trim()}` : ""}`);
  }
  return res;
}

/** Run a command, return stdout ('' if it's missing or fails). host.py's run(). */
export function run(cmd: string[], timeoutMs = 30_000): string {
  try {
    return sh(cmd, { check: false, capture: true, timeoutMs }).stdout;
  } catch {
    return "";
  }
}

/** Read a small text file, trimmed; `def` if it can't be read. */
export function read(path: string, def = ""): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return def;
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function isRoot(): boolean {
  return typeof process.geteuid === "function" && process.geteuid() === 0;
}

// ------------------------------------------------------------------ Python-compatible numbers

/**
 * x formatted with `digits` decimals exactly as Python's f"{x:.{digits}f}".
 * toFixed already rounds the exact binary value correctly; only exact ties
 * (…5 followed by nothing but zeros) differ, and those go to the even digit.
 */
export function pyFixed(x: number, digits: number): string {
  if (!Number.isFinite(x)) return String(x);
  const exact = Math.abs(x).toFixed(100); // the full decimal expansion of the double
  const [ip, fp] = exact.split(".");
  const tail = fp.slice(digits);
  const isTie = tail[0] === "5" && /^0*$/.test(tail.slice(1));
  // Not a tie: toFixed is exact. (It keeps the sign of small negatives,
  // "-0.0", as Python does.)
  if (!isTie) return x.toFixed(digits);
  // Exact tie: keep the even last digit (round half to even).
  const kept = ip + fp.slice(0, digits); // all digits, no point
  const last = Number(kept[kept.length - 1]);
  let n = BigInt(kept);
  if (last % 2 === 1) n += 1n;
  let s = n.toString().padStart(digits + 1, "0");
  s = digits ? `${s.slice(0, -digits)}.${s.slice(-digits)}` : s;
  return (x < 0 ? "-" : "") + s; // Python: f"{-0.5:.0f}" == "-0"
}

/** Python's round(x, digits) (and round(x) for digits = 0). */
export function pyRound(x: number, digits = 0): number {
  return Number(pyFixed(x, digits));
}

/** Python's f"{x:,.{digits}f}": the same, with thousands separators. */
export function pyFixedGrouped(x: number, digits: number): string {
  const s = pyFixed(x, digits);
  const neg = s.startsWith("-");
  const [ip, fp] = (neg ? s.slice(1) : s).split(".");
  const grouped = ip.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (neg ? "-" : "") + grouped + (fp !== undefined ? "." + fp : "");
}

/** statistics.median of the non-null values, or null when there are none. */
export function median(xs: Array<number | null | undefined>): number | null {
  const v = xs.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/**
 * json.dumps(obj, sort_keys=True) with Python's defaults: ", " and ": "
 * separators, and ensure_ascii (every non-ASCII character as \uXXXX).
 * Only what the profile id needs: objects, strings, integers, booleans, null.
 */
export function pyJsonDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isInteger(v)) throw new Error(`pyJsonDumps: floats aren't supported (${v})`);
    return String(v);
  }
  if (typeof v === "string") {
    return JSON.stringify(v).replace(/[\u0080-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  if (Array.isArray(v)) return "[" + v.map(pyJsonDumps).join(", ") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).sort().map((k) => `${pyJsonDumps(k)}: ${pyJsonDumps(o[k])}`).join(", ") + "}";
}

/** Python's str() of a value as it prints in f-strings (floats keep ".0"). */
export function pyStrFloat(x: unknown): string {
  if (typeof x === "number" && Number.isInteger(x)) return `${x}.0`;
  return String(x);
}

/** Compare tuples of strings the way Python's sorted() does (code point order). */
export function cmpTuple(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}
