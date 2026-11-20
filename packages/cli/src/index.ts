#!/usr/bin/env node
/**
 * @sdrr/cli: the `sdrr` command a person runs (docs/INSTALL.md).
 *
 * This file is only the entry point: it wires the real host (sys.ts) and
 * stdout/stderr into main(), which holds all the logic and is tested with a
 * fake host. Requires Node 22.18+ (it runs the .ts sources directly).
 */

import { pathToFileURL } from "node:url";
import { main } from "./main.ts";
import { realSys } from "./sys.ts";

export { EXIT, GuardRefused, HELP, MACHINE_COMMANDS, main, parseFlags, printable, UsageError, VERSION, type Io } from "./main.ts";
export { buildAgentConfig, MACHINE_DECIDED } from "./rack.ts";
export { realMachine, RACK_SETTINGS_FILE, type Machine } from "./machine.ts";
export { formatDoctor, profileOf, runDoctor, type DoctorReport } from "./doctor/index.ts";
export { realSys, type Sys } from "./sys.ts";

/** Run the CLI on the real system (this file run directly, or bin/sdrr.mjs). */
export async function runCli(argv: string[]): Promise<void> {
  process.exitCode = await main(argv, realSys, {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runCli(process.argv.slice(2));
