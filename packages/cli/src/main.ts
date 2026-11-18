/**
 * The `sdrr` command router (docs/ARCHITECTURE.md "Components").
 *
 * Exit codes, stable for scripts and for the agent:
 *   0  success (doctor: the machine is ready)
 *   1  the command ran and found a problem (doctor: not ready), or failed
 *   2  usage error, or a command not implemented in this build
 *   3  refused by a safety guard (scan/enroll without a person at a terminal)
 */

import { formatReport, RefusedError, scan } from "@sdrr/scanner";
import { formatDoctor, profileOf, runDoctor } from "./doctor/index.ts";
import type { Sys } from "./sys.ts";

export const VERSION = "0.0.0";

export const EXIT = { ok: 0, problem: 1, usage: 2, refused: 3 } as const;

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
}

/** Commands other milestones wire up; until then they say so and exit 2. */
export const NOT_YET = ["enroll", "status", "pause", "resume", "remove", "isolate", "cache"] as const;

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
  enroll, status, pause, resume, remove, isolate --test, cache purge
            Planned (docs/INSTALL.md); not in this build yet.

  --help, -h     this help
  --version, -v  print the version

Exit codes: 0 ok, 1 problem found, 2 usage error, 3 refused by a safety guard.
`;

class UsageError extends Error {}

/** Parse flags for one command: booleans and "--name value" pairs, nothing else. */
export function parseFlags(args: string[], booleans: string[], valued: string[] = []): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.replace(/^--/, "");
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument: ${a}`);
    if (booleans.includes(name)) out[name] = true;
    else if (valued.includes(name)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`--${name} needs a value`);
      out[name] = v;
    } else throw new UsageError(`unknown option for this command: ${a}`);
  }
  return out;
}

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
    if ((NOT_YET as readonly string[]).includes(cmd)) {
      io.err(`sdrr ${cmd}: not implemented yet in this build (see docs/ROADMAP.md).\n`);
      return EXIT.usage;
    }
    io.err(`sdrr: unknown command '${printable(cmd)}'. Run \`sdrr --help\`.\n`);
    return EXIT.usage;
  } catch (e) {
    if (e instanceof RefusedError) {
      io.err(`${e.message}\n`);
      return EXIT.refused;
    }
    if (e instanceof UsageError) {
      io.err(`sdrr ${cmd}: ${e.message}. Run \`sdrr --help\`.\n`);
      return EXIT.usage;
    }
    io.err(`sdrr ${cmd}: ${(e as Error).message}\n`);
    return EXIT.problem;
  }
}

/** Arguments are echoed back in errors: strip control characters first. */
export function printable(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, "?").slice(0, 80);
}
