/**
 * All of the broker's state, in D1 (migrations/0001_init.sql). The only file
 * with SQL in it.
 *
 * Atomicity rules, since several requests can race:
 *   - a slot is reserved by an INSERT that the unique partial index
 *     `jit_one_open_per_slot` refuses when the slot already has an open
 *     runner (ON CONFLICT DO NOTHING, then check `changes`), and the
 *     rack-wide runner ceiling is part of that same INSERT … SELECT … WHERE
 *     (reserveSlotUnderCeiling), never a separate count;
 *   - a heartbeat's approved ↔ unhealthy flip is a CASE in its one UPDATE;
 *   - an enrollment is consumed by an UPDATE guarded on `finished = 0`;
 *   - status changes are UPDATEs guarded on the allowed previous statuses;
 *   - nonces and rate limits are single upserts.
 * Booleans are never bound (D1 and SQLite disagree on them): 0/1 integers.
 */

import type { HardwareFacts, MachineStatus, NonceStore } from "@sdrr/shared";
import type { D1Database } from "./env.ts";

export interface MachineRow {
  id: string;
  public_key: string;
  owner: string;
  facts: HardwareFacts;
  labels: string[];
  runtime: string;
  status: MachineStatus;
  enrolled_at: string;
  approved_by: string | null;
  approved_at: string | null;
  revoked_at: string | null;
  last_seen: string | null;
  health_detail: string;
  runner_version: string | null;
  owner_checked_at: string | null;
  owner_left_at: string | null;
  /** From the last heartbeat (migration 0002); null = never reported. */
  agent_version: string | null;
  agent_commit: string | null;
  rack_config_hash: string | null;
}

interface RawMachine {
  id: string; public_key: string; owner: string; facts_json: string; labels_json: string; runtime: string;
  status: MachineStatus; enrolled_at: string; approved_by: string | null; approved_at: string | null;
  revoked_at: string | null; last_seen: string | null; health_detail: string; runner_version: string | null;
  owner_checked_at: string | null; owner_left_at: string | null;
  agent_version: string | null; agent_commit: string | null; rack_config_hash: string | null;
}

function toMachine(r: RawMachine): MachineRow {
  return {
    id: r.id, public_key: r.public_key, owner: r.owner, facts: JSON.parse(r.facts_json) as HardwareFacts,
    labels: JSON.parse(r.labels_json) as string[], runtime: r.runtime, status: r.status,
    enrolled_at: r.enrolled_at, approved_by: r.approved_by, approved_at: r.approved_at, revoked_at: r.revoked_at,
    last_seen: r.last_seen, health_detail: r.health_detail, runner_version: r.runner_version,
    owner_checked_at: r.owner_checked_at, owner_left_at: r.owner_left_at,
    agent_version: r.agent_version ?? null, agent_commit: r.agent_commit ?? null, rack_config_hash: r.rack_config_hash ?? null,
  };
}

export interface EnrollmentRow {
  id: string; machine_id: string; public_key: string; facts: HardwareFacts; runtime: string;
  created_at: string; expires_at: string; finished: boolean;
}

export interface JitRow {
  runner_name: string; machine_id: string; slot: number; runner_id: number | null; created_at: string;
}

export interface LogRow { runner_name: string; machine_id: string; r2_key: string; bytes: number; stored_at: string; expires_at: string }

export interface AuditRow { id: number; at: string; event: string; actor: string; machine_id: string | null; detail: unknown }

export class Store implements NonceStore {
  private readonly db: D1Database;
  constructor(db: D1Database) { this.db = db; }

  // ---------------------------------------------------------------- nonces (NonceStore)

