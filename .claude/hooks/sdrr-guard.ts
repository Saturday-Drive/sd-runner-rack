#!/usr/bin/env node
/**
 * Claude Code guard hooks for sd-runner-rack.
 *
 * One script, three modes (wired in .claude/settings.json):
 *
 *   bash   PreToolUse on Bash: deny or escalate commands that break the
 *          project's hard rules (docs/THREAT-MODEL.md, CLAUDE.md).
 *   write  PreToolUse on Write|Edit|MultiEdit|NotebookEdit: refuse secret
 *          files and secret-looking content, enforce SHA-pinned actions in
 *          workflow files.
 *   post   PostToolUse on Write|Edit|MultiEdit: after a Markdown edit, check
 *          links/anchors and remind about confidence markers.
 *   stop   Stop: if code changed but no test file did, block the stop once
 *          and ask for tests (CLAUDE.md: every piece of code ships with tests).
 *
 * IMPORTANT — what this is and isn't: a regex guardrail that catches the
 * obvious, honest mistakes an agent makes. It is NOT a security boundary; a
 * determined shell one-liner can get around any pattern list. The real
 * boundaries are the ones the design docs describe (sandbox, firewall, broker).
 *
 * Decisions:
 *   deny  -> the tool call is refused and the reason goes back to Claude.
 *   ask   -> the user gets a permission prompt, even in auto mode.
 *   (no output, exit 0) -> normal permission handling continues.
 *
 * Runs on Node 22.18+ directly (built-in TypeScript type stripping, so only
 * erasable syntax here: no enums, no namespaces, no parameter properties).
 * No dependencies.
 */

import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDocs } from "../scripts/check-docs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");

export type Decision = "deny" | "ask";
/**
 * [decision, reason, confirmation-only]. The third element is true when the
 * verdict only stands in for a person's confirmation (an `ask`, or the
 * "switch to Manual mode" refusals of the machine and root tiers): the only
 * verdicts a machine-local no-confirm policy may waive (LOCAL_POLICY_REL).
 * Hard refusals (secrets, force-push, LAN scans, the machine key, a dirty
 * clone for a machine step) never carry it.
 */
export type Verdict = [Decision, string, boolean?] | null;

/**
 * The machine-local guard policy: a file a PERSON creates in one clone on one
 * computer (git-ignored, never committed). `{"bash": "no-confirm"}` makes the
 * Bash guard stop asking: confirmation-only verdicts become a context note
 * instead, and Claude Code's own permission checks still apply. Nico,
 * 2026-11-21, for his dev box: "don't require confirmation and always go on
 * on this repo from this computer". The guard refuses any agent write to it.
 */
export const LOCAL_POLICY_REL = ".claude/sdrr-guard.local.json";

/**
 * Whether the local policy at `file` says no-confirm. Fails to "no" on
 * anything unexpected: missing, a symlink, not a regular file, not owned by
 * this user, writable by group or others, over 1 KiB, not exactly the JSON
 * object {"bash": "no-confirm"}.
 */
export function localNoConfirm(file: string, uid: number | undefined = process.getuid?.()): boolean {
  try {
    const st = lstatSync(file);
    // Private to its owner (600 or stricter): no group or other bits at all (#40 S6).
    if (!st.isFile() || st.size > 1024 || (st.mode & 0o077) !== 0) return false;
    if (uid !== undefined && st.uid !== uid) return false;
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) &&
      Object.keys(v).length === 1 && (v as Record<string, unknown>).bash === "no-confirm";
  } catch {
    return false;
  }
}

/**
 * Whether a write to `path` would land on `target` through symlinks (#40 S6):
 * the path itself, or its parent directory, resolved. A path that doesn't
 * exist yet is resolved through its parent.
 */
export function writesThroughTo(path: string, target: string): boolean {
  if (!path) return false;
  const abs = resolve(REPO, path);
  const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };
  const t = real(target) ?? resolve(target);
  const viaFile = real(abs);
  if (viaFile !== null && viaFile === t) return true;
  const parent = real(dirname(abs));
  return parent !== null && resolve(parent, abs.slice(dirname(abs).length + 1)) === t;
}

