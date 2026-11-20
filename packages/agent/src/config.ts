/**
 * The agent's configuration, from two files, and the machine key.
 *
 *   config/rack.json   the rack-wide settings, THE ONLY source of the
 *                      runtime, broker URL, images, network, resolvers,
 *                      mirrors and limits (one rack configuration,
 *                      @sdrr/shared rack-config.ts). The agent reads the copy
 *                      that enroll or `sdrr update` put next to its code
 *                      (/opt/sdrr/agent/<v>/config/rack.json, root-owned,
 *                      from a clean commit), never a local edit.
 *   agent.json         /etc/sd-runner-rack/agent.json, root-only: what
 *                      belongs to THIS machine and nothing else (LOCAL_FIELDS:
 *                      its id and public key, its slot count from the
 *                      hardware, and what enroll recorded about its LAN). Any
 *                      other field is refused: a local file can't override a
 *                      rack setting.
 *   machine.key        /etc/sdrr-agent/machine.key, 0600, owned by the
 *                      locked `sdrr-agent` user: only the net process
 *                      (sdrr-agent-net) uses it. Root doesn't need it.
 *
 * Everything is validated strictly (unknown fields refused) and the network
 * part is checked again by the ruleset's own spec validator, so a bad subnet
 * or a resolver typo stops the agent at start instead of weakening a rule.
 * A key other users could read is treated as missing (fail closed).
 */

import { readFileSync } from "node:fs";
import { NotRegularFile, readRegularFileNoFollow, type RegularFile } from "./safe-read.ts";
import { fileURLToPath } from "node:url";
import {
  AGENT_VERSION_RE, FLAVORS, MACHINE_ID_RE, NETWORK, PATHS, array, bool, int, isPublicKey, literal, nullable, num, object, objectWithOptional,
  parseJson, rackConfigHash, str, type Flavor, type Result, type Validator,
} from "@sdrr/shared";
import { RACK_RUNTIMES, specProblems, type Mirror, type RackRuntime, type RulesetSpec } from "@sdrr/isolation";

export const CONFIG_FILE = `${PATHS.configDir}/agent.json`;
/** The net process's own directory (owned by sdrr-agent, 0700): only the machine key lives here. */
export const NET_KEY_DIR = "/etc/sdrr-agent";
export const KEY_FILE = `${NET_KEY_DIR}/machine.key`;
/** The rack settings the running code enforces: <code dir>/config/rack.json (this file is <code dir>/packages/agent/src/config.ts). */
export const AGENT_RACK_FILE = fileURLToPath(new URL("../../../config/rack.json", import.meta.url));

const ipv4 = str({ min: 7, max: 15, pattern: /^\d{1,3}(\.\d{1,3}){3}$/ });
const cidr = str({ min: 9, max: 18, pattern: /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/ });
const digestRef = str({ min: 10, max: 300, pattern: /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/ });
const isoTime = str({ min: 20, max: 30, pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/ });

const portSpec: Validator<number | { proto: "tcp" | "udp"; port: number }> = (v, path) =>
  typeof v === "number" ? int({ min: 1, max: 65535 })(v, path) : object({ proto: literal("tcp", "udp"), port: int({ min: 1, max: 65535 }) })(v, path);

const mirrorV = objectWithOptional({
  name: str({ min: 1, max: 32, pattern: /^[a-z][a-z0-9-]*$/ }),
  ip: ipv4,
  ports: array(portSpec, { min: 1, max: 8 }),
  upstreams: array(str({ min: 1, max: 253 }), { min: 1, max: 16 }),
  flag: str({ min: 1, max: 64 }),
  enabled: bool,
}, ["flag", "enabled"]);

const imagesV: Validator<Partial<Record<Flavor, string>> & { base: string }> = (v, path) => {
  const r = objectWithOptional({ base: digestRef, node: digestRef, php: digestRef, wp: digestRef, "wp-e2e": digestRef }, ["node", "php", "wp", "wp-e2e"])(v, path);
  return r as Result<Partial<Record<Flavor, string>> & { base: string }>;
};

