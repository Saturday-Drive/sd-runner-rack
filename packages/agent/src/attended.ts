/**
 * The attended Claude Code path of THREAT-MODEL rule 6 (Nico, 2026-11-20):
 * Claude Code may run `./setup.sh` (and the `sdrr enroll` / `sdrr update`
 * it drives) for THIS machine, in an attended interactive session, with a
 * person approving each machine-changing step at the permission prompt and
 * authenticating root themselves. Claude Code's Bash tool has no terminal
 * (stdin is /dev/null, no controlling TTY: checked 2026-11-20 on Claude Code
 * 2.1.327), so the normal "stdin and stdout are a TTY" check can't hold
 * there; this module is what replaces it in that one mode.
 *
 * What it checks, from the process table (/proc), not from the environment
 * (sudo's env_reset clears CLAUDECODE and friends before root sees them):
 *   - an ancestor of this process is Claude Code (`claude`, or node running
 *     @anthropic-ai/claude-code's cli.js);
 *   - that Claude Code process has a controlling terminal (an interactive
 *     session runs in one; CI and most headless runs don't);
 *   - that Claude Code process does NOT run as root (real or effective uid
 *     0, from /proc/<pid>/status). A root session (`ssh root@vps` then
 *     `claude`, `sudo claude`, `sudo -i` then `claude`) gets root for
 *     every step without the person typing a password, which is the same
 *     hole as NOPASSWD sudo (refused in setup.sh) and breaks "the person
 *     authenticates root". Common on cloud servers, where root logins are
 *     the default. An unreadable uid is refused too (fail closed);
 *   - its command line has none of the headless or no-prompt flags
 *     (-p/--print, --dangerously-skip-permissions, a --permission-mode
 *     that skips or auto-answers prompts, the SDK stream formats, an
 *     external permission-prompt tool).
 *
 * IMPORTANT, what this is and isn't: a guardrail against the obvious ways
 * to run setup unattended (CI, `claude -p`, a bypass mode, an ssh command
 * from another machine). It is NOT proof that a person is present: a
 * process can be named `claude`, and the mode can be switched inside the
 * session after start (the PreToolUse hook checks the live mode). The real
 * gates are the person: the permission prompt for each step, and the
 * password they type into the system askpass window (or their own terminal).
 *
 * The same rules are in setup.sh (claude_problems); test-setup.sh checks the
 * flag lists match.
 */

import { readFileSync } from "node:fs";

/** One process on the way up from this one: what the decision needs. */
export interface ProcInfo {
  pid: number; comm: string; ttyNr: number; argv: string[];
  /** Real and effective uid from /proc/<pid>/status; null = unreadable (treated as root: fail closed). */
  uids: { real: number; effective: number } | null;
}

/**
 * Claude Code command-line flags that mean "nobody is asked" (headless, or
 * prompts skipped / auto-answered). Long options match exactly or as
 * `--opt=value`; `-p` also inside a short-option cluster (`-cp`).
 * Same list as setup.sh CLAUDE_REFUSED_FLAGS.
 */
export const CLAUDE_REFUSED_FLAGS = [
  "--print", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions",
  "--permission-prompt-tool", "--input-format", "--output-format", "--sdk-url",
  // These can switch the prompt or the project hook off without a visible mode:
  // inline settings (defaultMode, disableAllHooks), leaving out the project
  // settings (no sdrr-guard), or pre-approving tools.
  "--settings", "--setting-sources", "--allowedTools", "--allowed-tools",
] as const;

/** --permission-mode values that skip or auto-answer prompts. Same list as setup.sh CLAUDE_REFUSED_MODES. */
export const CLAUDE_REFUSED_MODES = ["bypassPermissions", "dontAsk", "auto"] as const;

/** How far up the process tree we look (a real chain is a handful deep). */
const MAX_DEPTH = 64;

/**
 * Parse /proc/<pid>/stat: "pid (comm) state ppid pgrp session tty_nr ...".
 * comm may itself contain spaces and parentheses, so split at the LAST ")".
 */
export function parseProcStat(text: string): { comm: string; ppid: number; ttyNr: number } | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const comm = text.slice(open + 1, close);
  const rest = text.slice(close + 1).trim().split(/\s+/);
  // rest[0] state, [1] ppid, [2] pgrp, [3] session, [4] tty_nr
  const ppid = Number(rest[1]);
  const ttyNr = Number(rest[4]);
  if (!Number.isInteger(ppid) || !Number.isInteger(ttyNr)) return null;
  return { comm, ppid, ttyNr };
}

/**
 * The real and effective uid from /proc/<pid>/status ("Uid:\treal\teffective\tsaved\tfs").
 * null when the line is missing or malformed.
 */