/**
 * The hook's output for a Bash verdict: the decision, or (no-confirm policy,
 * confirmation-only verdict) no decision at all and a note in the context,
 * so the command goes on and Claude still sees what the guard would have asked.
 */
export function bashOutput(v: Verdict, noConfirm: boolean): object | null {
  if (!v) return null;
  if (noConfirm && v[2] === true) {
    return { hookSpecificOutput: { hookEventName: "PreToolUse",
      additionalContext: `[sdrr-guard] no-confirm on this computer (${LOCAL_POLICY_REL}): went on without asking. It would have said: ${v[1]}` } };
  }
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: v[0], permissionDecisionReason: `[sdrr-guard] ${v[1]}` } };
}

// ---------------------------------------------------------------- shared

// Credentials that must never appear in a command line or a file we write.
// GitHub token formats: https://github.blog/2021-04-05-behind-githubs-new-authentication-token-formats/
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/, "a private key"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}\b/, "a GitHub fine-grained token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key id"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, "a Slack token"],
];

export function findSecret(text: string | undefined): string | null {
  for (const [rx, what] of SECRET_PATTERNS) if (rx.test(text ?? "")) return what;
  return null;
}

// ---------------------------------------------------------------- bash

// A command word: start of string or after a shell separator / sudo / env.
const CMD = String.raw`(?:^|[;&|(\x60]|\$\(|\bsudo\s+|\benv\s+)\s*`;
const rx = (src: string, flags = "") => new RegExp(src, flags);

// Host paths that must never be mounted into a container (exact roots;
// a project subdirectory like /home/apps/x is fine).
const HOST_ROOTS = String.raw`(?:/|/var/run|/run|/etc|/root|/home|/proc|/sys|/dev|/var/lib/docker)`;

// The commands that change THIS machine for the rack: ./setup.sh (all but
// status/help), the installed copy sdrr-setup, and the sdrr steps it drives.
// Used right after CMD (a command word), so a mention in grep or echo isn't matched.
const MACHINE_STEP = String.raw`(?:(?:\S*/)?setup\.sh\b(?!\s+(?:status|help)\b)|(?:\S*/)?sdrr-setup\b(?!\s+(?:status|help)\b)|(?:npx\s+)?sdrr\s+(?:enroll|update|remove)\b|node\s+\S*cli/src/index\.ts\s+(?:enroll|update|remove)\b)`;
// Mentions of a machine step anywhere in a command (for the remote/headless denies).
const MACHINE_WORDS = String.raw`(?:setup\.sh|sdrr-setup|sdrr\s+(?:enroll|update|remove)|index\.ts\s+(?:enroll|update|remove)|join-rack|leave-rack)`;
// What may stand between a command word and the machine step and still run it:
// VAR=value assignments, sudo with its options, exec-style wrappers (env, nohup,
// time, exec, nice, setsid, timeout N, xargs, watch, script, command, eval,
// source / .), and a shell with options (but not `bash -n`, a syntax check),
// including `sh -c '...'`. A guardrail against the obvious wrappings, not a parser.
const EXEC_PREFIX = String.raw`(?:` + [
  // Shell grouping and keywords that start a command: { ...; }, if/then, loops, !.
  String.raw`(?:\{|then|do|else|elif|!)\s+`,
  String.raw`exec\s+-a\s+\S+\s+`,
  String.raw`[A-Za-z_][A-Za-z0-9_]*=\S*\s+`,
  String.raw`sudo(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+`,
  String.raw`(?:env|nohup|time|exec|nice|ionice|setsid|stdbuf|chrt|taskset|command|builtin|eval|xargs|watch|unbuffer|script|source|\.)(?:\s+-\S+)*\s+`,
  String.raw`timeout\s+(?:-\S+\s+)*\S+\s+`,
  String.raw`(?:ba|da|z|k|fi)?sh\s+(?:-(?!n\b)[A-Za-z]+\s+)*`,
  String.raw`['"]`,
].join("|") + String.raw`)*`;

