/**
 * @sdrr/isolation: how a rack job is kept in its sandbox.
 *
 *   ruleset.ts   layer-1 nftables (`inet sdrr` + `bridge sdrr`): generator and strict verifier
 *   container.ts the hardened job container: `docker run` args and their checker
 *   engine.ts    the rack's own Docker Engine: daemon.json, systemd unit, networks
 *   runtime.ts   gVisor / Kata only; runc refused everywhere
 *   selftest.ts  the discovery self-test's input and the gate that clears a machine
 *   printable.ts job text made safe for terminals and logs
 *
 * probe/selftest.ts is the part that runs INSIDE the job container; it has
 * no imports beyond Node so it can be mounted read-only and run as is.
 *
 * Pure functions only: nothing here touches the system. The agent
 * (@sdrr/agent) runs the commands, through injectable interfaces.
 */

export * from "./printable.ts";
export * from "./runtime.ts";
export * from "./ruleset.ts";
export * from "./container.ts";
export * from "./engine.ts";
export * from "./selftest.ts";

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The probe directory, mounted read-only into self-test containers. */
export const PROBE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "probe");
