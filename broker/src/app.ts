/**
 * The broker's core: every HTTP endpoint and the scheduled jobs, written
 * against interfaces (store, GitHub, R2, alerts, clock) so tests drive it
 * with a real SQLite schema, a fake GitHub and a fixed clock. index.ts wires
 * it to the Worker runtime.
 *
 * Endpoints (contract: @sdrr/shared api.ts; docs/ARCHITECTURE.md):
 *
 *   POST /enroll/start            none (per-IP + global limits)
 *   POST /enroll/finish           user token (org member) + machine-key proof
 *   POST /machines/{id}/approve   user token (runner-rack-admins)
 *   POST /jit                     machine signature, approved, owner still in the org, rack not paused
 *   POST /heartbeat               machine signature
 *   POST /machines/{id}/revoke    that machine's signature, its owner, or an admin
 *   GET  /machines                user token (org member)
 *   GET  /health                  user token (org member): watchdog, alert delivery, pending count
 *   GET  /capacity?labels=…       Actions OIDC token from a hosted job in a rack repo
 *   POST /logs                    machine signature (approved/unhealthy, its own minted runners only)
 *   GET  /logs/{runner}           user token (runner-rack-admins)
 *   GET  /client-id               none (per-IP limit): the GitHub App's public client id, for `sdrr rack`
 *
 * /jit also needs the machine on the rack's configuration: the hash of the
 * bundled config/rack.json and at least its min_agent_version, as the
 * machine's last heartbeat reported them. Otherwise `outdated` (409).
 *
 * Fail closed everywhere: an unknown status, a missing or stale watchdog
 * verdict, an unconfigured group or org id, a GitHub error: no JIT config.
 */

import {
  MAX_LOG_BYTES, MIN_RAM_GIB, ORG, deriveLabels, memoryTier, enrollFinishRequest, enrollStartRequest, fromBase64Url,
  heartbeatRequest, isRackRunnerName, jitRequest, logsRequest, mayRequestJit, parseCapacityLabels,
  parseJson, parseRunnerName, randomBase64Url, revokeRequest, runnerName, runnerGroupConfigured, utf8, verifyRequest,
  HEADERS, type ApproveResponse, type Bytes, type CapacityResponse, type EnrollFinishResponse, type EnrollStartResponse,
  type HardwareFacts, type HeartbeatResponse, type JitResponse, type LogsResponse, type MachinesResponse,
  type RevokeResponse, type RunnerGroupConfig, type Validator, isAcceptableMachineKey, slotsFor, FLAVOR_MIN_RAM_CLASS_GB, flavorAllowed, labelFlavor, labelsAllowedFor,
  OUTDATED_FIX, rackExpectation, rackStanding, type ClientIdResponse, type MachineSummary, type RackExpectation,
} from "@sdrr/shared";
import { BodyTooLarge, bearer, clientKey, decoder, fail, json, readBody } from "./http.ts";
import type { R2Bucket } from "./env.ts";
import type { Store, MachineRow } from "./store.ts";
import type { GitHubApp, GitHubUsers, Runner } from "./github.ts";
import type { Alerter } from "./alerts.ts";
import { verifyActionsToken, type JwksCache } from "./oidc.ts";
import { checkGroup, mintingAllowed, type Verdict } from "./watchdog.ts";
import { LOG_RETENTION_DAYS, LogRejected, LogTooLarge, processLog } from "./logs.ts";

// ---------------------------------------------------------------- limits

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

export const LIMITS = {
  jsonBody: 64 * 1024,
  logsBody: Math.ceil((MAX_LOG_BYTES * 4) / 3) + 64 * 1024,
  enrollTtlMs: 15 * 60 * 1000,
  enrollStartPerIpPerHour: 10,
  enrollFinishPerIpPerHour: 30,
  openEnrollmentsMax: 50,
  userCallsPerIpPerHour: 300,
  jitPerMachinePerHour: 60,
  heartbeatsPerMachinePerHour: 240,
  logsPerMachinePerHour: 240,
  capacityPerIpPerHour: 600,
  capacityPerRepoPerHour: 600,
  clientIdPerIpPerHour: 60,
  jitTtlMs: 10 * 60 * 1000,
  /** A reservation without a GitHub runner id this old is treated as abandoned. */
  reservationGraceMs: 2 * 60 * 1000,
  eolWarnDays: 14,
  /** The owner's org membership is re-checked at most this often. */
  ownerRecheckMs: DAY,
  /** Pending machines and enrollment records older than this are purged. */
  staleAfterMs: 7 * DAY,
} as const;

/** Sandbox runtimes a machine may enroll with (SANDBOX.md: never plain runc). */
export const RUNTIMES = ["gvisor", "kata-qemu", "kata-clh"] as const;

export interface Settings {
  clientId: string;
  /** OIDC audience for /capacity (default "sdrr-broker"). */
  audience: string;
  /** Saturday-Drive's numeric org id, matched against repository_owner_id. Null: /capacity refuses (fail closed). */
  orgId: number | null;
  maxRackRunners: number;
}

