/**
 * The rack-wide settings (config/rack.json) and the agent.json that
 * `sdrr enroll` builds from them for this machine.
 *
 * config/rack.json is published in the repo by a rack admin, reviewed like
 * any other change: the broker URL, the runtime chosen in M2, the runner
 * version and its deadline, the digest-pinned images, the rack networks and
 * mirrors, the job limits. It is agent.json minus the two parts that belong
 * to the machine and are decided here, never by the file:
 *   slots  from the hardware facts (slotsFor: 1 below 15 GiB, 2 from it);
 *   lan    what enroll recorded about this LAN. Nothing is discovered
 *          automatically (rule 6); the self-test adds the live router and
 *          hostname itself.
 * The result is validated with the agent's own strict config validator
 * (unknown fields refused, the network part re-checked by the ruleset), so
 * a typo can't weaken a rule: enroll stops instead.
 */

import { NETWORK, slotsFor, type HardwareFacts, type Result } from "@sdrr/shared";
import { parseAgentConfig, type AgentConfig } from "@sdrr/agent";

/** Fields the machine decides; config/rack.json must not set them. */
export const MACHINE_DECIDED = ["slots", "lan"] as const;

export function buildAgentConfig(settings: string | null, facts: Pick<HardwareFacts, "ram_gib">): Result<AgentConfig> {
  if (settings === null) {
    return { ok: false, error: "config/rack.json is missing: a rack admin publishes it (broker URL, runtime, pinned image digests); see docs/INSTALL.md" };
  }
  let raw: unknown;
  try { raw = JSON.parse(settings); } catch { return { ok: false, error: "config/rack.json: invalid JSON" }; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, error: "config/rack.json: must be a JSON object" };
  for (const k of MACHINE_DECIDED) {
    if (k in raw) return { ok: false, error: `config/rack.json: "${k}" is decided per machine by enroll, not by the rack settings` };
  }
  const merged = { ...(raw as Record<string, unknown>), slots: slotsFor(facts), lan: { hosts: [], names: [] } };
  const r = parseAgentConfig(JSON.stringify(merged));
  if (!r.ok) return { ok: false, error: `config/rack.json: ${r.error}` };
  // Rule 4: the rack DNS cache forwards ONLY to the malware-filtering resolvers.
  // (The agent's config validator checks the shape, not this list.)
  const allowed: readonly string[] = NETWORK.upstreamResolvers;
  const other = r.value.network.resolvers.filter((ip) => !allowed.includes(ip));
  if (other.length) return { ok: false, error: `config/rack.json: network.resolvers may only be ${allowed.join(", ")} (THREAT-MODEL rule 4), not ${other.join(", ")}` };
  return r;
}