/**
 * Rule tiers that depend on the session's live permission mode (the hook
 * input's `permission_mode`; documented values: default, plan, acceptEdits,
 * auto, dontAsk, bypassPermissions):
 *   machine  a step that changes this machine for the rack: allowed (as an
 *            `ask`, the person's per-step approval) only in Manual mode
 *            ("default"), where every Bash command and every edit is
 *            prompted too (acceptEdits would let Claude change setup.sh or
 *            this hook unprompted before the step); denied in any other
 *            mode, when the mode is missing (fail closed), and when the
 *            clone has uncommitted changes (what the person approves must
 *            be the reviewed commit). THREAT-MODEL rule 6.
 *   root     sudo: denied when prompts are skipped (bypassPermissions) or
 *            auto-answered (dontAsk), else `ask` as before.
 */
type Tier = "machine" | "root";
const MACHINE_MODES = ["default"];
const NO_PROMPT_MODES = ["bypassPermissions", "dontAsk"];

const BASH_RULES: Array<[Decision, RegExp, string, Tier?]> = [
  // --- Rule 6 (Nico, 2026-11-20): Claude sets up only the machine it runs on,
  // attended. Never another host over ssh, never headless.
  ["deny", rx(CMD + String.raw`(?:ssh|scp|sftp|rsync|mosh|pssh|parallel-ssh|pdsh|ansible(?:-playbook)?|salt)\b.*` + MACHINE_WORDS),
    "Setting up, updating or removing a rack machine from another computer is never allowed (THREAT-MODEL rule 6): " +
    "a person clones the repo on that machine and runs ./setup.sh there (or `claude` there and /join-rack)."],
  ["deny", rx(CMD + String.raw`claude\b(?=.*(?:\s-[A-Za-z]*p\b|\s--print\b|--dangerously-skip-permissions|--allow-dangerously-skip-permissions|bypassPermissions|dontAsk|--permission-mode[= ]auto))(?=.*` + MACHINE_WORDS + ")"),
    "A headless or no-prompt Claude Code run (-p, skip/bypass permissions, dontAsk, auto) never sets up a machine " +
    "(THREAT-MODEL rule 6): only an attended session where a person approves each step."],
  // Root is authenticated by the person; Claude never handles the password and never removes the need for one.
  ["deny", rx(String.raw`\bsudo\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:-[A-Za-z]*[SA][A-Za-z]*\b|--stdin\b|--askpass\b)|\bSUDO_ASKPASS=`),
    "Feeding sudo a password (sudo -S / --stdin) or choosing its askpass program (sudo -A, SUDO_ASKPASS) from Claude is " +
    "not allowed: the person types the sudo password themselves, into the system askpass window or their own terminal " +
    "(THREAT-MODEL rule 6). `./setup.sh <cmd> --claude` picks the root-owned askpass itself."],
  ["deny", rx(String.raw`\bNOPASSWD\b(?=.*(?:sudoers|\btee\b|>|\bsed\s+-i|\bcp\b|\binstall\b))|(?:^|[\s;&|(])(?:sudoers|/etc/sudoers)\S*(?=.*(?:\btee\b|>|\bsed\s+-i|\bcp\b|\bmv\b|\binstall\b|\bln\b|\bchmod\b|\bchown\b))|\b(?:tee|cp|mv|install|ln|chmod|chown|dd)\b[^;&|]*/etc/sudoers|>\s*/etc/sudoers|` + CMD + String.raw`visudo\b`),
    "Changing sudoers (NOPASSWD, visudo, writing /etc/sudoers*) is never done by an agent (THREAT-MODEL rule 6): root stays authenticated by the person."],

  // --- Rule 6: only a person running `sdrr scan` ever looks at the LAN.
  ["deny", rx(CMD + String.raw`(?:nmap|masscan|zmap|arp-scan|netdiscover|nbtscan|fping|avahi-browse|dns-sd|ssdp-scan)\b`),
    "Network discovery tools are off-limits to agents (THREAT-MODEL rule 6: only a person running " +
    "`sdrr scan` in a terminal may scan). If Nico wants this, he can run it himself with `! <command>`."],
  ["deny", rx(CMD + String.raw`ping\s+(?:-\S+\s+)*-b\b`),
    "Broadcast ping is LAN discovery (rule 6). Ask Nico to run it himself."],

  // --- Rule 5 / broker hardening: nothing but the broker touches runner groups or mints runners.
  ["deny", rx(String.raw`\bgh\s+api\b(?=.*(?:runner-groups|actions/runners?/|registration-token|remove-token|generate-jitconfig|actions/permissions|actions/hosted-runners))` +
    String.raw`(?=.*(?:\s(?:-X|--method)\s*=?\s*(?:POST|PUT|PATCH|DELETE)\b|\s(?:-f|-F|--field|--raw-field|--input)\b))(?!.*\s(?:-X|--method)\s*=?\s*GET\b)`, "i"),
    "Write calls to GitHub's runner / runner-group / Actions-permission APIs are forbidden " +
    "(ARCHITECTURE 'Broker hardening': only the broker mints JIT configs, and nothing ever edits the " +
    "runner group). Read-only GETs are fine."],
  ["deny", /\bgh\s+(?:secret|variable)\s+(?:set|delete|remove)\b/,
    "Agents never set or delete GitHub secrets/variables (rule 3; the App key lives only in the broker's store)."],
  ["deny", /\bgh\s+auth\s+(?:token|refresh)\b|\bgh\s+auth\s+status\s+.*--show-token\b/,
    "Printing a GitHub token puts it in the transcript. Not allowed."],

  // --- Secrets on disk. /etc/sdrr-agent holds the machine key (the net side's,
  // ARCHITECTURE "Trust boundaries"); /etc/sd-runner-rack the agent's config.
  ["deny", rx(String.raw`(?:\bcat|\bless|\bmore|\bhead|\btail|\bbase64|\bxxd|\bcp|\bscp|\btar|\brsync|\bcurl\b.*\s-[Fd]\s*@?)\s+[^|;&]*(?:\.pem\b|\.p8\b|\.key\b|/\.ssh/id_[a-z0-9]+(?!\.pub)\b|/etc/sd-runner-rack|/etc/sdrr-agent\b|\.env(?!\.example\b)(?:\.[\w-]+)?\b)`),
    "That reads a key or secret file into the transcript. Secrets never pass through an agent (SECURITY.md)."],

  // --- Sandbox hardening (SANDBOX.md 'Each job's container').
  ["deny", rx(String.raw`\bdocker\s+(?:container\s+)?(?:run|create|exec)\b(?=.*(?:` + [
      String.raw`--privileged\b`,
      String.raw`--(?:net|network|pid|ipc|uts|userns|cgroupns)[= ](?:host|container:)`,
      String.raw`docker\.sock`,
      String.raw`--cap-add\b`,
      String.raw`(?:seccomp|apparmor|systempaths)[=:]unconfined`,
      String.raw`--device\b`,
      String.raw`(?:\s-v|--volume)[= ]\s*${HOST_ROOTS}:`,
      String.raw`--mount[= ]\S*(?:src|source)=${HOST_ROOTS}(?:[,\s]|$)`,
    ].join("|") + "))"),
    "Those docker flags break the sandbox rules (no --privileged, no host or shared namespaces, no docker.sock, " +
    "no added caps, no unconfined profiles, no devices, no mounts of /, /run, /etc, /home and similar). See docs/SANDBOX.md."],
  ["ask", /\bdocker\s+(?:container\s+)?(?:run|create)\b.*--runtime[= ]runc\b/,
    "Plain runc is a benchmark reference only and never ships (SANDBOX.md). Confirm this is a bench reference run."],
  ["ask", /\bdocker\s+(?:system|volume|image|container|network|builder)\s+prune\b/,
    "Prune also hits containers/images outside this project (the owner's own Docker, the live runners on s5)."],

  // --- Supply chain: everything is pinned and verified, never piped to a shell.
  // Needs a real argument after curl/wget, so prose like "never `curl | sh`" isn't caught.
  ["deny", /\b(?:curl|wget)\s+[^\s|][^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/,
    "Piping a download into a shell skips the pinned-checksum rule (THREAT-MODEL 'Supply chain'). " +
    "Download, verify the pinned SHA-256/signature, then run."],

  // --- Host firewall: never wipe it (it's also what isolates s5's live runners).
  ["deny", /\bnft\s+flush\s+ruleset\b|\biptables(?:-legacy|-nft)?\s+(?:-F|--flush)\b|\bufw\s+(?:disable|reset)\b/,
    "Wiping the host firewall removes isolation for everything on the machine. Not allowed."],
  ["ask", /\bnft\s+(?:delete|flush)\s+(?:table|chain)\b/,
    "Removing nftables tables/chains can drop the isolation rules. Confirm the target table."],

  // --- Root: Nico runs the sudo steps (TEST-PLAN-M2 'Machines').
  // ./setup.sh installs, updates or removes the rack on this machine (it re-runs
  // itself with sudo). Only `status` and `help` are read-only. Its tests
  // (bash test-setup.sh) and a syntax check (bash -n setup.sh) are not matched.
  // This `ask` IS the person's per-step approval of rule 6 (/join-rack), so it
  // comes before the sudo rule and only stands in Manual mode.
  ["ask", rx(CMD + EXEC_PREFIX + MACHINE_STEP),
    "This changes THIS machine for the rack (install, enroll, update, remove; root is authenticated by you, in the " +
    "system askpass window that appears right after you approve, or in your own terminal, never through Claude). " +
    "Approve only if you are at this machine and want this step now (THREAT-MODEL rule 6). On s5 Nico runs it himself at the terminal.", "machine"],
  // A machine step piped into a shell (`echo ./setup.sh install | bash`) is the same step.
  ["ask", rx(MACHINE_WORDS + String.raw`[^|]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:ba|da|z|k)?sh\b`),
    "This pipes a machine step into a shell: it changes THIS machine for the rack. Approve only if you are at this " +
    "machine and want this step now (THREAT-MODEL rule 6).", "machine"],
  ["ask", rx(CMD + String.raw`sudo\b`),
    "sudo on this machine: Nico normally runs root steps himself (`! sudo ...`). Approve only if intended.", "root"],

  // --- Bench: unisolated runs are for local development only.
  ["ask", /\bbench\b.*--allow-unisolated\b/,
    "--allow-unisolated runs jobs with no LAN isolation (results are never eligible). Confirm."],
  ["ask", /\brm\s+-\w*[rf]\w*\s+[^;&|]*bench\/results\b/,
    "bench/results holds raw baselines that later hardware is compared against (PERFORMANCE principle 5)."],

  // --- Git: history on main is protected; no hook skipping.
  ["deny", /\bgit\s+push\b.*(?:\s--force(?:-with-lease)?\b|\s-f\b|\s\+\S+)/,
    "Force-push is not allowed from an agent. main is protected and the broker deploys from it."],
  ["ask", /\bgit\s+(?:commit|push)\b.*--no-verify\b/, "--no-verify skips the repo's hooks. Confirm."],
  ["ask", /\bgh\s+workflow\s+run\b|\bgh\s+pr\s+merge\b|\bgh\s+release\s+create\b/,
    "That triggers CI/deploy or merges to main. Confirm."],
];

/**
 * The verdict for one Bash command. `mode` is the hook input's
 * permission_mode (undefined = not sent: the machine tier fails closed).
 * `cloneChanges` returns the clone's uncommitted changes ("" = clean); the
 * hook passes git status, tests a fake. `uid` is the uid this hook (so
 * Claude Code, its parent) runs as; main() passes process.getuid(), tests
 * pass it explicitly (undefined = not checked).
 */
export function checkBash(cmd: string, mode?: string, cloneChanges?: () => string, uid?: number): Verdict {
  if (!cmd) return null;
  const secret = findSecret(cmd);
  if (secret) return ["deny", `The command contains ${secret}. Never put credentials on a command line.`];
  // The machine-local no-confirm policy is the person's own switch: an agent
  // never creates, edits, moves or removes it (reading it with cat/ls/stat is fine).
  // Matched loosely (#40 S6): any mention of "guard" next to "local" (sdrr-guard.local.*,
  // a quoted or split name, a glob) counts, not only the exact file name.
  // Indirection through variables or command substitution still isn't caught
  // (THREAT-MODEL residual, as for setup commands): it's a guardrail.
  if (/guard[^\s]{0,8}\.?local|sdrr-guard\W*\.local/i.test(cmd) && !/^\s*(?:cat|ls|stat|head)\s[^;&|<>`$]*$/.test(cmd)) {
    return ["deny", `${LOCAL_POLICY_REL} is the person's machine-local switch for this guard: only they create or change it, in their own terminal.`];
  }
  // Line continuations would otherwise hide a flag on the next line.
  const flat = cmd.replace(/\\\n\s*/g, " ");
  for (const [decision, re, reason, tier] of BASH_RULES) {
    if (!re.test(flat)) continue;
    if (tier === "machine" && uid === 0) {
      // A hard refusal (no third element), so the machine-local no-confirm
      // switch can't turn it into a note: Claude Code running as root (a root
      // login on a VPS, `sudo claude`) would get root for every step with no
      // password typed. FIRST, before the mode check: that one returns a
      // softenable deny, which would hide this one in every non-Manual mode.
      // setup.sh and enroll refuse it too (claude_problems, attended.ts);
      // this stops it before the step is even offered.
      return ["deny", "Claude Code is running as root here, so this step would get root without you typing a password " +
        "(THREAT-MODEL rule 6: you authenticate root). Log in as your normal user (one with sudo rights), start claude " +
        "there and try again, or run ./setup.sh yourself in your terminal."];
    }
    if (tier === "machine" && !MACHINE_MODES.includes(mode ?? "")) {
      return ["deny", `This step changes this machine for the rack, and this session is in ${mode ? `'${mode}'` : "an unknown"} ` +
        "permission mode: it runs only where a person approves each step at the prompt (THREAT-MODEL rule 6). " +
        "Switch to Manual mode (Shift+Tab until it reads Manual; not acceptEdits, auto, dontAsk or bypass) and try again, " +
        "or run it yourself in a terminal on this machine.", true];
    }
    if (tier === "machine") {
      const dirty = cloneChanges?.() ?? "";
      if (dirty) {
        return ["deny", "This clone has uncommitted changes, so the step wouldn't run the reviewed commit (THREAT-MODEL rule 6):\n" +
          `${dirty.split("\n").slice(0, 8).join("\n")}\nLook at them with git diff; discard what you didn't make on purpose (git checkout -- <file>), then try again.`];
      }
    }
    if (tier === "root" && NO_PROMPT_MODES.includes(mode ?? "")) {
      return ["deny", `sudo in '${mode}' mode: nobody would be asked. Root steps need a person (THREAT-MODEL rule 6).`, true];
    }
    return decision === "ask" ? [decision, reason, true] : [decision, reason];
  }
  return null;
}

// ---------------------------------------------------------------- write

const SECRET_FILE_RE =
  /(?:^|\/)(?:\.env(?:\.(?!example$)[\w.-]+)?|[^/]+\.(?:pem|p8|p12|pfx|key)|id_(?:rsa|ed25519|ecdsa|dsa)|credentials\.json|machine-key[^/]*)$/;
const WORKFLOW_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)actions\/[^/]+\/action\.ya?ml$/;
// `uses: owner/repo[/path]@ref`; local (./) and docker:// refs are handled separately.
const USES_RE = /^\s*-?\s*uses:\s*['"]?([^'"\s#]+)/gm;
const SHA40 = /^[0-9a-f]{40}$/;

type ToolInput = {
  file_path?: string; notebook_path?: string; content?: string; new_string?: string;
  new_source?: string; edits?: Array<{ new_string?: string }>; command?: string;
};

/** All new text a write-type tool call would put on disk. */
export function writtenText(ti: ToolInput): string {
  const parts = [ti.content, ti.new_string, ti.new_source, ...(ti.edits ?? []).map((e) => e.new_string)];
  return parts.filter((p): p is string => !!p).join("\n");
}

export function checkWrite(ti: ToolInput): Verdict {
  const path = ti.file_path ?? ti.notebook_path ?? "";
  const rel = isAbsolute(path) ? relative(REPO, path) : path;
  if (rel === ".git" || rel.startsWith(".git/")) {
    return ["deny", "Writing inside .git/ directly is not allowed; use git commands."];
  }
  if (rel === LOCAL_POLICY_REL || resolve(REPO, rel) === resolve(REPO, LOCAL_POLICY_REL) || writesThroughTo(path, resolve(REPO, LOCAL_POLICY_REL))) {
    return ["deny", `${LOCAL_POLICY_REL} is the person's machine-local switch for this guard: only they create or change it, in their own terminal.`];
  }
  // Rule 6: root stays authenticated by the person; no agent ever edits sudoers.
  if (/^\/etc\/sudoers(?:$|\.d\/|\.)/.test(resolve(path || "."))) {
    return ["deny", "Editing sudoers is never done by an agent (THREAT-MODEL rule 6: the person authenticates root; no NOPASSWD)."];
  }
  if (SECRET_FILE_RE.test(rel)) {
    return ["deny", `${rel} looks like a key/secret file. Keys are never written by an agent ` +
      "(the App key lives only in the broker's secret store; machine keys are made by `sdrr enroll`)."];
  }
  // Project language rule (CLAUDE.md "Stack"): bash or TypeScript, no Python.
  // Nothing in the project is Python since the bench port (2026-11-19).
  if (/\.py$/.test(rel)) {
    return ["deny", `${rel} is Python, and this project uses bash or TypeScript only (CLAUDE.md). ` +
      "Write it in TypeScript (node:test for tests) or bash instead."];
  }
  const text = writtenText(ti);
  const secret = findSecret(text);
  if (secret) return ["deny", `The new content contains ${secret}. Use a placeholder and keep the real value in a secret store.`];
  if (WORKFLOW_RE.test(rel)) {
    for (const m of text.matchAll(USES_RE)) {
      const ref = m[1];
      if (ref.startsWith("./") || ref.startsWith("${{")) continue;
      if (ref.startsWith("docker://")) {
        if (!ref.includes("@sha256:")) return ["deny", `\`${ref}\` must be pinned by digest (docker://image@sha256:...).`];
        continue;
      }
      const [name, at = ""] = ref.split("@");
      if (!SHA40.test(at)) {
        return ["deny", `\`uses: ${ref}\` is not pinned to a full 40-char commit SHA (SECURITY.md). ` +
          `Use \`${name}@<sha> # vX.Y.Z\`, with the SHA taken from the action's own repo.`];
      }
    }
    if (/^\s*pull_request_target\s*:|\bpull_request_target\b\s*(?:\]|,|$)/m.test(text)) {
      return ["ask", "pull_request_target runs with repo secrets on PR code. This repo's threat model forbids " +
        "checking out PR code under it. Confirm this workflow never checks out the PR head."];
    }
    if (/runs-on:\s*\[?[^\n]*\bself-hosted\b/.test(text)) {
      return ["ask", "This repo's own CI builds signed images and deploys the broker (secrets): it must not " +
        "run on self-hosted/rack runners (rule 3). Confirm."];
    }
  }
  return null;
}

// ---------------------------------------------------------------- post (markdown)

export function postMarkdown(ti: ToolInput): object | null {
  const path = ti.file_path ?? "";
  if (!path.endsWith(".md")) return null;
  const notes: string[] = [];
  let problems: ReturnType<typeof checkDocs> = [];
  try {
    problems = checkDocs(REPO, [path]);
  } catch {
    problems = []; // never let the checker break an edit
  }
  if (problems.length) {
    const lines = problems.slice(0, 15).map((p) => `- ${p.at}: ${p.link} -> ${p.problem}`).join("\n");
    notes.push(`Broken links/anchors involving ${relative(REPO, path)}:\n${lines}\n` +
      "Fix them (a renamed heading changes its #anchor for every doc that links to it).");
  }
  if (writtenText(ti).includes("✅") && path.split("\\").join("/").includes("/docs/")) {
    notes.push("You wrote a ✅ marker. ✅ means tested on that OS (CLAUDE.md hard rule). Make sure the " +
      "evidence exists: a committed bench/results path, `sdrr isolate --test` output, or a " +
      "GitHub docs citation for 'standard mechanism'. Otherwise use 🔶.");
  }
  if (!notes.length) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: notes.join("\n\n") } };
}