export interface Deps {
  store: Store;
  github: GitHubApp;
  users: GitHubUsers;
  logs: R2Bucket;
  alerts: Alerter;
  config: RunnerGroupConfig;
  /**
   * config/rack.json as bundled at deploy time (index.ts), parsed but not
   * yet checked: the broker derives the expected hash and minimum agent
   * version from it (rack-config.ts rackExpectation). Version 0 = not
   * published: no JIT configs. Invalid: no JIT configs either (fail closed).
   */
  rackConfig: unknown;
  jwks: JwksCache;
  settings: Settings;
  now: () => Date;
}

// ---------------------------------------------------------------- small helpers

const iso = (d: Date) => d.toISOString();
const after = (d: Date, ms: number) => new Date(d.getTime() + ms);

/** 10 chars of lowercase base32: 32 divides 256, so `% 32` is unbiased. */
function newMachineId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const b = new Uint8Array(10);
  crypto.getRandomValues(b);
  return [...b].map((x) => alphabet[x % 32]).join("");
}

class HttpError extends Error {
  readonly res: Response;
  constructor(res: Response) { super("http"); this.res = res; }
}
const stop = (status: number, code: string, message: string): never => { throw new HttpError(fail(status, code, message)); };

async function body(req: Request, max: number): Promise<Bytes> {
  try {
    return await readBody(req, max);
  } catch (e) {
    if (e instanceof BodyTooLarge) stop(413, "too_large", "request body is too large");
    throw e;
  }
}

function parse<T>(bytes: Bytes, v: Validator<T>): T {
  let text: string;
  try { text = decoder.decode(bytes); } catch { return stop(400, "bad_request", "body is not UTF-8"); }
  const r = parseJson(text, v);
  if (!r.ok) stop(400, "bad_request", r.error.slice(0, 300));
  return (r as { ok: true; value: T }).value;
}

// ---------------------------------------------------------------- the app

export class Broker {
  private readonly d: Deps;
  private rackP: ReturnType<typeof rackExpectation> | null = null;
  constructor(deps: Deps) { this.d = deps; }

  /** The rack expectation, computed once (hashing is async). */
  private rack(): ReturnType<typeof rackExpectation> { return (this.rackP ??= rackExpectation(this.d.rackConfig)); }

  /** Whether a machine is on the rack config, from what it last reported. */
  private async standing(m: MachineRow): Promise<MachineSummary["rack_config"]> {
    const r = await this.rack();
    if (!r.ok || !r.value) return "no_rack_config";
    return rackStanding(m, r.value).standing;
  }

  async fetch(req: Request): Promise<Response> {
    try {
      return await this.route(req);
    } catch (e) {
      if (e instanceof HttpError) return e.res;
      // Never echo the error: it may carry upstream text. Fixed message only.
      return fail(500, "internal", "internal error");
    }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;
    const allow = (method: string) => { if (m !== method) stop(405, "method_not_allowed", `use ${method}`); };

    if (p === "/enroll/start") { allow("POST"); return await this.enrollStart(req); }
    if (p === "/enroll/finish") { allow("POST"); return await this.enrollFinish(req); }
    if (p === "/jit") { allow("POST"); return await this.jit(req, url); }
    if (p === "/heartbeat") { allow("POST"); return await this.heartbeat(req, url); }
    if (p === "/machines") { allow("GET"); return await this.machines(req); }
    if (p === "/health") { allow("GET"); return await this.health(req); }
    if (p === "/capacity") { allow("GET"); return await this.capacity(req, url); }
    if (p === "/logs") { allow("POST"); return await this.uploadLogs(req, url); }
    if (p === "/client-id") { allow("GET"); return await this.clientId(req); }
    let mm = /^\/machines\/([a-z2-7]{10})\/(approve|revoke)$/.exec(p);
    if (mm) {
      allow("POST");
      return mm[2] === "approve" ? await this.approve(req, mm[1]!) : await this.revoke(req, url, mm[1]!);
    }
    mm = /^\/logs\/([a-z0-9-]{5,64})$/.exec(p);
    if (mm) { allow("GET"); return await this.readLogs(req, mm[1]!); }
    return fail(404, "not_found", "no such endpoint");
  }

  // ---------------------------------------------------------------- alerts

  /** Send an alert; a failed delivery is audited and shown on /health, never silent. */
  /**
   * One audit event, written twice: a D1 row (what the broker queries) and a
   * write-once JSON object in R2 under `audit/<day>/`. The R2 copy is the
   * tamper-evident one: with a bucket lock on the `audit/` prefix (an admin
   * sets it, docs/MANUAL-CHECKLIST.md), not even this Worker can delete
   * or overwrite it during the retention period, so a compromised broker
   * can't rewrite history. The broker never deletes under `audit/` (its
   * log cleanup only deletes the `logs/` keys it recorded).
   *
   * A failed R2 copy never blocks the request (the D1 row exists), but it
   * is itself audited and alerted, so a gap is never silent.
   */
  private async audit(at: string, event: string, actor: string, machineId: string | null, detail: Record<string, unknown> = {}): Promise<void> {
    await this.d.store.audit(at, event, actor, machineId, detail);
    const key = `audit/${at.slice(0, 10)}/${at}-${randomBase64Url(9)}.json`;
    try {
      await this.d.logs.put(key, utf8(JSON.stringify({ at, event, actor, machine_id: machineId, detail })), {
        httpMetadata: { contentType: "application/json" },
      });
    } catch {
      await this.d.store.audit(at, "audit.copy_failed", "system", machineId, { event });
      // Never alert about a failed alert: with both R2 and the alert channel down
      // that would loop. The failed alert is already counted on /health.
      if (event !== "alert.failed") await this.alert(`audit copy to R2 failed for event ${event}`);
    }
  }