const limitsV = object({
  memory: str({ min: 2, max: 16, pattern: /^(auto|\d+(\.\d+)?[mg])$/ }),
  cpus: str({ min: 1, max: 8, pattern: /^(auto|\d+(\.\d+)?)$/ }),
  pids: int({ min: 64, max: 65536 }),
  reserve_gib: num({ min: 0.5, max: 64 }),
});

export const agentConfigV = object({
  broker_url: str({ min: 9, max: 200, pattern: /^https:\/\/[a-z0-9.-]+(:\d+)?$/ }),
  slots: int({ min: 1, max: 16 }),
  runtime: literal(...RACK_RUNTIMES),
  images: imagesV,
  runner_version: str({ min: 5, max: 20, pattern: /^\d+\.\d+\.\d+$/ }),
  /** GitHub's runtime_deprecates_at for that version: past it, the machine is unhealthy. */
  runner_deadline: nullable(isoTime),
  /** Node 22.18+ inside the job image, for the self-test probe. */
  probe_node: str({ min: 2, max: 200, pattern: /^\/[A-Za-z0-9._/-]+$/ }),
  network: object({
    job_subnet: cidr, svc_subnet: cidr, dns_cache_ip: ipv4,
    resolvers: array(ipv4, { min: 1, max: 4, unique: true }),
    wan4: array(ipv4, { max: 4, unique: true }),
  }),
  mirrors: array(mirrorV, { max: 16 }),
  /** Recorded at enrollment (never discovered automatically). */
  lan: object({ hosts: array(ipv4, { max: 16, unique: true }), names: array(str({ min: 1, max: 253 }), { max: 16, unique: true }) }),
  limits: limitsV,
  disk_floor_gib: num({ min: 1, max: 1000 }),
  job_max_hours: num({ min: 0.25, max: 120 }),
});

export type AgentConfig = ReturnType<typeof agentConfigV> extends Result<infer T> ? T : never;

/**
 * The ruleset spec (isolation) the config describes. `dropForeignForward`
 * isn't in agent.json: it is decided by forward.ts (decideForwardDrop), from
 * the install manifest AND the host's firewall right now, at enroll, at every
 * agent preflight and by the CLI (rulesetSpecNow). Never pass anything but
 * that decision. The default, true, is the fail-closed side: the host
 * forwards nothing but rack traffic.
 */
export function rulesetSpec(c: AgentConfig, dropForeignForward = true): RulesetSpec {
  return {
    jobSubnet: c.network.job_subnet, svcSubnet: c.network.svc_subnet, dnsCacheIp: c.network.dns_cache_ip,
    mirrors: c.mirrors as Mirror[], resolvers: c.network.resolvers, wan4: c.network.wan4, dropForeignForward,
  };
}

export function parseAgentConfig(text: string): Result<AgentConfig> {
  const r = parseJson(text, agentConfigV);
  if (!r.ok) return r;
  const problems = specProblems(rulesetSpec(r.value));
  if (problems.length) return { ok: false, error: `network: ${problems.join("; ")}` };
  return r;
}

// ---------------------------------------------------------------- rack + local

/** The only fields agent.json may hold: this machine's own facts. Everything else comes from config/rack.json. */
export const LOCAL_FIELDS = ["machine_id", "machine_public_key", "slots", "lan"] as const;
/** config/rack.json's own header fields (rack-config.ts), not part of the agent config itself. */
export const RACK_HEADER_FIELDS = ["$comment", "rack_config_version", "min_agent_version"] as const;

export interface LocalConfig {
  /** Set once the broker assigned it (enroll writes agent.json after registering). */
  machine_id?: string;
  /** The machine key's PUBLIC half: root checks the net process's hello with it (ipc.ts). */
  machine_public_key?: string;
  slots: number;
  lan: { hosts: string[]; names: string[] };
}