// ---------------------------------------------------------------- stop (tests rule)

// Project rule (CLAUDE.md): every piece of code ships with tests.
// "Code" = what runs: TypeScript, shell, nftables rules, Dockerfiles, and the
// broker's D1 migrations (broker/migrations/*.sql, tested by broker/test).
const CODE_RE = /\.(?:ts|sh|nft|sql)$|(?:^|\/)[^/]*Dockerfile[^/]*$/;
// Test files: node:test files (*.test.ts) and bash test scripts (test-*.sh).
const TEST_RE = /\.test\.ts$|(?:^|\/)test-[^/]*\.sh$/;

/** Paths from `git status --porcelain=v1` lines (handles renames "a -> b"). */
export function changedPaths(porcelain: string): string[] {
  return porcelain.split("\n").filter((l) => l.length > 3)
    .map((l) => l.slice(3).split(" -> ").at(-1)!.replace(/^"|"$/g, ""));
}

/**
 * The reason to block a stop, or null. Blocks when code changed but no test
 * file did. Coarse on purpose (any changed test file satisfies it): it's a
 * reminder to write and run tests, not a coverage tool.
 */
export function checkStop(paths: string[]): string | null {
  const code = paths.filter((p) => CODE_RE.test(p) && !TEST_RE.test(p));
  const tests = paths.filter((p) => TEST_RE.test(p));
  if (!code.length || tests.length) return null;
  const list = code.slice(0, 10).map((p) => `- ${p}`).join("\n");
  return "[sdrr-guard] Code changed but no test file did (CLAUDE.md: every piece of code ships with tests):\n" +
    `${list}${code.length > 10 ? `\n- ... and ${code.length - 10} more` : ""}\n` +
    "Add or update tests that cover these changes (node:test *.test.ts, or a test-*.sh script), run them, " +
    "and report the real output. If a change truly needs no new test, say why in your reply.";
}