  private async alert(text: string): Promise<void> {
    const r = await this.d.alerts.send(text);
    if (r === "failed") {
      const at = iso(this.d.now());
      await this.audit(at, "alert.failed", "system", null, { text: text.slice(0, 300) });
      await this.d.store.setState("alert_failed_at", at);
      const n = Number((await this.d.store.getState("alert_failed_count")) ?? "0");
      await this.d.store.setState("alert_failed_count", String(n + 1));
    }
  }

  // ---------------------------------------------------------------- auth

  /** A signed machine request → that machine (never a revoked one). */
  private async machineAuth(req: Request, url: URL, raw: Bytes): Promise<MachineRow> {
    const v = await verifyRequest({
      method: req.method, path: url.pathname + url.search, body: raw,
      header: (n) => req.headers.get(n), publicKeyFor: (id) => this.d.store.publicKeyFor(id),
      nonces: this.d.store, now: this.d.now(),
    });
    // One answer for every failure: no oracle telling which part was wrong.
    if (!v.ok) stop(401, "unauthorized", "bad or missing machine signature");
    const machine = await this.d.store.getMachine((v as { ok: true; machineId: string }).machineId);
    if (!machine || machine.status === "revoked") stop(401, "unauthorized", "bad or missing machine signature");
    return machine as MachineRow;
  }

  /** A person's GitHub user token → their login, if they're an active org member (and an admin when asked). */
  private async userAuth(req: Request, needAdmin: boolean): Promise<string> {
    await this.rate(`user:${clientKey(req)}`, LIMITS.userCallsPerIpPerHour);
    const token = bearer(req);
    if (!token) stop(401, "unauthorized", "a GitHub user token is required");
    const login = await this.d.users.login(token!);
    if (!login) stop(401, "unauthorized", "GitHub didn't accept the token");
    if (!(await this.d.users.isOrgMember(login!))) stop(403, "forbidden", `not an active member of ${ORG}`);
    if (needAdmin && !(await this.d.users.isAdmin(login!))) stop(403, "forbidden", "rack admins only");
    return login!;
  }

  private async rate(key: string, limit: number): Promise<void> {
    if (!(await this.d.store.rateHit(key, limit, HOUR, this.d.now().getTime()))) stop(429, "rate_limited", "too many requests");
  }

  /**
   * Is the machine's owner still in the org? Checked at most daily with the
   * installation token (the owner isn't present to lend a token). A machine
   * whose owner left is flagged for good: unhealthy, no JIT configs, alert.
   * Returns false if the owner is gone. GitHub errors throw (the caller decides).
   */
  private async ownerStillMember(machine: MachineRow): Promise<boolean> {
    if (machine.owner_left_at) return false;
    const now = this.d.now();
    if (machine.owner_checked_at && now.getTime() - Date.parse(machine.owner_checked_at) < LIMITS.ownerRecheckMs) return true;
    const member = await this.d.github.isOrgMemberLogin(machine.owner);
    if (member) {
      await this.d.store.markOwnerChecked(machine.id, iso(now));
      return true;
    }
    await this.d.store.markOwnerLeft(machine.id, iso(now));
    await this.d.store.transition(machine.id, ["approved"], "unhealthy", iso(now));
    await this.audit(iso(now), "machine.owner_left", "system", machine.id, { owner: machine.owner });
    await this.alert(`machine ${machine.id}: its owner ${machine.owner} is no longer in ${ORG}; it gets no more jobs (revoke it)`);
    return false;
  }

  // ---------------------------------------------------------------- enrollment

  private async enrollStart(req: Request): Promise<Response> {
    const now = this.d.now();
    await this.rate(`enroll-start:${clientKey(req)}`, LIMITS.enrollStartPerIpPerHour);
    const r = parse(await body(req, LIMITS.jsonBody), enrollStartRequest);
    if (!(RUNTIMES as readonly string[]).includes(r.runtime)) stop(400, "bad_request", `runtime must be one of ${RUNTIMES.join(", ")} (never plain runc)`);
    if (!(await isAcceptableMachineKey(r.public_key))) stop(400, "bad_request", "public_key is not an acceptable Ed25519 key");
    // Same rule as sdrr doctor and slotsFor (shared labels.ts): below the floor there is no slot to give it.
    if (memoryTier(r.facts.ram_gib) === "too-small") stop(400, "bad_request", `facts.ram_gib ${r.facts.ram_gib} is below the rack's ${MIN_RAM_GIB} GiB minimum`);
    if (await this.d.store.publicKeyInUse(r.public_key)) stop(409, "conflict", "this key is already enrolled");
    if ((await this.d.store.countOpenEnrollments(iso(now))) >= LIMITS.openEnrollmentsMax) stop(429, "rate_limited", "too many enrollments in progress");
    const enrollmentId = randomBase64Url(24);
    let machineId = newMachineId();
    for (let i = 0; (await this.d.store.getMachine(machineId)) && i < 5; i++) machineId = newMachineId();
    const expires = after(now, LIMITS.enrollTtlMs);
    await this.d.store.createEnrollment({
      id: enrollmentId, machine_id: machineId, public_key: r.public_key, facts: r.facts, runtime: r.runtime,
      created_at: iso(now), expires_at: iso(expires),
    });
    await this.audit(iso(now), "enroll.start", "system", machineId, { runtime: r.runtime });
    const out: EnrollStartResponse = { enrollment_id: enrollmentId, machine_id: machineId, github_client_id: this.d.settings.clientId, expires_at: iso(expires) };
    return json(201, out);
  }