const localV: Validator<LocalConfig> = objectWithOptional({
  machine_id: str({ pattern: MACHINE_ID_RE }),
  machine_public_key: str({ min: 43, max: 43, pattern: /^[A-Za-z0-9_-]+$/ }),
  slots: int({ min: 1, max: 16 }),
  lan: object({ hosts: array(ipv4, { max: 16, unique: true }), names: array(str({ min: 1, max: 253 }), { max: 16, unique: true }) }),
}, ["machine_id", "machine_public_key"]) as Validator<LocalConfig>;

/**
 * agent.json, strictly: only LOCAL_FIELDS. A rack setting in it (runtime,
 * network, resolvers, mirrors, ...) is refused with the reason, never
 * merged: rack.json is the only source of those.
 */
export function parseLocalConfig(text: string): Result<LocalConfig> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: "invalid JSON" }; }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const extra = Object.keys(raw).filter((k) => !(LOCAL_FIELDS as readonly string[]).includes(k));
    if (extra.length) {
      return { ok: false, error: `may hold only this machine's own values (${LOCAL_FIELDS.join(", ")}); ${extra.map((k) => JSON.stringify(k).slice(0, 40)).join(", ")} must come from config/rack.json, which is the only source of rack settings (no local overrides)` };
    }
  }
  const r = localV(raw);
  if (r.ok && (r.value.machine_id === undefined) !== (r.value.machine_public_key === undefined)) {
    return { ok: false, error: "machine_id and machine_public_key come together" };
  }
  if (r.ok && r.value.machine_public_key !== undefined && !isPublicKey(r.value.machine_public_key)) return { ok: false, error: "machine_public_key isn't an Ed25519 key" };
  return r;
}

/** config/rack.json as the agent sees it: its identity, and its text (copied verbatim next to the agent's code). */
export interface RackSettings { version: number; minAgentVersion: string; hash: string; text: string }

/** The whole effective configuration: rack settings + this machine's values, validated as one. */
export interface LoadedConfig { config: AgentConfig; local: LocalConfig; rack: RackSettings }

/**
 * Merge config/rack.json (text; null = missing) with this machine's local
 * values and validate the result with the agent's strict config validator,
 * so a typo can't weaken a rule: the caller stops instead. Refused:
 *   - a missing file, invalid JSON, or rack_config_version 0 (not published);
 *   - a rack.json that sets a machine's own field (slots, lan, machine id);
 *   - a header that isn't a positive version and an x.y.z min_agent_version;
 *   - resolvers other than the rack's malware-filtering ones (rule 4);
 *   - anything the agent config validator refuses.
 * The hash is over the whole parsed rack.json (rack-config.ts): the broker
 * hashes its bundled copy the same way.
 */
