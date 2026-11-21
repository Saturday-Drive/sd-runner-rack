/**
 * A complete broker for tests: real schema (SQLite), the real GitHubClient
 * talking to FakeGitHub, an in-memory R2, a memory alerter and a clock the
 * test controls. Helpers enroll machines and sign requests exactly the way
 * the agent and CLI will (@sdrr/shared signRequest).
 */

import {
  fromBase64Url, generateMachineKey, rackConfigHash, signRequest, toBase64Url, utf8, validateRunnerGroupConfig,
  type HardwareFacts, type MachineKeyPair, type RunnerGroupConfig,
} from "@sdrr/shared";
import { Broker, type Deps } from "../../src/app.ts";
import { MemoryAlerter } from "../../src/alerts.ts";
import { GitHubClient } from "../../src/github.ts";
import { JwksCache } from "../../src/oidc.ts";
import { Store } from "../../src/store.ts";
import { IsolateCache } from "../../src/cache.ts";
import { MemoryR2, SqliteD1 } from "./d1.ts";
import { FakeGitHub } from "./fake-github.ts";

export const APP_ID = "123456";
/** Saturday-Drive's org id in tests (OIDC repository_owner_id). */
export const ORG_ID = 4242;
export const ORIGIN = "https://broker.test";

const pemOf = (der: Uint8Array, label: string) => {
  const b64 = toBase64Url(der).replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return [`-----BEGIN ${label}-----`, ...(padded.match(/.{1,64}/g) ?? []), `-----END ${label}-----`].join("\n");
};

export async function rsaKeyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  ) as CryptoKeyPair;
}

export async function pkcs8Pem(key: CryptoKey): Promise<string> {
  return pemOf(new Uint8Array(await crypto.subtle.exportKey("pkcs8", key)), "PRIVATE KEY");
}

export function pemWithLabel(der: Uint8Array, label: string): string { return pemOf(der, label); }

export const FACTS: HardwareFacts = { arch: "x64", cpus: 4, ram_gib: 7.1, x64_level: "v3", ssd: true, flavors: ["base", "node"] };

/** A test accepted-risk note (>= 40 chars) for restricted_workflows: false. */
export const TEST_RISK_NOTE = "Test rack: the fake group offers no workflow access, so every workflow in a group repo may target the rack.";

export const CONFIG: RunnerGroupConfig = (() => {
  const v = validateRunnerGroupConfig({
    name: "sd-runner-rack", group_id: 7, visibility: "selected", allows_public_repositories: false,
    repositories: ["Saturday-Drive/nf-four", "Saturday-Drive/ninja-forms"],
    // An explicit decision is required once group_id is set (#40 S2). The fake group is unrestricted.
    restricted_workflows: false,
    workflow_restriction_risk: TEST_RISK_NOTE,
  });
  if (!v.ok) throw new Error(v.error);
  return v.value;
})();

/** One OIDC signing key shared by all tests (RSA keygen is slow-ish). */
let oidcKey: Promise<{ pair: CryptoKeyPair; jwk: JsonWebKey }> | null = null;
export function oidcSigningKey() {
  oidcKey ??= (async () => {
    const pair = await rsaKeyPair();
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey) as JsonWebKey;
    return { pair, jwk };
  })();
  return oidcKey;
}

let appKey: Promise<CryptoKeyPair> | null = null;
const appKeyPair = () => (appKey ??= rsaKeyPair());

export async function mintJwt(header: Record<string, unknown>, claims: Record<string, unknown>, key?: CryptoKey): Promise<string> {
  const enc = (o: unknown) => toBase64Url(utf8(JSON.stringify(o)));
  const signed = `${enc(header)}.${enc(claims)}`;
  const k = key ?? (await oidcSigningKey()).pair.privateKey;
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", k, utf8(signed)));
  return `${signed}.${toBase64Url(sig)}`;
}

/**
 * A published config/rack.json as the broker sees it (it only hashes it and
 * reads the version fields; the agent validates the rest).
 */
export const TEST_RACK = { rack_config_version: 3, min_agent_version: "1.0.0", runtime: "gvisor", broker_url: ORIGIN };
export const TEST_AGENT_VERSION = "1.0.0";
export const TEST_COMMIT = "c0ffee".repeat(6) + "abcd";

export interface Machine { id: string; key: MachineKeyPair }

export class World {
  readonly db = new SqliteD1();
  readonly store = new Store(this.db);
  readonly r2 = new MemoryR2();
  readonly alerts = new MemoryAlerter();
  gh!: FakeGitHub;
  broker!: Broker;
  deps!: Deps;
  nowMs = Date.parse("2026-11-19T12:00:00.000Z");
  config: RunnerGroupConfig = CONFIG;
  /** rackConfigHash(the rack config): what a current machine reports. */
  rackHash = "";