  private async enrollFinish(req: Request): Promise<Response> {
    const now = this.d.now();
    await this.rate(`enroll-finish:${clientKey(req)}`, LIMITS.enrollFinishPerIpPerHour);
    const r = parse(await body(req, LIMITS.jsonBody), enrollFinishRequest);
    const e = await this.d.store.getEnrollment(r.enrollment_id);
    if (!e || e.finished || Date.parse(e.expires_at) < now.getTime()) stop(404, "not_found", "unknown or expired enrollment");
    const enr = e!;
    // Proof of possession BEFORE the user token is used anywhere: a caller
    // without the machine key learns nothing and spends no GitHub calls.
    let proofOk = false;
    try {
      const key = await crypto.subtle.importKey("raw", fromBase64Url(enr.public_key), { name: "Ed25519" }, false, ["verify"]);
      proofOk = await crypto.subtle.verify({ name: "Ed25519" }, key, fromBase64Url(r.proof), utf8(enr.id));
    } catch { proofOk = false; }
    if (!proofOk) stop(401, "unauthorized", "the enrollment proof doesn't match the machine key");
    const token = bearer(req);
    if (!token) stop(401, "unauthorized", "a GitHub user token is required");
    const login = await this.d.users.login(token!);
    if (!login) stop(401, "unauthorized", "GitHub didn't accept the token");
    if (!(await this.d.users.isOrgMember(login!))) stop(403, "forbidden", `not an active member of ${ORG}`);
    // The token is not used again and is not stored.
    if (!(await this.d.store.consumeEnrollment(enr.id))) stop(404, "not_found", "unknown or expired enrollment");
    await this.d.store.insertMachine({
      id: enr.machine_id, public_key: enr.public_key, owner: login!, facts: enr.facts,
      labels: deriveLabels(enr.facts), runtime: enr.runtime, enrolled_at: iso(now),
    });
    await this.d.store.markOwnerChecked(enr.machine_id, iso(now));
    await this.audit(iso(now), "enroll.finish", `user:${login}`, enr.machine_id, { status: "pending" });
    await this.alert(`machine ${enr.machine_id} enrolled by ${login} is waiting for approval`);
    const out: EnrollFinishResponse = { machine_id: enr.machine_id, owner: login!, status: "pending" };
    return json(201, out);
  }

  private async approve(req: Request, id: string): Promise<Response> {
    const login = await this.userAuth(req, true);
    await body(req, LIMITS.jsonBody); // no body expected; still capped
    const now = this.d.now();
    const m = await this.d.store.getMachine(id);
    if (!m) stop(404, "not_found", "no such machine");
    if (m!.owner_left_at) stop(409, "conflict", "the machine's owner left the org");
    if (!(await this.d.store.transition(id, ["pending"], "approved", iso(now), login))) stop(409, "conflict", `machine is ${m!.status}, not pending`);
    await this.audit(iso(now), "machine.approve", `user:${login}`, id);
    const out: ApproveResponse = { machine_id: id, status: "approved", approved_by: login };
    return json(200, out);
  }

  // ---------------------------------------------------------------- JIT

  private async watchdogVerdict(): Promise<Verdict | null> {
    const raw = await this.d.store.getState("watchdog");
    if (!raw) return null;
    try { return JSON.parse(raw) as Verdict; } catch { return null; }
  }

  /** Free the slot if its previous runner is gone or dead; otherwise it's busy. */
  private async freeSlot(machineId: string, slot: number, now: Date): Promise<void> {
    const open = await this.d.store.openJitFor(machineId, slot);
    if (!open) return;
    let runner: Runner | null = null;
    if (open.runner_id === null) {
      if (now.getTime() - Date.parse(open.created_at) < LIMITS.reservationGraceMs) stop(409, "slot_busy", "a JIT config for this slot is being created");
      runner = (await this.d.github.listRunners()).find((r) => r.name === open.runner_name) ?? null;
    } else {
      runner = await this.d.github.getRunner(open.runner_id);
    }
    if (runner && (runner.status !== "offline" || runner.busy)) stop(409, "slot_busy", "this slot's runner is still registered and online");
    if (runner) await this.d.github.deleteRackRunner(runner.id);
    await this.d.store.closeJit(open.runner_name, runner ? "replaced-offline" : "gone", iso(now));
  }

