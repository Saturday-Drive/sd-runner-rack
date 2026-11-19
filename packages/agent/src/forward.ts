/**
 * Whether the rack's rules carry the foreign-forward drop
 * (docs/NETWORK-ISOLATION.md "IPv4 forwarding"). ONE decision, made the
 * same way everywhere a ruleset spec is built for this machine:
 *
 *   - enroll's nft step (install/steps.ts nftStep), from the manifest so far
 *   - every agent preflight (job.ts preflight), from the manifest on disk
 *   - the CLI's `isolate --test` and enroll's self-test (rulesetSpecNow)
 *
 * The drop is left out ONLY when BOTH hold:
 *
 *   (a) the install manifest recorded net.ipv4.ip_forward = "1" BEFORE
 *       enroll (enrollTurnedOnForwarding is false): the owner already
 *       forwarded, usually for a system Docker; and
 *   (b) RIGHT NOW another nftables base chain on the IPv4 forward hook
 *       (family ip or inet, any table but inet sdrr: e.g. iptables-nft's
 *       `ip filter FORWARD`, which a running Docker sets to policy drop) has
 *       policy drop, so something else still refuses foreign forwarding.
 *
 * Everything else keeps the drop: "0" or no record, an unreadable or corrupt
 * manifest, `nft -j list chains` failing or printing something we can't
 * parse, or no other drop policy any more (the owner uninstalled Docker
 * after enroll: enroll's /etc/sysctl.d/90-sdrr.conf still turns forwarding
 * on at every boot, so without the drop the host would route for the LAN).
 * Fail closed: the worst case is an owner's own forwarding (a VM bridge, a
 * hand-made router setup) is dropped until they fix it; never an open router.
 *
 * Known limits (docs/NETWORK-ISOLATION.md says the same):
 *   - "policy drop" is what (b) checks; rules inside that chain may still
 *     accept some foreign traffic. That is the owner's own firewall, as it
 *     was before enroll; the rack doesn't add forwarding to it.
 *   - iptables-legacy chains are invisible to nft: on such a host (b) never
 *     holds, so the drop is always in (fail closed).
 */

import { printable, type RulesetSpec } from "@sdrr/isolation";
import { rulesetSpec, type AgentConfig } from "./config.ts";
import { enrollTurnedOnForwarding, loadManifest, type Manifest } from "./install/manifest.ts";
import type { Exec } from "./sys.ts";

export interface ForwardDecision {
  /** true: the rules carry the foreign-forward drop. */
  drop: boolean;
  /** Why, in one printable line (logged by the agent, shown by the CLI on a failure). */
  reason: string;
}

/** The command (b) is read with: every chain, as JSON (libnftables-json(5)). */
export const LIST_CHAINS_CMD = ["nft", "-j", "list", "chains"] as const;

/**
 * The OTHER base chains on the IPv4 forward hook whose policy is drop, as
 * "<family> <table> <chain>" (from `nft -j list chains`). null when the text
 * isn't the JSON nft prints (the caller then keeps the drop).
 *
 * Counted: family ip or inet (both see routed IPv4; ip6 and bridge don't),
 * hook forward, type filter, policy drop, and not our own inet sdrr table.
 */
export function otherForwardDropChains(json: string): string[] | null {
  let doc: unknown;
  try { doc = JSON.parse(json); } catch { return null; }
  const items = (doc as { nftables?: unknown } | null)?.nftables;
  if (!Array.isArray(items)) return null;
  const out: string[] = [];
  for (const it of items) {
    const c = (it as { chain?: unknown } | null)?.chain as Record<string, unknown> | undefined;
    if (!c || typeof c !== "object") continue;
    if (c.family !== "ip" && c.family !== "inet") continue;
    if (c.family === "inet" && c.table === "sdrr") continue;
    if (c.hook !== "forward" || c.type !== "filter" || c.policy !== "drop") continue;
    out.push(printable(`${String(c.family)} ${String(c.table)} ${String(c.name)}`, 120));
  }
  return out;
}

/**
 * The decision (see the file comment). `manifest` returns the install
 * manifest (null = none) and may throw (corrupt): both keep the drop.
 * Never throws.
 */
export async function decideForwardDrop(exec: Exec, manifest: () => Manifest | null): Promise<ForwardDecision> {
  const keep = (why: string): ForwardDecision => ({ drop: true, reason: `${why}: the host forwards only rack traffic` });
  let m: Manifest | null;
  try { m = manifest(); } catch (e) {
    return keep(`can't read the install manifest (${printable(String((e as Error).message ?? e), 200)})`);
  }
  if (!m) return keep("no install manifest");
  // (a) Only a recorded "1" can lead to leaving the drop out.
  if (enrollTurnedOnForwarding(m)) return keep("enroll turned IPv4 forwarding on");
  // (b) Something else must refuse foreign forwarding NOW, not only at enroll.
  let r: { code: number; stdout: string; stderr: string };
  try {
    r = await exec.run(LIST_CHAINS_CMD[0], LIST_CHAINS_CMD.slice(1), { timeoutMs: 15_000 });
  } catch (e) {
    return keep(`IPv4 forwarding was on before enroll, but \`${LIST_CHAINS_CMD.join(" ")}\` failed (${printable(String((e as Error).message ?? e), 200)})`);
  }
  if (r.code !== 0) {
    return keep(`IPv4 forwarding was on before enroll, but \`${LIST_CHAINS_CMD.join(" ")}\` failed (${printable((r.stderr || r.stdout).trim().split("\n")[0] ?? "", 200)})`);
  }
  const chains = otherForwardDropChains(r.stdout);
  if (chains === null) return keep(`IPv4 forwarding was on before enroll, but \`${LIST_CHAINS_CMD.join(" ")}\` printed something unreadable`);
  if (!chains.length) return keep("IPv4 forwarding was on before enroll, but no other firewall drops forwarded traffic by default any more (system Docker gone?)");
  return { drop: false, reason: `IPv4 forwarding was on before enroll and ${chains.join(", ")} drops forwarded traffic by default: the owner's own forwarding is left alone` };
}

/** decideForwardDrop with the manifest read from `path` (agent and CLI). */
export const decideForwardDropAt = (exec: Exec, path: string, read: (p: string) => Manifest | null = loadManifest) =>
  decideForwardDrop(exec, () => read(path));

/**
 * The ruleset spec for this machine as the rules must be RIGHT NOW: the
 * config's networks plus decideForwardDrop. What the CLI checks the loaded
 * rules against (`isolate --test`, enroll's self-test), the same inputs the
 * agent's preflight applies them from.
 */
export async function rulesetSpecNow(c: AgentConfig, exec: Exec, manifestPath: string,
  read: (p: string) => Manifest | null = loadManifest): Promise<{ spec: RulesetSpec; forward: ForwardDecision }> {
  const forward = await decideForwardDropAt(exec, manifestPath, read);
  return { spec: rulesetSpec(c, forward.drop), forward };
}