export async function buildAgentConfig(rackText: string | null, local: LocalConfig): Promise<Result<LoadedConfig>> {
  const no = (error: string): Result<LoadedConfig> => ({ ok: false, error: `config/rack.json: ${error}` });
  if (rackText === null) return { ok: false, error: "config/rack.json is missing: a rack admin publishes it (broker URL, runtime, pinned image digests); see docs/INSTALL.md" };
  let raw: unknown;
  try { raw = JSON.parse(rackText); } catch { return no("invalid JSON"); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return no("must be a JSON object");
  const rec = raw as Record<string, unknown>;
  if (rec.rack_config_version === 0) {
    return { ok: false, error: "config/rack.json isn't published yet (rack_config_version 0): a rack admin publishes it once the broker is deployed and the image digests are pinned; see docs/ADMIN-SETUP.md" };
  }
  for (const k of LOCAL_FIELDS) if (k in rec) return no(`"${k}" is decided per machine, not by the rack settings`);
  const header = objectWithOptional({
    $comment: str({ max: 2000 }), rack_config_version: int({ min: 1, max: 1_000_000 }), min_agent_version: str({ min: 5, max: 14, pattern: AGENT_VERSION_RE }),
  }, ["$comment"])(Object.fromEntries(RACK_HEADER_FIELDS.filter((k) => k in rec).map((k) => [k, rec[k]])));
  if (!header.ok) return no(header.error);
  const lv = localV(local);
  if (!lv.ok) return { ok: false, error: `agent.json: ${lv.error}` };
  const body = Object.fromEntries(Object.entries(rec).filter(([k]) => !(RACK_HEADER_FIELDS as readonly string[]).includes(k)));
  const merged = { ...body, slots: local.slots, lan: local.lan };
  const r = parseAgentConfig(JSON.stringify(merged));
  if (!r.ok) return no(r.error);
  // Rule 4: the rack DNS cache forwards ONLY to the malware-filtering resolvers.
  // (The config validator checks the shape, not this list.)
  const allowed: readonly string[] = NETWORK.upstreamResolvers;
  const other = r.value.network.resolvers.filter((ip) => !allowed.includes(ip));
  if (other.length) return no(`network.resolvers may only be ${allowed.join(", ")} (THREAT-MODEL rule 4), not ${other.join(", ")}`);
  const hash = await rackConfigHash(raw);
  return {
    ok: true,
    value: { config: r.value, local, rack: { version: header.value.rack_config_version, minAgentVersion: header.value.min_agent_version, hash, text: rackText } },
  };
}

/**
 * The configuration the agent (and the CLI, for an enrolled machine) runs
 * with: agent.json (local values only) + the rack.json next to the
 * installed code. Throws with the file name on any problem.
 */
export async function loadAgentConfig(o: { localFile?: string; rackFile?: string } = {}): Promise<LoadedConfig> {
  const localFile = o.localFile ?? CONFIG_FILE, rackFile = o.rackFile ?? AGENT_RACK_FILE;
  const local = parseLocalConfig(readFileSync(localFile, "utf8"));
  if (!local.ok) throw new Error(`${localFile}: ${local.error}`);
  let rackText: string | null;
  try { rackText = readFileSync(rackFile, "utf8"); } catch { rackText = null; }
  const r = await buildAgentConfig(rackText, local.value);
  if (!r.ok) throw new Error(`${rackFile}: ${r.error}`);
  return r.value;
}

export interface MachineKey { machine_id: string; public_key: string; private_key: string }

const keyV = object({
  machine_id: str({ pattern: MACHINE_ID_RE }),
  public_key: str({ min: 43, max: 43, pattern: /^[A-Za-z0-9_-]+$/ }),
  private_key: str({ min: 40, max: 200, pattern: /^[A-Za-z0-9_-]+$/ }),
});

/**
 * Load the machine key. Refused: a key others can read (mode 0600 or
 * stricter only), or one owned by anyone but `owners`: the net process
 * passes its own uid (the key must be sdrr-agent's), root's `sdrr remove`
 * passes [0, sdrr-agent's uid]. Default: the current uid only.
 *
 * The key's directory belongs to sdrr-agent, so when root reads it the
 * file may be anything that user planted: it is opened with O_NOFOLLOW |
 * O_NONBLOCK and judged by fstat of that same descriptor (safe-read.ts),
 * so a symlink (to /etc/shadow, say) or a FIFO is refused, never followed
 * or waited on. `read` is injectable for tests only.
 */
export function loadMachineKey(path = KEY_FILE, owners: readonly number[] = [process.getuid?.() ?? -1], read: (p: string) => RegularFile = (p) => readRegularFileNoFollow(p, 64 * 1024)): MachineKey {
  let f: RegularFile;
  try { f = read(path); } catch (e) {
    throw new Error(e instanceof NotRegularFile && e.reason !== "unreadable" ? `${e.message}: refusing to use it as the machine key` : (e as Error).message);
  }
  if ((f.mode & 0o077) !== 0) throw new Error(`${path} is readable by others (mode ${(f.mode & 0o777).toString(8)}): refusing to use it`);
  if (!owners.includes(f.uid)) throw new Error(`${path} is owned by uid ${f.uid}, not by ${owners.join(" or ")}: refusing to use it`);
  const r = parseJson(f.data.toString("utf8"), keyV);
  if (!r.ok) throw new Error(`${path}: ${r.error}`);
  if (!isPublicKey(r.value.public_key)) throw new Error(`${path}: public_key isn't an Ed25519 key`);
  return r.value;
}

export type { RackRuntime };