  private async jit(req: Request, url: URL): Promise<Response> {
    const raw = await body(req, LIMITS.jsonBody);
    const machine = await this.machineAuth(req, url, raw);
    const r = parse(raw, jitRequest);
    const now = this.d.now();
    await this.d.store.touch(machine.id, iso(now));
    if (!mayRequestJit(machine.status)) stop(403, "forbidden", `machine is ${machine.status}; only approved machines get JIT configs`);
    if (r.slot >= slotsFor(machine.facts)) stop(400, "bad_request", `slot ${r.slot} is beyond this machine's ${slotsFor(machine.facts)} slot(s)`);
    const cfg = this.d.config;
    if (!runnerGroupConfigured(cfg)) stop(503, "rack_paused", "the runner group isn't configured yet");
    const gate = mintingAllowed(await this.watchdogVerdict(), now.getTime());
    if (!gate.allowed) stop(503, "rack_paused", gate.reason);
    // Counted BEFORE the rack-config/outdated checks: an approved machine that is
    // outdated (or keeps asking) can never call /jit more often than the limit.
    // A pending/revoked machine is answered above without counting, as before:
    // its agent polls every PAUSED_POLL_MS and must see `forbidden`, not 429.
    await this.rate(`jit:${machine.id}`, LIMITS.jitPerMachinePerHour);
    // One rack configuration (rack-config.ts): no published config/rack.json,
    // or an invalid one, means no JIT configs at all; a machine on another
    // config hash or an older agent gets none until it updates. Decided from
    // what its last heartbeat reported (the agent heartbeats before its
    // first /jit). Not a refusal of the machine: it stays approved.
    const rack = await this.rack();
    if (!rack.ok) return stop(503, "rack_paused", "the bundled config/rack.json is invalid: fix it by PR and redeploy");
    if (!rack.value) return stop(503, "rack_paused", "config/rack.json isn't published yet (rack_config_version 0)");
    const standing = rackStanding(machine, rack.value);
    if (standing.standing === "outdated") stop(409, "outdated", `this machine is outdated: ${standing.reason}; ${OUTDATED_FIX}`);
    let ownerOk: boolean;
    try { ownerOk = await this.ownerStillMember(machine); } catch { return stop(502, "github_error", "couldn't confirm the owner's org membership"); }
    if (!ownerOk) stop(403, "forbidden", "the machine's owner is no longer in the org");

    await this.freeSlot(machine.id, r.slot, now);
    if ((await this.d.store.countOpenJit()) >= this.d.settings.maxRackRunners) stop(503, "rack_full", "the rack is at its runner ceiling");

    const n = await this.d.store.nextRunnerN(machine.id);
    const name = runnerName(machine.id, r.slot, n);
    if (!(await this.d.store.reserveSlot(name, machine.id, r.slot, iso(now)))) stop(409, "slot_busy", "another JIT request for this slot won");
    // The flavor RAM floor (shared labels.ts FLAVOR_MIN_RAM_CLASS_GB), applied
    // again to what is minted: deriveLabels already leaves img-wp-e2e out below
    // the 8 GB class, but a row stored by an older broker could still carry it.
    // Decided from the RAM recorded at enrollment, never from the heartbeat.
    const labels = labelsAllowedFor(machine.labels, machine.facts.ram_gib);
    let created: { runnerId: number; encodedJitConfig: string };
    try {
      created = await this.d.github.generateJitConfig(name, (cfg as RunnerGroupConfig & { group_id: number }).group_id, labels);
    } catch {
      await this.d.store.dropReservation(name);
      return stop(502, "github_error", "GitHub didn't create the JIT config");
    }
    await this.d.store.setRunnerId(name, created.runnerId);

    // Race with revoke: the machine may have been revoked (or flagged) while
    // GitHub was creating the runner. Re-read it; if it can no longer have
    // runners, delete the one just made and hand nothing out.
    const fresh = await this.d.store.getMachine(machine.id);
    if (!fresh || !mayRequestJit(fresh.status) || fresh.owner_left_at) {
      try { await this.d.github.deleteRackRunner(created.runnerId); } catch { /* the cron reconcile deletes runners of revoked machines */ }
      await this.d.store.closeJit(name, "revoked-during-mint", iso(now));
      await this.audit(iso(now), "jit.revoked_during_mint", "system", machine.id, { runner: name });
      return stop(403, "forbidden", "the machine was revoked while its runner was being created");
    }

    await this.audit(iso(now), "jit.mint", `machine:${machine.id}`, machine.id, { runner: name, slot: r.slot, runner_id: created.runnerId });
    const out: JitResponse = { runner_name: name, labels, encoded_jit_config: created.encodedJitConfig, expires_at: iso(after(now, LIMITS.jitTtlMs)) };
    return json(201, out);
  }

  // ---------------------------------------------------------------- heartbeat