  static async create(overrides: Partial<Deps> = {}): Promise<World> {
    const w = new World();
    const app = await appKeyPair();
    w.gh = new FakeGitHub(app.publicKey, APP_ID);
    w.gh.clock = () => w.nowMs;
    w.gh.jwks = [{ ...(await oidcSigningKey()).jwk, kid: "k1", alg: "RS256", use: "sig" }];
    w.gh.users.set("tok-member", { login: "alice", member: true, admin: false });
    w.gh.users.set("tok-admin", { login: "nico", member: true, admin: true });
    w.gh.users.set("tok-outsider", { login: "mallory", member: false, admin: false });
    w.gh.users.set("tok-bob", { login: "bob", member: true, admin: false });
    const client = new GitHubClient({ appId: APP_ID, installationId: "99", privateKeyPem: await pkcs8Pem(app.privateKey), fetch: w.gh.fetch, nowS: () => Math.floor(w.nowMs / 1000) });
    w.deps = {
      store: w.store, github: client, users: client, logs: w.r2, alerts: w.alerts, config: w.config, rackConfig: TEST_RACK,
      jwks: new JwksCache(w.gh.fetch),
      settings: { clientId: "Iv1.testclient", audience: "sdrr-broker", orgId: ORG_ID, maxRackRunners: 50 },
      now: () => new Date(w.nowMs), cache: new IsolateCache(), ...overrides,
    };
    w.broker = new Broker(w.deps);
    try { w.rackHash = await rackConfigHash(w.deps.rackConfig); } catch { /* a test feeding a broken rack config */ }
    return w;
  }

  advance(ms: number): void { this.nowMs += ms; }

  async req(method: string, path: string, opts: { body?: unknown; raw?: string; headers?: Record<string, string> } = {}): Promise<Response> {
    const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    return await this.broker.fetch(new Request(ORIGIN + path, { method, headers: { "cf-connecting-ip": "203.0.113.9", ...(opts.headers ?? {}) }, ...(body !== undefined ? { body } : {}) }));
  }

  /** A request signed with a machine key (what the agent sends). */
  async signed(m: Machine, method: string, path: string, body: unknown = {}, extra: { nonce?: string; tamper?: (b: string) => string } = {}): Promise<Response> {
    const text = JSON.stringify(body);
    const headers = await signRequest({ machineId: m.id, privateKey: m.key.privateKey, method, path, body: text, now: new Date(this.nowMs), ...(extra.nonce ? { nonce: extra.nonce } : {}) });
    return await this.req(method, path, { raw: extra.tamper ? extra.tamper(text) : text, headers });
  }

  /** Enroll (start + finish) a machine owned by `token`'s user. Returns it pending. */
  async enroll(token = "tok-member", facts: HardwareFacts = FACTS): Promise<Machine> {
    const key = await generateMachineKey();
    const s = await this.req("POST", "/enroll/start", { body: { public_key: key.publicKey, facts, runtime: "gvisor" } });
    if (s.status !== 201) throw new Error(`enroll/start ${s.status} ${await s.text()}`);
    const start = (await s.json()) as { enrollment_id: string; machine_id: string };
    const f = await this.req("POST", "/enroll/finish", {
      body: { enrollment_id: start.enrollment_id, proof: await proofFor(key, start.enrollment_id) },
      headers: { authorization: `Bearer ${token}` },
    });
    if (f.status !== 201) throw new Error(`enroll/finish ${f.status} ${await f.text()}`);
    return { id: start.machine_id, key };
  }

  /** A healthy heartbeat body from a current agent (the rack's config hash, the minimum agent version). */
  hb(over: Record<string, unknown> = {}): Record<string, unknown> {
    return { healthy: true, isolation: "ok", detail: "", runner_version: "2.338.2", flavors: ["base"],
      agent_version: TEST_AGENT_VERSION, agent_commit: TEST_COMMIT, rack_config_hash: this.rackHash, ...over };
  }

  /**
   * Enrolled, approved, and one current heartbeat sent (as the real agent
   * does before its first /jit), so the machine is on the rack config.
   */
  async approved(token = "tok-member", facts: HardwareFacts = FACTS): Promise<Machine> {
    const m = await this.enroll(token, facts);
    const a = await this.req("POST", `/machines/${m.id}/approve`, { headers: { authorization: "Bearer tok-admin" } });
    if (a.status !== 200) throw new Error(`approve ${a.status}`);
    const h = await this.signed(m, "POST", "/heartbeat", this.hb({ flavors: facts.flavors }));
    if (h.status !== 200) throw new Error(`heartbeat ${h.status}`);
    return m;
  }

  /** Run the cron once (so the watchdog has a fresh verdict). */
  async tick() { return await this.broker.scheduled(); }
}

/** The enrollment proof: Ed25519 signature of the enrollment id with the machine key. */
export async function proofFor(key: MachineKeyPair, enrollmentId: string): Promise<string> {
  const k = await crypto.subtle.importKey("pkcs8", fromBase64Url(key.privateKey), { name: "Ed25519" }, false, ["sign"]);
  return toBase64Url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, k, utf8(enrollmentId))));
}
