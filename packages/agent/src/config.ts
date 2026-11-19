/**
 * The agent's configuration (/etc/sd-runner-rack/agent.json, root-only) and
 * machine key (/etc/sd-runner-rack/machine.key, 0600).
 *
 * Both are validated strictly (unknown fields refused) and the network part
 * is checked again by the ruleset's own spec validator, so a bad subnet or a
 * resolver typo stops the agent at start instead of weakening a rule. The
 * machine key file must be root-only: a key other users could read is
 * treated as missing (fail closed).
 */

import { readFileSync, statSync } from "node:fs";
import {
  FLAVORS, MACHINE_ID_RE, PATHS, array, bool, int, isPublicKey, literal, nullable, num, object, objectWithOptional,
  parseJson, str, type Flavor, type Result, type Validator,
} from "@sdrr/shared";
import { RACK_RUNTIMES, specProblems, type Mirror, type RackRuntime, type RulesetSpec } from "@sdrr/isolation";

export const CONFIG_FILE = `${PATHS.configDir}/agent.json`;
export const KEY_FILE = `${PATHS.configDir}/machine.key`;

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
  const r = objectWithOptional({ base: digestRef, node: digestRef, php: digestRef }, ["node", "php"])(v, path);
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

export function loadAgentConfig(path = CONFIG_FILE): AgentConfig {
  const r = parseAgentConfig(readFileSync(path, "utf8"));
  if (!r.ok) throw new Error(`${path}: ${r.error}`);
  return r.value;
}

export interface MachineKey { machine_id: string; public_key: string; private_key: string }

const keyV = object({
  machine_id: str({ pattern: MACHINE_ID_RE }),
  public_key: str({ min: 43, max: 43, pattern: /^[A-Za-z0-9_-]+$/ }),
  private_key: str({ min: 40, max: 200, pattern: /^[A-Za-z0-9_-]+$/ }),
});

/** Load the machine key; refuses one that isn't root-only (mode 0600 or stricter). */
export function loadMachineKey(path = KEY_FILE, st: { mode: number; uid: number } = statSync(path)): MachineKey {
  if ((st.mode & 0o077) !== 0) throw new Error(`${path} is readable by others (mode ${(st.mode & 0o777).toString(8)}): refusing to use it`);
  if (st.uid !== 0 && process.getuid?.() === 0) throw new Error(`${path} isn't owned by root`);
  const r = parseJson(readFileSync(path, "utf8"), keyV);
  if (!r.ok) throw new Error(`${path}: ${r.error}`);
  if (!isPublicKey(r.value.public_key)) throw new Error(`${path}: public_key isn't an Ed25519 key`);
  return r.value;
}

export type { RackRuntime };