  private async heartbeat(req: Request, url: URL): Promise<Response> {
    const raw = await body(req, LIMITS.jsonBody);
    const machine = await this.machineAuth(req, url, raw);
    const r = parse(raw, heartbeatRequest);
    const now = this.d.now();
    await this.rate(`hb:${machine.id}`, LIMITS.heartbeatsPerMachinePerHour);
    const facts: HardwareFacts = { ...machine.facts, flavors: r.flavors };
    // An agent from before the version check sends none of these: recorded as null, so it stays outdated.
    await this.d.store.recordHeartbeat(machine.id, iso(now), r.detail, r.runner_version, facts, deriveLabels(facts), {
      agent_version: r.agent_version ?? null, agent_commit: r.agent_commit ?? null, rack_config_hash: r.rack_config_hash ?? null,
    });
    // Owner check: a GitHub error here doesn't fail the heartbeat (the JIT path fails closed on it).
    let ownerOk = !machine.owner_left_at;
    if (ownerOk && machine.status !== "pending") {
      try { ownerOk = await this.ownerStillMember(machine); } catch { /* re-checked on /jit */ }
    }
    const healthy = r.healthy && r.isolation === "ok" && ownerOk;
    let status = (await this.d.store.getMachine(machine.id))?.status ?? machine.status;
    if (healthy && status === "unhealthy" && (await this.d.store.transition(machine.id, ["unhealthy"], "approved", iso(now)))) {
      status = "approved";
      await this.audit(iso(now), "machine.healthy", `machine:${machine.id}`, machine.id);
    } else if (!healthy && status === "approved" && (await this.d.store.transition(machine.id, ["approved"], "unhealthy", iso(now)))) {
      status = "unhealthy";
      await this.audit(iso(now), "machine.unhealthy", `machine:${machine.id}`, machine.id, { isolation: r.isolation, owner_ok: ownerOk });
      await this.alert(`machine ${machine.id} is unhealthy (isolation: ${r.isolation}${ownerOk ? "" : ", owner left the org"})`);
    }
    const verdict = await this.watchdogVerdict();
    const out: HeartbeatResponse = { status, paused_by_watchdog: !mintingAllowed(verdict, now.getTime()).allowed };
    return json(200, out);
  }

  // ---------------------------------------------------------------- revoke

  private async revoke(req: Request, url: URL, id: string): Promise<Response> {
    const raw = await body(req, LIMITS.jsonBody);
    let actor: string;
    if (req.headers.get(HEADERS.signature)) {
      const machine = await this.machineAuth(req, url, raw);
      if (machine.id !== id) stop(403, "forbidden", "a machine may revoke only itself");
      actor = `machine:${id}`;
    } else {
      const login = await this.userAuth(req, false);
      const target = await this.d.store.getMachine(id);
      if (!target) stop(404, "not_found", "no such machine");
      if (target!.owner.toLowerCase() !== login.toLowerCase() && !(await this.d.users.isAdmin(login))) {
        stop(403, "forbidden", "only the machine's owner or a rack admin may revoke it");
      }
      actor = `user:${login}`;
    }
    const r = parse(raw, revokeRequest);
    const now = this.d.now();
    if (!(await this.d.store.transition(id, ["pending", "approved", "unhealthy"], "revoked", iso(now)))) stop(409, "conflict", "machine is already revoked or doesn't exist");
    // From here the machine key is dead (publicKeyFor ignores revoked machines).
    let deleted = 0;
    let failed = 0;
    try {
      for (const runner of await this.d.github.listRunners()) {
        if (parseRunnerName(runner.name)?.machineId !== id) continue;
        try { if ((await this.d.github.deleteRackRunner(runner.id)) === "deleted") deleted++; } catch { failed++; }
      }
    } catch { failed++; }
    for (const j of await this.d.store.listOpenJit(id)) await this.d.store.closeJit(j.runner_name, "revoked", iso(now));
    await this.audit(iso(now), "machine.revoke", actor, id, { reason: r.reason, runners_deleted: deleted, delete_failures: failed });
    // Failed deletes are retried by the scheduled reconcile (rack runners of revoked machines).
    const out: RevokeResponse = { machine_id: id, status: "revoked", runners_deleted: deleted };
    return json(200, out);
  }

  // ---------------------------------------------------------------- reads

  private async machines(req: Request): Promise<Response> {
    await this.userAuth(req, false);
    const machines: MachineSummary[] = [];
    for (const m of await this.d.store.listMachines()) {
      machines.push({
        machine_id: m.id, owner: m.owner, status: m.status, labels: m.labels, runtime: m.runtime,
        last_seen: m.last_seen, enrolled_at: m.enrolled_at,
        agent_version: m.agent_version, agent_commit: m.agent_commit, rack_config_hash: m.rack_config_hash, runner_version: m.runner_version,
        rack_config: await this.standing(m),
      });
    }
    const out: MachinesResponse = { machines };
    return json(200, out);
  }

  /** The App's client id (public) for the device flow of `sdrr rack`. Rate-limited per IP; no state, no GitHub call. */
  private async clientId(req: Request): Promise<Response> {
    await this.rate(`client-id:${clientKey(req)}`, LIMITS.clientIdPerIpPerHour);
    const out: ClientIdResponse = { github_client_id: this.d.settings.clientId };
    return json(200, out);
  }

  /** Broker health for org members (not in the shared contract yet): watchdog, alert delivery, pending machines. */
  private async health(req: Request): Promise<Response> {
    await this.userAuth(req, false);
    const now = this.d.now();
    const verdict = await this.watchdogVerdict();
    return json(200, {
      watchdog: verdict,
      minting: mintingAllowed(verdict, now.getTime()),
      alerts: {
        last_failure_at: await this.d.store.getState("alert_failed_at"),
        failures: Number((await this.d.store.getState("alert_failed_count")) ?? "0"),
      },
      pending_machines: await this.d.store.countByStatus("pending"),
      open_runners: await this.d.store.countOpenJit(),
    });
  }