function gitChangedPaths(): string[] {
  const r = spawnSync("git", ["-C", REPO, "status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? changedPaths(r.stdout) : [];
}

// ---------------------------------------------------------------- main

function emit(decision: Decision, reason: string): void {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: `[sdrr-guard] ${reason}`,
    },
  }) + "\n");
}

export function main(mode: string, stdin: string): void {
  let payload: { tool_input?: ToolInput; stop_hook_active?: boolean; permission_mode?: unknown };
  try {
    payload = JSON.parse(stdin);
  } catch {
    return; // Not our input shape: stay out of the way.
  }
  if (mode === "stop") {
    // stop_hook_active: we already blocked once this turn; never loop.
    if (payload?.stop_hook_active) return;
    const reason = checkStop(gitChangedPaths());
    if (reason) process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
    return;
  }
  const ti = payload?.tool_input ?? {};
  let verdict: Verdict = null;
  if (mode === "bash") {
    const pm = typeof payload?.permission_mode === "string" ? payload.permission_mode : undefined;
    verdict = checkBash(ti.command ?? "", pm, () => {
      // Fail closed: if git can't answer, say so (the step is refused).
      const r = spawnSync("git", ["-C", REPO, "status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8", timeout: 10_000 });
      return r.status === 0 ? r.stdout.trim() : "(git status failed: can't tell whether the clone is clean)";
    // Real OR effective root counts as root (as in setup.sh and attended.ts).
    }, process.getuid?.() === 0 || process.geteuid?.() === 0 ? 0 : process.getuid?.());
  }
  else if (mode === "write") verdict = checkWrite(ti);
  else if (mode === "post") {
    const out = postMarkdown(ti);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }
  if (mode === "bash") {
    // SDRR_GUARD_LOCAL_POLICY: tests only (a fixture, or a path that doesn't
    // exist). The hook wrapper runs this file under `env -i`, so a real hook
    // run never sees it and always reads the clone's own policy file.
    const policy = process.env.SDRR_GUARD_LOCAL_POLICY || resolve(REPO, LOCAL_POLICY_REL);
    const out = bashOutput(verdict, verdict?.[2] === true && localNoConfirm(policy));
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }
  if (verdict) emit(verdict[0], verdict[1]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2] ?? "", readFileSync(0, "utf8"));
}