export function parseProcStatusUids(text: string): { real: number; effective: number } | null {
  // The FIRST Uid: line only, each field all digits up to a tab, space or the
  // end: the same input setup.sh's proc_uids accepts (grep -m1, ^[0-9]+$).
  const line = text.split("\n").find((l) => l.startsWith("Uid:"));
  const m = line === undefined ? null : /^Uid:[ \t]+(\d+)[ \t]+(\d+)(?:[ \t]|$)/.exec(line);
  return m ? { real: Number(m[1]), effective: Number(m[2]) } : null;
}

/**
 * The ancestors of `start` (its parent first), read from `procRoot`. Stops at
 * pid 1, at an unreadable entry, or after MAX_DEPTH. Never throws: an
 * unreadable table is just a short (or empty) chain, which the decision
 * treats as "no Claude Code found" (fail closed).
 */
export function readAncestors(procRoot = "/proc", start: number = process.pid,
  read: (path: string) => string = (p) => readFileSync(p, "latin1")): ProcInfo[] {
  const out: ProcInfo[] = [];
  let pid = start;
  for (let i = 0; i < MAX_DEPTH; i++) {
    let stat: ReturnType<typeof parseProcStat>;
    try { stat = parseProcStat(read(`${procRoot}/${pid}/stat`)); } catch { break; }
    if (!stat) break;
    if (pid !== start) {
      let argv: string[] = [];
      try { argv = read(`${procRoot}/${pid}/cmdline`).split("\0").filter((a) => a !== ""); } catch { /* empty argv */ }
      let uids: ProcInfo["uids"] = null;
      try { uids = parseProcStatusUids(read(`${procRoot}/${pid}/status`)); } catch { /* unknown: refused if this is Claude Code */ }
      out.push({ pid, comm: stat.comm, ttyNr: stat.ttyNr, argv, uids });
    }
    if (stat.ppid <= 1 || stat.ppid === pid) break;
    pid = stat.ppid;
  }
  return out;
}

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** Claude Code itself: the native `claude` binary, or node running the npm package's cli.js. */
export function isClaudeProcess(p: ProcInfo): boolean {
  if (p.comm === "claude") return true;
  if (p.argv[0] !== undefined && base(p.argv[0]) === "claude") return true;
  const script = p.argv[1] ?? "";
  return /(?:^|\/)@anthropic-ai\/claude-code\/cli\.m?js$/.test(script) || (script !== "" && base(script) === "claude");
}

/** The refused flags found in one Claude Code command line ([] = none). */
export function refusedClaudeFlags(argv: readonly string[]): string[] {
  const found: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    const name = a.split("=")[0]!;
    if ((CLAUDE_REFUSED_FLAGS as readonly string[]).includes(name)) found.push(name);
    else if (/^-[A-Za-z]*p[A-Za-z]*$/.test(a)) found.push("-p");
    else if (name === "--permission-mode") {
      const v = a.includes("=") ? a.slice(a.indexOf("=") + 1) : (argv[i + 1] ?? "");
      if ((CLAUDE_REFUSED_MODES as readonly string[]).includes(v)) found.push(`--permission-mode ${v}`);
    }
  }
  return found;
}

/**
 * [] when this process was started from an attended, interactive Claude
 * Code session (as far as the process table can tell); else what's wrong.
 * The NEAREST Claude Code ancestor decides (a nested session is judged by
 * itself, not by the one around it).
 */
export function attendedClaudeProblems(chain: readonly ProcInfo[]): string[] {
  const claude = chain.find(isClaudeProcess);
  if (!claude) return ["not started from a Claude Code session (no `claude` process above this one): --claude is only for an attended Claude Code session on this machine"];
  const problems: string[] = [];
  // The person authenticates root (rule 6): a Claude Code that is already
  // root would get it for every step with no password typed.
  if (claude.uids === null) {
    problems.push(`can't tell which user Claude Code (pid ${claude.pid}) runs as (/proc/${claude.pid}/status unreadable): refused, since a root session would skip your password`);
  } else if (claude.uids.real === 0 || claude.uids.effective === 0) {
    problems.push(`Claude Code (pid ${claude.pid}) runs as root: every step would get root without you typing a password (THREAT-MODEL rule 6: you authenticate root). Log in as your normal user (one with sudo rights), start claude there and try again, or run ./setup.sh yourself in your terminal`);
  }
  if (claude.ttyNr === 0) problems.push(`Claude Code (pid ${claude.pid}) has no terminal: a headless or background session can't set up a machine`);
  const flags = refusedClaudeFlags(claude.argv);
  if (flags.length) {
    problems.push(`Claude Code (pid ${claude.pid}) was started with ${flags.join(", ")}: setup needs a session where a person approves each step at the permission prompt`);
  }
  return problems;
}