  /** True if the nonce was already used by this machine (a replay); records it otherwise. */
  async checkAndStore(machineId: string, nonce: string, expiresAtMs: number): Promise<boolean> {
    const r = await this.db
      .prepare("INSERT INTO nonces (machine_id, nonce, expires_at_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(machineId, nonce, expiresAtMs).run();
    return r.meta.changes === 0;
  }

  async deleteExpiredNonces(nowMs: number): Promise<number> {
    return (await this.db.prepare("DELETE FROM nonces WHERE expires_at_ms < ?").bind(nowMs).run()).meta.changes;
  }

  /** Rate-limit rows whose window ended before `beforeMs` (they'd be reset on next use anyway). */
  async deleteOldRateLimits(beforeMs: number): Promise<number> {
    return (await this.db.prepare("DELETE FROM rate_limits WHERE window_start_ms < ?").bind(beforeMs).run()).meta.changes;
  }

  // ---------------------------------------------------------------- rate limits

  /**
   * Count one hit against `key` in a fixed window. Returns false once the
   * window holds more than `limit` hits (the caller refuses the request).
   */
  async rateHit(key: string, limit: number, windowMs: number, nowMs: number): Promise<boolean> {
    const start = nowMs - (nowMs % windowMs);
    const row = await this.db.prepare(
      `INSERT INTO rate_limits (key, window_start_ms, count) VALUES (?1, ?2, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start_ms = ?2 THEN rate_limits.count + 1 ELSE 1 END,
         window_start_ms = ?2
       RETURNING count`,
    ).bind(key, start).first<{ count: number }>();
    return (row?.count ?? Number.POSITIVE_INFINITY) <= limit;
  }

  // ---------------------------------------------------------------- state

  async getState(key: string): Promise<string | null> {
    return (await this.db.prepare("SELECT value FROM state WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .bind(key, value).run();
  }

  // ---------------------------------------------------------------- audit

  async audit(at: string, event: string, actor: string, machineId: string | null, detail: Record<string, unknown> = {}): Promise<void> {
    await this.db.prepare("INSERT INTO audit (at, event, actor, machine_id, detail_json) VALUES (?, ?, ?, ?, ?)")
      .bind(at, event, actor, machineId, JSON.stringify(detail)).run();
  }

  async auditLog(limit = 1000): Promise<AuditRow[]> {
    const r = await this.db.prepare("SELECT id, at, event, actor, machine_id, detail_json FROM audit ORDER BY id LIMIT ?")
      .bind(limit).all<{ id: number; at: string; event: string; actor: string; machine_id: string | null; detail_json: string }>();
    return r.results.map((x) => ({ id: x.id, at: x.at, event: x.event, actor: x.actor, machine_id: x.machine_id, detail: JSON.parse(x.detail_json) }));
  }

  // ---------------------------------------------------------------- enrollments

  async createEnrollment(e: Omit<EnrollmentRow, "finished">): Promise<void> {
    await this.db.prepare(
      "INSERT INTO enrollments (id, machine_id, public_key, facts_json, runtime, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(e.id, e.machine_id, e.public_key, JSON.stringify(e.facts), e.runtime, e.created_at, e.expires_at).run();
  }

  async getEnrollment(id: string): Promise<EnrollmentRow | null> {
    const r = await this.db.prepare("SELECT * FROM enrollments WHERE id = ?").bind(id).first<{
      id: string; machine_id: string; public_key: string; facts_json: string; runtime: string;
      created_at: string; expires_at: string; finished: number;
    }>();
    if (!r) return null;
    return { ...r, facts: JSON.parse(r.facts_json) as HardwareFacts, finished: r.finished === 1 };
  }

  /** Marks the enrollment used. False if it was already used (or doesn't exist). */
  async consumeEnrollment(id: string): Promise<boolean> {
    return (await this.db.prepare("UPDATE enrollments SET finished = 1 WHERE id = ? AND finished = 0").bind(id).run()).meta.changes === 1;
  }

  async countOpenEnrollments(nowIso: string): Promise<number> {
    return (await this.db.prepare("SELECT count(*) AS n FROM enrollments WHERE finished = 0 AND expires_at > ?")
      .bind(nowIso).first<{ n: number }>())?.n ?? 0;
  }

  /** Unfinished enrollments past their expiry, and any enrollment record older than `oldIso`. */
  async deleteExpiredEnrollments(nowIso: string, oldIso: string = nowIso): Promise<number> {
    return (await this.db.prepare("DELETE FROM enrollments WHERE (finished = 0 AND expires_at < ?) OR created_at < ?")
      .bind(nowIso, oldIso).run()).meta.changes;
  }

  /** Machines still pending since before `beforeIso`: nobody approved them. */
  async stalePendingMachines(beforeIso: string): Promise<string[]> {
    return (await this.db.prepare("SELECT id FROM machines WHERE status = 'pending' AND enrolled_at < ? ORDER BY enrolled_at LIMIT 500")
      .bind(beforeIso).all<{ id: string }>()).results.map((r) => r.id);
  }

  // ---------------------------------------------------------------- machines

  async insertMachine(m: { id: string; public_key: string; owner: string; facts: HardwareFacts; labels: string[]; runtime: string; enrolled_at: string }): Promise<void> {
    await this.db.prepare(
      "INSERT INTO machines (id, public_key, owner, facts_json, labels_json, runtime, status, enrolled_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
    ).bind(m.id, m.public_key, m.owner, JSON.stringify(m.facts), JSON.stringify(m.labels), m.runtime, m.enrolled_at).run();
  }

  async getMachine(id: string): Promise<MachineRow | null> {
    const r = await this.db.prepare("SELECT * FROM machines WHERE id = ?").bind(id).first<RawMachine>();
    return r ? toMachine(r) : null;
  }

  async publicKeyInUse(publicKey: string): Promise<boolean> {
    const m = await this.db.prepare("SELECT 1 AS x FROM machines WHERE public_key = ?").bind(publicKey).first();
    const e = await this.db.prepare("SELECT 1 AS x FROM enrollments WHERE public_key = ? AND finished = 0").bind(publicKey).first();
    return m !== null || e !== null;
  }

  /** The key that may sign for this machine: none once revoked (every signed call then fails). */
  async publicKeyFor(id: string): Promise<string | null> {
    const r = await this.db.prepare("SELECT public_key FROM machines WHERE id = ? AND status != 'revoked'")
      .bind(id).first<{ public_key: string }>();
    return r?.public_key ?? null;
  }

  async listMachines(): Promise<MachineRow[]> {
    return (await this.db.prepare("SELECT * FROM machines ORDER BY enrolled_at, id").all<RawMachine>()).results.map(toMachine);
  }

  async countByStatus(status: MachineStatus): Promise<number> {
    return (await this.db.prepare("SELECT count(*) AS n FROM machines WHERE status = ?").bind(status).first<{ n: number }>())?.n ?? 0;
  }

  /** Status change guarded on the allowed previous statuses. False if the machine wasn't in one of them. */
  async transition(id: string, from: MachineStatus[], to: MachineStatus, at: string, by: string | null = null): Promise<boolean> {
    const marks = from.map(() => "?").join(", ");
    const extra = to === "approved" && from.includes("pending") ? ", approved_by = COALESCE(approved_by, ?), approved_at = COALESCE(approved_at, ?)"
      : to === "revoked" ? ", revoked_at = ?" : "";
    const params: Array<string | null> = [to];
    if (extra.includes("approved_by")) params.push(by, at);
    if (extra.includes("revoked_at")) params.push(at);
    const sql = `UPDATE machines SET status = ?${extra} WHERE id = ? AND status IN (${marks})`;
    return (await this.db.prepare(sql).bind(...params, id, ...from).run()).meta.changes === 1;
  }

  /**
   * A heartbeat in ONE statement (#40 P2): the reported values, the facts
   * and labels only when they changed (`derived` null: left as they are),
   * and the approved ↔ unhealthy flip, returning the status after it.
   * The versions are written every time, null included: an agent that
   * stops reporting them (downgraded to one from before the check) becomes
   * outdated again instead of keeping its old answer.
   *
   * The flip is decided in SQL from the row's current status, so it can't
   * act on a stale read: only approved → unhealthy (not healthy) and
   * unhealthy → approved (healthy, and the owner never left). pending and
   * revoked are never changed here.
   */
  async heartbeatUpdate(id: string, at: string, detail: string, runnerVersion: string,
    derived: { facts: HardwareFacts; labels: string[] } | null,
    versions: { agent_version: string | null; agent_commit: string | null; rack_config_hash: string | null },
    healthy: boolean): Promise<MachineStatus | null> {
    const r = await this.db.prepare(
      `UPDATE machines SET last_seen = ?1, health_detail = ?2, runner_version = ?3,
         agent_version = ?4, agent_commit = ?5, rack_config_hash = ?6,
         facts_json = COALESCE(?7, facts_json), labels_json = COALESCE(?8, labels_json),
         status = CASE
           WHEN ?9 = 1 AND status = 'unhealthy' AND owner_left_at IS NULL THEN 'approved'
           WHEN ?9 = 0 AND status = 'approved' THEN 'unhealthy'
           ELSE status END
       WHERE id = ?10 RETURNING status`,
    ).bind(at, detail, runnerVersion, versions.agent_version, versions.agent_commit, versions.rack_config_hash,
      derived ? JSON.stringify(derived.facts) : null, derived ? JSON.stringify(derived.labels) : null, healthy ? 1 : 0, id,
    ).first<{ status: MachineStatus }>();
    return r?.status ?? null;
  }

  async markOwnerChecked(id: string, at: string): Promise<void> {
    await this.db.prepare("UPDATE machines SET owner_checked_at = ? WHERE id = ?").bind(at, id).run();
  }

  /** The owner left the org: permanent for this machine (re-enroll to come back). */
  async markOwnerLeft(id: string, at: string): Promise<void> {
    await this.db.prepare("UPDATE machines SET owner_left_at = COALESCE(owner_left_at, ?), owner_checked_at = ? WHERE id = ?").bind(at, at, id).run();
  }

  async touch(id: string, at: string): Promise<void> {
    await this.db.prepare("UPDATE machines SET last_seen = ? WHERE id = ?").bind(at, id).run();
  }

  /** Next runner number for a machine (atomic increment). */
  async nextRunnerN(id: string): Promise<number> {
    const r = await this.db.prepare("UPDATE machines SET next_runner_n = next_runner_n + 1 WHERE id = ? RETURNING next_runner_n - 1 AS n")
      .bind(id).first<{ n: number }>();
    if (!r) throw new Error("machine vanished");
    return r.n;
  }

  async runnerVersionsInUse(): Promise<string[]> {
    const r = await this.db.prepare(
      "SELECT DISTINCT runner_version AS v FROM machines WHERE runner_version IS NOT NULL AND status IN ('approved', 'unhealthy') ORDER BY v",
    ).all<{ v: string }>();
    return r.results.map((x) => x.v);
  }

  // ---------------------------------------------------------------- JIT runners

  /** Reserve a slot. False if that machine slot already has an open runner. */
  async reserveSlot(runnerName: string, machineId: string, slot: number, at: string): Promise<boolean> {
    const r = await this.db.prepare(
      "INSERT INTO jit (runner_name, machine_id, slot, created_at, state) VALUES (?, ?, ?, ?, 'open') ON CONFLICT DO NOTHING",
    ).bind(runnerName, machineId, slot, at).run();
    return r.meta.changes === 1;
  }

  /**
   * Reserve a slot under the rack-wide runner ceiling in ONE statement
   * (#40 B5): the count and the insert can't be split by a concurrent
   * request (SQLite, and so D1, runs a statement atomically), so the rack
   * never holds more than `max` open runners. "busy": that machine slot
   * already has an open runner (the unique partial index); "full": the
   * ceiling is reached.
   */
  async reserveSlotUnderCeiling(runnerName: string, machineId: string, slot: number, at: string, max: number): Promise<"reserved" | "busy" | "full"> {
    const r = await this.db.prepare(
      `INSERT INTO jit (runner_name, machine_id, slot, created_at, state)
       SELECT ?1, ?2, ?3, ?4, 'open' WHERE (SELECT count(*) FROM jit WHERE state = 'open') < ?5
       ON CONFLICT DO NOTHING`,
    ).bind(runnerName, machineId, slot, at, max).run();
    if (r.meta.changes === 1) return "reserved";
    // Nothing inserted: say why (only the error code depends on this read).
    return (await this.openJitFor(machineId, slot)) ? "busy" : "full";
  }

  /** Closed JIT rows older than `beforeIso`, at most `limit` per call (#40 B5: the table is pruned). */
  async pruneClosedJit(beforeIso: string, limit = 1000): Promise<number> {
    return (await this.db.prepare(
      "DELETE FROM jit WHERE rowid IN (SELECT rowid FROM jit WHERE state = 'closed' AND closed_at < ? LIMIT ?)",
    ).bind(beforeIso, limit).run()).meta.changes;
  }

  async setRunnerId(runnerName: string, runnerId: number): Promise<void> {
    await this.db.prepare("UPDATE jit SET runner_id = ? WHERE runner_name = ?").bind(runnerId, runnerName).run();
  }

  /** Drop a reservation whose GitHub call failed (nothing was created). */
  async dropReservation(runnerName: string): Promise<void> {
    await this.db.prepare("DELETE FROM jit WHERE runner_name = ? AND runner_id IS NULL").bind(runnerName).run();
  }

  async closeJit(runnerName: string, reason: string, at: string): Promise<void> {
    await this.db.prepare("UPDATE jit SET state = 'closed', closed_at = ?, close_reason = ? WHERE runner_name = ? AND state = 'open'")
      .bind(at, reason, runnerName).run();
  }

  async openJitFor(machineId: string, slot: number): Promise<JitRow | null> {
    return await this.db.prepare("SELECT runner_name, machine_id, slot, runner_id, created_at FROM jit WHERE machine_id = ? AND slot = ? AND state = 'open'")
      .bind(machineId, slot).first<JitRow>();
  }

  async listOpenJit(machineId?: string): Promise<JitRow[]> {
    const sql = "SELECT runner_name, machine_id, slot, runner_id, created_at FROM jit WHERE state = 'open'" + (machineId ? " AND machine_id = ?" : "") + " ORDER BY created_at";
    const st = this.db.prepare(sql);
    return (await (machineId ? st.bind(machineId) : st).all<JitRow>()).results;
  }

  async countOpenJit(): Promise<number> {
    return (await this.db.prepare("SELECT count(*) AS n FROM jit WHERE state = 'open'").first<{ n: number }>())?.n ?? 0;
  }

  /** Did the broker ever mint this runner for this machine (open or closed)? */
  async jitExists(machineId: string, runnerName: string): Promise<boolean> {
    return (await this.db.prepare("SELECT 1 AS x FROM jit WHERE machine_id = ? AND runner_name = ? AND runner_id IS NOT NULL")
      .bind(machineId, runnerName).first()) !== null;
  }

  async jitsInWindow(machineId: string, sinceIso: string): Promise<number> {
    return (await this.db.prepare("SELECT count(*) AS n FROM jit WHERE machine_id = ? AND created_at >= ?")
      .bind(machineId, sinceIso).first<{ n: number }>())?.n ?? 0;
  }

  // ---------------------------------------------------------------- logs

  /**
   * Reserve the log slot for a runner BEFORE writing R2. False if another
   * upload already reserved it: only the reservation holder writes the object.
   */
  async reserveLog(l: LogRow): Promise<boolean> {
    const r = await this.db.prepare(
      "INSERT INTO logs (runner_name, machine_id, r2_key, bytes, stored_at, expires_at, complete) VALUES (?, ?, ?, ?, ?, ?, 0) ON CONFLICT DO NOTHING",
    ).bind(l.runner_name, l.machine_id, l.r2_key, l.bytes, l.stored_at, l.expires_at).run();
    return r.meta.changes === 1;
  }

  /**
   * Mark a reservation complete. With `r2Key`, only the reservation that
   * holds that key: false if it was taken over (stale) by another upload.
   */
  async completeLog(runnerName: string, r2Key?: string): Promise<boolean> {
    const st = r2Key
      ? this.db.prepare("UPDATE logs SET complete = 1 WHERE runner_name = ? AND r2_key = ? AND complete = 0").bind(runnerName, r2Key)
      : this.db.prepare("UPDATE logs SET complete = 1 WHERE runner_name = ?").bind(runnerName);
    return (await st.run()).meta.changes === 1;
  }

  /** Release a reservation whose R2 write failed (with `r2Key`: only that reservation, never one that took it over). */
  async releaseLog(runnerName: string, r2Key?: string): Promise<void> {
    const st = r2Key
      ? this.db.prepare("DELETE FROM logs WHERE runner_name = ? AND r2_key = ? AND complete = 0").bind(runnerName, r2Key)
      : this.db.prepare("DELETE FROM logs WHERE runner_name = ? AND complete = 0").bind(runnerName);
    await st.run();
  }

  /**
   * Reservations that never completed (the Worker died between the
   * reservation and the R2 write), reserved before `beforeIso`: dropped,
   * so the runner's logs can be uploaded again instead of answering 409
   * for the whole 14-day retention (#40 B5). `runnerName`: only that one.
   * A complete row is never touched.
   */
  async releaseStaleLogs(beforeIso: string, runnerName?: string): Promise<number> {
    const sql = "DELETE FROM logs WHERE complete = 0 AND stored_at < ?" + (runnerName ? " AND runner_name = ?" : "");
    const st = this.db.prepare(sql);
    return (await (runnerName ? st.bind(beforeIso, runnerName) : st.bind(beforeIso)).run()).meta.changes;
  }

  /** Test/admin helper: a complete log row in one step. */
  async insertLog(l: LogRow): Promise<boolean> {
    if (!(await this.reserveLog(l))) return false;
    await this.completeLog(l.runner_name);
    return true;
  }

  /** A stored (complete) log, or null. */
  async getLog(runnerName: string): Promise<LogRow | null> {
    return await this.db.prepare("SELECT runner_name, machine_id, r2_key, bytes, stored_at, expires_at FROM logs WHERE runner_name = ? AND complete = 1")
      .bind(runnerName).first<LogRow>();
  }

  /** Any row (complete or reserved) for this runner. */
  async logExists(runnerName: string): Promise<boolean> {
    return (await this.db.prepare("SELECT 1 AS x FROM logs WHERE runner_name = ?").bind(runnerName).first()) !== null;
  }

  async expiredLogs(nowIso: string, limit = 500): Promise<LogRow[]> {
    return (await this.db.prepare("SELECT runner_name, machine_id, r2_key, bytes, stored_at, expires_at FROM logs WHERE expires_at < ? LIMIT ?")
      .bind(nowIso, limit).all<LogRow>()).results;
  }

  async deleteLogRows(names: string[]): Promise<void> {
    if (!names.length) return;
    await this.db.batch(names.map((n) => this.db.prepare("DELETE FROM logs WHERE runner_name = ?").bind(n)));
  }
}