  private async capacity(req: Request, url: URL): Promise<Response> {
    // Rate-limit by client BEFORE any token verification or JWKS fetch.
    await this.rate(`cap-ip:${clientKey(req)}`, LIMITS.capacityPerIpPerHour);
    const labels = parseCapacityLabels(url.searchParams.get("labels"));
    if (!labels) stop(400, "bad_request", "labels must be 1-32 comma-separated labels");
    const token = bearer(req);
    if (!token) stop(401, "unauthorized", "a GitHub Actions OIDC token is required");
    if (this.d.settings.orgId === null) stop(503, "not_configured", "the broker's org id isn't configured");
    const now = this.d.now();
    const v = await verifyActionsToken(token!, {
      jwks: this.d.jwks, audience: this.d.settings.audience, orgId: this.d.settings.orgId!,
      allowedRepos: this.d.config.repositories, nowS: Math.floor(now.getTime() / 1000),
    });
    if (!v.ok) stop(401, "unauthorized", "the OIDC token isn't from a hosted job in a rack repository");
    await this.rate(`cap:${(v as { ok: true; repository: string }).repository.toLowerCase()}`, LIMITS.capacityPerRepoPerHour);
    // A paused rack has no capacity: the fallback then picks the hosted runner.
    let idle = 0;
    if (runnerGroupConfigured(this.d.config) && mintingAllowed(await this.watchdogVerdict(), now.getTime()).allowed) {
      const want = labels!.map((l) => l.toLowerCase());
      const matching = (await this.d.github.listRunners()).filter((r) => isRackRunnerName(r.name) && r.status === "online" && !r.busy
        && want.every((l) => r.labels.map((x) => x.toLowerCase()).includes(l)));
      // A flavor with a RAM floor (img-wp-e2e: the 8 GB class): a runner counts
      // only if its machine, by the RAM recorded at enrollment, meets the floor.
      // A runner minted with the label before the floor existed, on a machine
      // below it, must never route a job to the rack. Unknown machine: not
      // counted (fail closed: pick-runner then picks the hosted fallback).
      const floored = want.map(labelFlavor).filter((f): f is string => f !== null && FLAVOR_MIN_RAM_CLASS_GB.has(f));
      if (floored.length) {
        const ram = new Map<string, number>();
        for (const r of matching) {
          const id = parseRunnerName(r.name)!.machineId;
          if (!ram.has(id)) ram.set(id, (await this.d.store.getMachine(id))?.facts.ram_gib ?? Number.NaN);
          if (floored.every((f) => flavorAllowed(f, ram.get(id)!))) idle++;
        }
      } else {
        idle = matching.length;
      }
    }
    const out: CapacityResponse = { labels: labels!, idle };
    return json(200, out);
  }

  // ---------------------------------------------------------------- logs

  private async uploadLogs(req: Request, url: URL): Promise<Response> {
    const raw = await body(req, LIMITS.logsBody);
    const machine = await this.machineAuth(req, url, raw);
    const r = parse(raw, logsRequest);
    const now = this.d.now();
    if (machine.status !== "approved" && machine.status !== "unhealthy") stop(403, "forbidden", `machine is ${machine.status}: no logs accepted`);
    await this.rate(`logs:${machine.id}`, LIMITS.logsPerMachinePerHour);
    if (parseRunnerName(r.runner_name)?.machineId !== machine.id) stop(403, "forbidden", "a machine may upload logs only for its own runners");
    if (!(await this.d.store.jitExists(machine.id, r.runner_name))) stop(403, "forbidden", "the broker never minted this runner for this machine");
    if (await this.d.store.logExists(r.runner_name)) stop(409, "conflict", "logs for this runner are already stored");
    let gz: Bytes;
    let redactions: number;
    try {
      ({ gz, redactions } = await processLog(r.content_base64, r.sha256));
    } catch (e) {
      if (e instanceof LogTooLarge) return stop(413, "too_large", e.message);
      if (e instanceof LogRejected) return stop(400, "bad_request", e.message);
      throw e;
    }
    const key = `logs/${machine.id}/${r.runner_name}.tar.gz`;
    const expires = after(now, LOG_RETENTION_DAYS * DAY);
    // Reserve first, write second: only the upload that wins the row writes the object.
    if (!(await this.d.store.reserveLog({ runner_name: r.runner_name, machine_id: machine.id, r2_key: key, bytes: gz.byteLength, stored_at: iso(now), expires_at: iso(expires) }))) {
      stop(409, "conflict", "logs for this runner are already stored");
    }
    try {
      await this.d.logs.put(key, gz, { httpMetadata: { contentType: "application/gzip" }, customMetadata: { machine: machine.id, runner: r.runner_name } });
    } catch {
      await this.d.store.releaseLog(r.runner_name);
      return stop(502, "storage_error", "couldn't store the logs");
    }
    await this.d.store.completeLog(r.runner_name);
    await this.audit(iso(now), "logs.store", `machine:${machine.id}`, machine.id, { runner: r.runner_name, bytes: gz.byteLength, redactions });
    const out: LogsResponse = { stored: true, expires_at: iso(expires) };
    return json(201, out);
  }

