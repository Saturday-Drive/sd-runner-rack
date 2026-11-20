/**
 * The `sdrr` command router (docs/ARCHITECTURE.md "Components").
 *
 * Exit codes, stable for scripts and for the agent:
 *   0  success (doctor: the machine is ready)
 *   1  the command ran and found a problem (doctor: not ready), or failed
 *   2  usage error
 *   3  refused by a safety guard: scan/enroll without a person at a
 *      terminal or inside CI, a machine-changing command without root, or
 *      enroll stopped before registering (cancelled, self-test failed)
 */

import { EnrollRefused } from "@sdrr/agent";
import { printable as clean } from "@sdrr/isolation";
import { formatReport, RefusedError, scan } from "@sdrr/scanner";
import { cacheCmd, enrollCmd, isolateCmd, pauseCmd, rackCmd, removeCmd, resumeCmd, statusCmd, updateCmd } from "./commands.ts";
import { formatDoctor, profileOf, runDoctor } from "./doctor/index.ts";
import { GuardRefused, UsageError, parseFlags } from "./flags.ts";
import type { Sys } from "./sys.ts";

export { GuardRefused, UsageError, parseFlags };

export const VERSION = "0.0.0";

export const EXIT = { ok: 0, problem: 1, usage: 2, refused: 3 } as const;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

/** The commands that act on this machine through @sdrr/agent (commands.ts). */
export const MACHINE_COMMANDS = {
  enroll: enrollCmd, status: statusCmd, pause: pauseCmd, resume: resumeCmd, remove: removeCmd, isolate: isolateCmd, cache: cacheCmd,
  update: updateCmd, rack: rackCmd,
} as const;

export const HELP = `sdrr ${VERSION}: pool spare machines into the sd-runner-rack.

Usage: sdrr <command> [options]

Commands:
  doctor    Check this machine can host a runner (read-only).
              --json      machine-readable report
              --profile   the hardware profile only, as JSON
              --no-bench  skip the CPU and disk benchmark
              --net       also measure a download from GitHub
  scan      List candidate machines on your own network (report only;
            only runs when you type it in a terminal).
              --no-sweep        only read the neighbour/ARP table
              --timeout <ms>    per-connect timeout (default 400)
              --concurrency <n> parallel connects (default 64)
              --no-names        skip reverse DNS and mDNS names
              --json            machine-readable report
  enroll    Add THIS machine to the rack (sudo; only a person: at a terminal,
            or approving each step in an attended Claude Code session via
            ./setup.sh --claude; never in CI; there is no --yes). Runs doctor, shows what it will
            install and asks you to confirm, installs it, runs the full
            isolation self-test, then you sign in to GitHub. The machine
            then waits for a rack admin's approval.
              --claude    run by ./setup.sh --claude from an attended
                          Claude Code session on this machine: accepted
                          only when the process table shows one (you
                          approved the step there and typed the password)
              --plan-ok <hash>  with --claude: go ahead with exactly the plan
                          that hash was printed with (else print it, stop)
  status    Health, isolation, approval, current jobs (no sudo needed).
              --json      machine-readable
  pause     Finish the current job, then take no more (sudo).
  resume    Take jobs again (sudo).
  remove    Revoke this machine with the broker (its runners are deleted
            from GitHub) and undo everything enroll installed (sudo).
            Exit 1 if anything couldn't be undone.
  isolate --test
            Verify the loaded isolation rules and run the full discovery
            self-test in a job container (sudo; changes nothing).
  cache purge
            Wipe every mirror's cached data and restart it empty (sudo).
  update    After ./setup.sh update fast-forwarded this checkout to main:
            refresh the agent's root-owned copy and rack.json, re-apply
            and verify the rules, run the full self-test, restart both
            services, print the versions before and after (sudo).
              --claude    as for enroll
  rack      Every machine in the rack: owner, status, labels, versions,
            current/outdated, last seen (read-only; you sign in to
            GitHub, org members only).
              --json      machine-readable

  Most people never type these: ./setup.sh runs them (./setup.sh help).

  --help, -h     this help
  --version, -v  print the version

Exit codes: 0 ok, 1 problem found (or failed), 2 usage error,
3 refused by a safety guard (no terminal, CI, not root, enroll stopped).
`;

function positiveInt(v: string | true | undefined, name: string, max: number): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new UsageError(`--${name} must be a whole number from 1 to ${max}`);
  return n;
}

export async function main(argv: string[], sys: Sys, io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
      io.out(HELP);
      return cmd === undefined ? EXIT.usage : EXIT.ok;
    }
    if (cmd === "--version" || cmd === "-v") {
      io.out(`${VERSION}\n`);
      return EXIT.ok;
    }
    if (cmd === "doctor") {
      const f = parseFlags(rest, ["json", "profile", "no-bench", "net", "help"]);
      if (f.help) {
        io.out(HELP);
        return EXIT.ok;
      }
      const report = await runDoctor(sys, { bench: !f["no-bench"], net: Boolean(f.net) });
      if (f.profile) io.out(`${JSON.stringify(profileOf(report), null, 2)}\n`);
      else if (f.json) io.out(`${JSON.stringify(report, null, 2)}\n`);
      else io.out(`${formatDoctor(report)}\n`);
      return report.ready ? EXIT.ok : EXIT.problem;
    }
    if (cmd === "scan") {
      const f = parseFlags(rest, ["no-sweep", "no-names", "json", "help"], ["timeout", "concurrency"]);
      if (f.help) {
        io.out(HELP);
        return EXIT.ok;
      }
      const report = await scan(sys.scan, {
        sweep: !f["no-sweep"],
        names: !f["no-names"],
        timeoutMs: positiveInt(f.timeout, "timeout", 10_000),
        concurrency: positiveInt(f.concurrency, "concurrency", 256),
      });
      io.out(f.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
      return EXIT.ok;
    }
    if (Object.hasOwn(MACHINE_COMMANDS, cmd)) {
      return await MACHINE_COMMANDS[cmd as keyof typeof MACHINE_COMMANDS](rest, sys, io, HELP);
    }
    io.err(`sdrr: unknown command '${printable(cmd)}'. Run \`sdrr --help\`.\n`);
    return EXIT.usage;
  } catch (e) {
    // Messages can carry text from GitHub, the broker or a job: made printable before the terminal.
    const msg = clean(String((e as Error)?.message ?? e), 4000);
    if (e instanceof RefusedError) {
      io.err(`${msg}\n`);
      return EXIT.refused;
    }
    if (e instanceof EnrollRefused || e instanceof GuardRefused) {
      io.err(`sdrr ${cmd}: ${msg}\n`);
      return EXIT.refused;
    }
    if (e instanceof UsageError) {
      io.err(`sdrr ${cmd}: ${msg}. Run \`sdrr --help\`.\n`);
      return EXIT.usage;
    }
    io.err(`sdrr ${cmd}: ${msg}\n`);
    return EXIT.problem;
  }
}

/** Arguments are echoed back in errors: strip control characters first. */
export function printable(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, "?").slice(0, 80);
}
