/**
 * The rack-wide settings (config/rack.json) and this machine's own values,
 * as `sdrr enroll` and `sdrr update` combine them.
 *
 * config/rack.json is published in the repo by a rack admin, reviewed like
 * any other change, and is the ONLY source of the rack settings: the broker
 * URL, the runtime chosen in M2, the runner version and its deadline, the
 * digest-pinned images, the rack networks, resolvers and mirrors, the job
 * limits (one rack configuration, @sdrr/shared rack-config.ts). The machine
 * decides only what is its own (the agent's config.ts LOCAL_FIELDS):
 *   slots  from the hardware facts (slotsFor: 1 below 15 GiB, 2 from it);
 *   lan    what enroll recorded about this LAN. Nothing is discovered
 *          automatically (rule 6); the self-test adds the live router and
 *          hostname itself.
 * agent.json holds those (plus the machine id and public key once
 * registered) and nothing else. The merge is validated with the agent's own
 * strict validator (the same code the agent runs), so a typo can't weaken a
 * rule: enroll stops instead.
 */

import { slotsFor, type HardwareFacts, type Result } from "@sdrr/shared";
import { buildAgentConfig as buildFromRack, LOCAL_FIELDS, type LoadedConfig } from "@sdrr/agent";

/** Fields the machine decides; config/rack.json must not set them. */
export const MACHINE_DECIDED = LOCAL_FIELDS;

/** This machine's agent config at enrollment: rack.json + its slot count, no LAN entries yet, no id yet. */
export async function buildAgentConfig(settings: string | null, facts: Pick<HardwareFacts, "ram_gib">): Promise<Result<LoadedConfig>> {
  return await buildFromRack(settings, { slots: slotsFor(facts), lan: { hosts: [], names: [] } });
}