  private async readLogs(req: Request, runner: string): Promise<Response> {
    const login = await this.userAuth(req, true);
    if (!isRackRunnerName(runner)) stop(404, "not_found", "no such runner");
    const row = await this.d.store.getLog(runner);
    const obj = row ? await this.d.logs.get(row.r2_key) : null;
    if (!row || !obj) stop(404, "not_found", "no logs for this runner (kept 14 days)");
    await this.audit(iso(this.d.now()), "logs.read", `user:${login}`, row!.machine_id, { runner });
    return new Response(await obj!.arrayBuffer(), {
      status: 200,
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${runner}.tar.gz"`,
        "cache-control": "no-store", "x-content-type-options": "nosniff",
      },
    });
  }

  // ---------------------------------------------------------------- scheduled

  /**
   * The 5-minute cron. Each task runs on its own, so one failure doesn't
   * skip the others; failures are audited. The watchdog runs first.
   */
  async scheduled(): Promise<{ watchdog: Verdict; errors: string[] }> {
    const errors: string[] = [];
    const now = this.d.now();
    const at = iso(now);
    const s = this.d.store;

    // 1. Watchdog.
    const previous = await this.watchdogVerdict();
    const verdict = await checkGroup(this.d.config, this.d.github, at, this.d.config.restricted_workflows ?? null);
    await s.setState("watchdog", JSON.stringify(verdict));
    await s.audit(at, verdict.ok ? "watchdog.ok" : "watchdog.drift", "watchdog", null, { problems: verdict.problems });
    if (!verdict.ok && (previous === null || previous.ok || previous.problems.join("|") !== verdict.problems.join("|"))) {
      await this.alert(`watchdog: JIT minting STOPPED: ${verdict.problems.join("; ")}`);
    } else if (verdict.ok && previous && !previous.ok) {
      await this.alert("watchdog: runner group matches config/runner-group.json again; JIT minting resumed");
    }

    const task = async (name: string, f: () => Promise<void>) => {
      try { await f(); } catch (e) {
        errors.push(name);
        await s.audit(at, "scheduled.error", "system", null, { task: name, error: e instanceof Error ? e.message.slice(0, 200) : "error" });
      }
    };

    // 2. Reconcile runners: close JIT rows whose runner is gone; delete rack
    //    runners of revoked/unknown machines, each on its own (one failure
    //    doesn't stop the rest; it's audited and retried next run).
    await task("reconcile", async () => {
      const runners = await this.d.github.listRunners();
      const byId = new Map(runners.map((r) => [r.id, r]));
      const byName = new Map(runners.map((r) => [r.name, r]));
      for (const j of await s.listOpenJit()) {
        const alive = j.runner_id !== null ? byId.has(j.runner_id) : byName.has(j.runner_name);
        if (!alive && now.getTime() - Date.parse(j.created_at) > LIMITS.reservationGraceMs) await s.closeJit(j.runner_name, "gone", at);
      }
      for (const r of runners) {
        const parsed = parseRunnerName(r.name);
        if (!parsed) continue; // never touch runners that aren't ours
        const m = await s.getMachine(parsed.machineId);
        if (m && m.status !== "revoked") continue;
        const why = m ? "machine revoked" : "unknown machine";
        try {
          await this.d.github.deleteRackRunner(r.id);
          await s.audit(at, "runner.delete", "system", parsed.machineId, { runner: r.name, why });
        } catch (e) {
          await s.audit(at, "runner.delete_failed", "system", parsed.machineId, { runner: r.name, why, error: e instanceof Error ? e.message.slice(0, 200) : "error" });
        }
      }
    });

    // 3. Housekeeping.
    await task("nonces", async () => { await s.deleteExpiredNonces(now.getTime()); });
    await task("rate-limits", async () => { await s.deleteOldRateLimits(now.getTime() - 2 * HOUR); });
    await task("enrollments", async () => { await s.deleteExpiredEnrollments(at, iso(new Date(now.getTime() - LIMITS.staleAfterMs))); });
    await task("stale-pending", async () => {
      for (const id of await s.stalePendingMachines(iso(new Date(now.getTime() - LIMITS.staleAfterMs)))) {
        if (await s.transition(id, ["pending"], "revoked", at)) await s.audit(at, "machine.expired", "system", id, { why: "pending for 7 days without approval" });
      }
    });
    await task("log-retention", async () => {
      const old = await s.expiredLogs(at);
      if (old.length) {
        await this.d.logs.delete(old.map((l) => l.r2_key));
        await s.deleteLogRows(old.map((l) => l.runner_name));
      }
    });

    // 4. Runner end-of-life (once a day per version): GitHub stops jobs for old runner versions.
    //    Per version, so a version that appears later (a machine updated) is checked on the next run.
    await task("runner-eol", async () => {
      for (const v of await s.runnerVersionsInUse()) {
        const last = await s.getState(`eol_checked_at:${v}`);
        if (last && now.getTime() - Date.parse(last) < DAY) continue;
        const d = await this.d.github.runnerDeprecation(v);
        for (const [kind, when] of [["registration", d.registration_deprecates_at], ["runtime", d.runtime_deprecates_at]] as const) {
          if (!when) continue;
          const days = (Date.parse(when) - now.getTime()) / DAY;
          if (days <= LIMITS.eolWarnDays) {
            await s.audit(at, "runner.eol", "system", null, { version: v, kind, at: when });
            await this.alert(`runner ${v}: ${kind} support ends ${when} (${Math.max(0, Math.floor(days))} days): merge the image rebuild PR`);
          }
        }
        await s.setState(`eol_checked_at:${v}`, at);
      }
    });

    return { watchdog: verdict, errors };
  }
}
