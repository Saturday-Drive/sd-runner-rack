/**
 * What this agent is: its version (packages/agent/package.json, x.y.z) and
 * the commit its code was copied from (the COMMIT file enroll and
 * `sdrr update` write next to the root-owned copy, install/steps.ts
 * agentCodeStep). Heartbeats report both, with the rack config hash; the
 * broker compares them with config/rack.json (one rack configuration).
 *
 * Running from a checkout (development, tests) there is no COMMIT file:
 * commit is null. The service never runs from a checkout.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_VERSION_RE, COMMIT_RE, type AgentVersions } from "@sdrr/shared";
import type { RackSettings } from "./config.ts";

/** The directory the running code was installed to: <dir>/packages/agent/src/version.ts. */
export const AGENT_CODE_DIR = fileURLToPath(new URL("../../..", import.meta.url));

/** The agent version and commit of the code in `codeDir`. Throws on a version that isn't x.y.z; a missing or malformed COMMIT is null. */
export function agentVersionAt(codeDir: string): { agent: string; commit: string | null } {
  const pkg = JSON.parse(readFileSync(join(codeDir, "packages", "agent", "package.json"), "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || !AGENT_VERSION_RE.test(pkg.version)) throw new Error(`agent version ${JSON.stringify(pkg.version)} isn't x.y.z`);
  let commit: string | null = null;
  try {
    const c = readFileSync(join(codeDir, "COMMIT"), "utf8").trim();
    commit = COMMIT_RE.test(c) ? c : null;
  } catch { /* a checkout: no COMMIT */ }
  return { agent: pkg.version, commit };
}

/** Everything a heartbeat and the status file report about what this machine runs. */
export function versionsOf(code: { agent: string; commit: string | null }, rack: RackSettings): AgentVersions {
  return { agent: code.agent, commit: code.commit, rack_config_version: rack.version, rack_config_hash: rack.hash };
}
