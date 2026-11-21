/**
 * The sdrr-agent service: one loop per slot plus three background tasks.
 *
 *   slots       runOneJob forever: done (or an idle runner recycled) ->
 *               straight to the next warm runner; paused -> poll; waiting
 *               (an image still pulling, a quota round) -> short poll, not a
 *               problem; refused after a mint, or slot_out_of_range -> that
 *               slot holds (sticky, `refusals`); unhealthy / broker errors
 *               -> exponential backoff (30 s .. 10 min, jittered for broker
 *               errors), status file updated each time. A /jit refused with
 *               unauthorized/forbidden stops every slot (brokerErrorAction).
 *               How many slots run is slotsFor() from the shared contract,
 *               the same function the broker checks /jit against (main.ts)
 *   heartbeat   every minute: health and isolation to the broker. Its answer
 *               can HOLD the machine (not approved, revoked, or the group
 *               watchdog paused JIT minting): then no slot asks for a job.
 *               It reports the agent version, commit and rack config hash
 *               (one rack configuration): a /jit answered `outdated`
 *               holds the slot (OUTDATED_POLL_MS) and the status file says
 *               "run ./setup.sh update"
 *   logs        every minute: hand each spooled _diag entry (by name) to the
 *               net process to upload, delete it once stored
 *   images      every 10 minutes: background pulls of wanted image digests
 *               (start-up awaits one round before its first preflight)
 *   mirrors     every 10 minutes: the quota watchdog for mirrors without
 *               their own size limit (mirrors.ts): purge when over, stop
 *               when it can't measure
 *
 * At start-up, leftovers of an earlier run are swept; on SIGINT/SIGTERM/
 * SIGHUP everything live is removed before exit (registry.ts). No slot
 * starts until that sweep succeeded: if the engine can't be listed, or a
 * leftover can't be removed, the machine stays unhealthy and retries.
 *
 * An unexpected exception inside a slot (S3) is caught and becomes an
 * "unhealthy" outcome with the reason: the slot backs off and tries again,
 * the status file and heartbeat say why, and runOneJob has already removed
 * whatever it started. We catch rather than exit: a crash-looping service
 * (systemd Restart=always) would hide the reason behind restarts, while the
 * agent can always reach the same safe state itself (no container, no job).
 */

import {
  BROKER_ERROR_CODES, OUTDATED_FIX, isRetryableBrokerError, looksLikeSecret, mayRequestJit, type AgentVersions, type BrokerErrorCode, type HeartbeatRequest,
  type HeartbeatResponse, type MachineStatus,
} from "@sdrr/shared";
import { printable } from "@sdrr/isolation";
import { preflight, runOneJob, type JobConfig, type JobDeps, type JobOutcome, type PreflightResult } from "./job.ts";
import { QUOTA_POLL_MS, type QuotaOutcome } from "./mirrors.ts";
import { WITHHELD, safeProblem } from "./redact.ts";
import { cleanupAll, sweepLeftovers } from "./registry.ts";
import { uploadSpool, type EntryUploader } from "./spool.ts";
import type { SlotState, Status } from "./state.ts";

export interface AgentDeps extends JobDeps {
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse>;
  /** Upload one spool entry by file name (main.ts: the net process, over the agent socket). */
  uploadEntry: EntryUploader;
  writeStatus(s: Status): void;
  sleep(ms: number): Promise<void>;
  /** [0, 1): back-off jitter. Default Math.random. */
  random?: () => number;
  /** The mirror quota watchdog (mirrors.ts MirrorManager). */
  mirrors: { checkQuotas(): Promise<QuotaOutcome[]> };
}

export interface AgentOptions {
  machineId: string;
  slots: number;
  runnerVersion: string;
  /** What this machine runs (version.ts): reported in every heartbeat and in the status file. */
  versions: AgentVersions;
  config: JobConfig;
}

export const BACKOFF_MIN_MS = 30_000;
export const BACKOFF_MAX_MS = 600_000;
export const PAUSED_POLL_MS = 30_000;
/**
 * How long a slot waits after /jit answered `outdated`. Long: nothing
 * changes until this machine updates (which restarts the agent) or the
 * broker redeploys from a newer main (then the next ask succeeds).
 */
export const OUTDATED_POLL_MS = 300_000;
/**
 * How often a slot looks again while preflight is waiting for something on
 * its way (the base image being pulled, a mirror quota round): short, and
 * no backoff, because nothing is wrong (#40 B3, B4).
 */
export const WAITING_POLL_MS = 15_000;
/**
 * A slot refused after its JIT config was minted (labels this machine can't
 * serve, an image that isn't ready; never a failed isolation check such as the
 * container args checker, which is unhealthy) or
 * answered `slot_out_of_range` checks every REFUSED_POLL_MS whether
 * something relevant changed (an image became ready: readyFlavors differ),
 * and otherwise asks again only after REFUSED_RETRY_MS (#40 B2). A restart
 * (./setup.sh update, a config change, re-enroll) clears every refusal.
 */
export const REFUSED_POLL_MS = 30_000;
export const REFUSED_RETRY_MS = 6 * 3_600_000;
/**
 * The broker's answer when a slot is beyond the machine's slot count as the
 * broker counts it (RAM recorded at enrollment; the agent counts live RAM).
 * A shared broker error code (packages/shared ERROR_HTTP_STATUS, HTTP 409,
 * #42): typed as BrokerErrorCode, so a rename there fails the typecheck here.
 */
export const SLOT_OUT_OF_RANGE: BrokerErrorCode = "slot_out_of_range";
/** The hold before the broker has answered any heartbeat. */
export const FIRST_HEARTBEAT = "waiting for the first heartbeat";

/** Next backoff: doubles from BACKOFF_MIN up to BACKOFF_MAX. */
export function nextBackoff(prev: number): number {
  return prev <= 0 ? BACKOFF_MIN_MS : Math.min(BACKOFF_MAX_MS, prev * 2);
}

/**
 * A wait with "equal jitter": between half and all of `ms`. Slots (and
 * machines) that failed together don't all come back at the same instant.
 */
export function jittered(ms: number, random: () => number): number {
  const r = Math.min(1, Math.max(0, random()));
  return Math.round(ms / 2 + (ms / 2) * r);
}

/**
 * What a failed /jit means for this machine, decided by the shared contract
 * (isRetryableBrokerError), never by local lists:
 *   retry    the broker or GitHub is busy or down (slot_busy, rack_paused,
 *            rack_full, rate_limited, github_error, storage_error, internal),
 *            or no HTTP answer at all, or a non-JSON 5xx/429 from the edge:
 *            back off with jitter; the machine stays healthy
 *   refused  unauthorized / forbidden: the broker won't give this machine
 *            jobs (not approved, revoked, owner left the org). Stop asking
 *            and report it, until the broker's status for us changes
 *   outdated this machine's rack config or agent isn't the rack's: no job
 *            for this slot; hold (OUTDATED_POLL_MS) and show the fix
 *            (./setup.sh update). The machine itself is fine, so it isn't
 *            reported unhealthy
 *   slot     slot_out_of_range: the broker counts fewer slots for this
 *            machine than the agent runs. Sticky for THIS slot (#40 B2):
 *            asking again changes nothing until a restart or re-enroll
 *   fault    anything else (bad_request, not_configured, a malformed answer):
 *            a real problem: back off and report the machine unhealthy
 */
export type BrokerErrorAction = "retry" | "refused" | "outdated" | "slot" | "fault";

export function brokerErrorAction(code: string | null, status: number | null): BrokerErrorAction {
  if (code === null) return "retry";
  if (code === SLOT_OUT_OF_RANGE) return "slot";
  if (code === "unauthorized" || code === "forbidden") return "refused";
  if (code === "outdated") return "outdated";
  if ((BROKER_ERROR_CODES as readonly string[]).includes(code)) return isRetryableBrokerError(code as BrokerErrorCode) ? "retry" : "fault";
  // Client-side codes (bad_json, http_error, ...): an edge 5xx/429 page is an upstream error.
  return status !== null && (status >= 500 || status === 429) ? "retry" : "fault";
}

/** How long a slot waits after an outcome before trying again (and its backoff state). */
export function afterOutcome(o: JobOutcome, backoff: number, random: () => number = Math.random): { waitMs: number; backoff: number; state: SlotState } {
  switch (o.kind) {
    case "done": return { waitMs: 0, backoff: 0, state: "cleaning" };
    case "paused": return { waitMs: PAUSED_POLL_MS, backoff: 0, state: "paused" };
    case "waiting": return { waitMs: WAITING_POLL_MS, backoff: 0, state: "paused" };
    case "unhealthy": { const b = nextBackoff(backoff); return { waitMs: b, backoff: b, state: "unhealthy" }; }
    // Sticky (B2): the slot holds; slotOnce decides when it may ask again.
    case "refused": return { waitMs: REFUSED_POLL_MS, backoff: 0, state: "paused" };
    case "broker_error": {
      const action = brokerErrorAction(o.code, o.status);
      if (action === "refused") return { waitMs: PAUSED_POLL_MS, backoff: 0, state: "paused" };
      if (action === "slot") return { waitMs: REFUSED_POLL_MS, backoff: 0, state: "paused" };
      if (action === "outdated") return { waitMs: OUTDATED_POLL_MS, backoff: 0, state: "paused" };
      const b = nextBackoff(backoff);
      return { waitMs: jittered(b, random), backoff: b, state: action === "retry" ? "backoff" : "unhealthy" };
    }
  }
}

export class Agent {
  readonly d: AgentDeps;
  readonly o: AgentOptions;
  stopped = false;
  /** Set from the last heartbeat answer: the broker says don't take jobs. */
  brokerHold: string | null = FIRST_HEARTBEAT;
  lastProblems: string[] = [];
  isolation: "ok" | "failed" | "unknown" = "unknown";
  brokerStatus: MachineStatus | null = null;
  readonly slots: Status["slots"];

  constructor(d: AgentDeps, o: AgentOptions) {
    this.d = d;
    this.o = o;
    this.slots = Array.from({ length: o.slots }, (_, slot) => ({ slot, state: "starting" as SlotState, runner_name: null, since: new Date(d.now()).toISOString() }));
  }

  /**
   * Set when /jit answered unauthorized/forbidden: no slot asks for a job
   * until a heartbeat shows the broker's status for this machine changed
   * from `status` (approved again, re-enrolled ...) or the agent restarts.
   * Kept apart from lastProblems, which another slot's outcome may reset.
   */
  brokerRefusal: { reason: string; status: string | null } | null = null;
  /** Mirrors the quota watchdog had to stop (mirror name -> why). Jobs use the public registries meanwhile. */
  readonly mirrorNotes = new Map<string, string>();
  /**
   * Set when /jit answered `outdated`: the broker's reason and the fix.
   * A notice, not a health problem (like brokerRefusal); cleared by the next
   * /jit that isn't answered `outdated`.
   */
  outdated: string | null = null;
  /**
   * Sticky per-slot refusals (#40 B2): after a JIT config was minted the
   * agent refused to start the runner (labels for another RAM tier or a
   * flavor this machine can't take, an image not ready; a failing isolation
   * check is never one of these), or /jit answered slot_out_of_range. Asking again would
   * change nothing and mint (and waste) another GitHub runner each time, so
   * the slot holds until something relevant changes: `flavors` (the ready
   * images when it was refused) differ, REFUSED_RETRY_MS passed, or the
   * agent restarts (an update, a config change, re-enroll). A notice, not a
   * health problem, like `outdated`: counting it would mark the machine
   * unhealthy at the broker (an admin alert), the broker would then refuse
   * /jit for THAT, the refusal would clear lastProblems, and the machine
   * would flap healthy/unhealthy with an alert and a wasted runner every
   * minute or two, which is exactly the loop this replaces.
   */
  readonly refusals = new Map<number, { reason: string; flavors: string; at: number }>();
  /** Set while preflight waits for something on its way (an image pull, a quota round); a notice, not a problem. */
  waitingFor: string | null = null;

  /**
   * Everything to report (status file, heartbeat detail): the machine's own
   * problems, then notices that are NOT about its health: a standing broker
   * refusal, sticky slot refusals, what preflight waits for, and stopped
   * mirrors. Only lastProblems decide `healthy`: if a refusal counted, the
   * broker would mark the machine unhealthy, refuse /jit for that, and the
   * two would hold each other up forever.
   */
  problems(): string[] {
    const refused = [...this.refusals].sort(([a], [b]) => a - b).map(([slot, r]) => `REFUSED (slot ${slot}, no jobs until it changes): ${r.reason}`);
    return [
      ...this.lastProblems, ...(this.brokerRefusal ? [this.brokerRefusal.reason] : []), ...(this.outdated ? [this.outdated] : []),
      ...refused, ...(this.waitingFor ? [`waiting: ${this.waitingFor}`] : []), ...this.mirrorNotes.values(),
    ];
  }

  /** What a refusal depends on that may change while the agent runs: the images ready here. */
  private readyKey(): string {
    return [...this.d.images.readyFlavors()].sort().join(",");
  }

  status(): Status {
    const problems = this.problems();
    return {
      schema: 1, updated_at: new Date(this.d.now()).toISOString(), machine_id: this.o.machineId,
      health: this.lastProblems.length ? "unhealthy" : this.isolation === "ok" ? "healthy" : "starting",
      isolation: this.isolation, problems: problems.map((p) => printable(p, 300)),
      paused: this.d.isPaused() || this.brokerHold !== null || this.brokerRefusal !== null || this.outdated !== null
        || (this.slots.length > 0 && this.refusals.size === this.slots.length), broker_status: this.brokerStatus,
      runtime: this.o.config.runtime, flavors: this.d.images.readyFlavors(), slots: this.slots, versions: this.o.versions,
    };
  }

  private setSlot(slot: number, state: SlotState, runner: string | null = null): void {
    const s = this.slots[slot]!;
    s.state = state;
    s.runner_name = runner;
    s.since = new Date(this.d.now()).toISOString();
    try { this.d.writeStatus(this.status()); } catch { /* status is best effort */ }
  }

  /**
   * The heartbeat's `detail`: the problems, each redacted and checked like
   * the status file's (safeProblem), joined and capped at 500 characters.
   * The broker stores it: a line that still looks like a credential is
   * replaced, and if the joined text somehow still does, all of it is.
   */
  heartbeatDetail(): string {
    const detail = printable(this.problems().map((p) => safeProblem(p)).join("; "), 500);
    return looksLikeSecret(detail) ? WITHHELD : detail;
  }

  /** One heartbeat; updates the broker hold. Returns the answer, or null when the broker is unreachable. */
  async heartbeatOnce(): Promise<HeartbeatResponse | null> {
    // Nothing checked yet and nothing wrong: there's no true answer to send (see startup()).
    if (this.isolation === "unknown" && this.lastProblems.length === 0) return null;
    try {
      const r = await this.d.heartbeat({
        healthy: this.lastProblems.length === 0 && this.isolation === "ok",
        isolation: this.isolation === "ok" ? "ok" : "failed",
        detail: this.heartbeatDetail(),
        runner_version: this.o.runnerVersion,
        flavors: this.d.images.readyFlavors(),
        // One rack configuration: the broker compares these with config/rack.json before any /jit.
        agent_version: this.o.versions.agent, agent_commit: this.o.versions.commit, rack_config_hash: this.o.versions.rack_config_hash,
      });
      this.brokerStatus = r.status;
      // A refusal stands until the broker's view of this machine changes.
      if (this.brokerRefusal && r.status !== this.brokerRefusal.status) {
        this.d.log(`broker status is now ${r.status}: asking for jobs again`);
        this.brokerRefusal = null;
      }
      this.brokerHold = !mayRequestJit(r.status) && r.status !== "unhealthy" ? `broker status: ${r.status}`
        : r.paused_by_watchdog ? "the broker's runner-group watchdog paused JIT minting" : null;
      // "unhealthy" at the broker is our own report: keep trying to get healthy.
      return r;
    } catch (e) {
      this.d.log(`heartbeat failed: ${printable(String((e as Error).message ?? e), 200)}`);
      return null;
    }
  }

  /** One slot iteration: respects the broker hold, runs one job, records the outcome. */
  async slotOnce(slot: number, backoff: number): Promise<{ waitMs: number; backoff: number; outcome: JobOutcome }> {
    // B3: start-up's preflight was still waiting (an image pull), so no
    // heartbeat could carry a real result yet and the first-heartbeat hold
    // stands. Re-check (never a /jit) until it can: then the heartbeat goes
    // out, and the broker's answer decides the hold as usual.
    if (this.brokerHold === FIRST_HEARTBEAT && this.waitingFor !== null && !this.brokerRefusal) {
      this.setSlot(slot, "checking");
      await this.preflightOnce();
      if (this.waitingFor === null) await this.heartbeatOnce();
      this.setSlot(slot, "paused");
      return this.waitingFor !== null
        ? { waitMs: WAITING_POLL_MS, backoff: 0, outcome: { kind: "waiting", reason: this.waitingFor } }
        : { waitMs: 0, backoff: 0, outcome: { kind: "paused" } };
    }
    if (this.brokerHold || this.brokerRefusal) {
      this.setSlot(slot, "paused");
      return { waitMs: PAUSED_POLL_MS, backoff: 0, outcome: { kind: "paused" } };
    }
    // B2: a sticky refusal holds this slot until something relevant changed.
    const refusal = this.refusals.get(slot);
    if (refusal) {
      const changed = refusal.flavors !== this.readyKey() ? "the images ready here changed"
        : this.d.now() - refusal.at >= REFUSED_RETRY_MS ? `${Math.round(REFUSED_RETRY_MS / 3_600_000)} h passed` : null;
      if (changed === null) {
        this.setSlot(slot, "paused");
        return { waitMs: REFUSED_POLL_MS, backoff: 0, outcome: { kind: "paused" } };
      }
      this.refusals.delete(slot);
      this.d.log(`slot ${slot}: asking for a job again (${changed}) after: ${printable(refusal.reason, 300)}`);
    }
    this.setSlot(slot, "checking");
    let outcome: JobOutcome;
    try {
      outcome = await runOneJob(this.d, this.o.config, slot);
    } catch (e) {
      outcome = { kind: "unhealthy", problems: [`internal error: ${printable(String((e as Error).message ?? e), 300)}`] };
    }
    if (outcome.kind !== "waiting") this.waitingFor = null;
    if (outcome.kind === "unhealthy") {
      this.lastProblems = outcome.problems;
      this.isolation = outcome.problems.some((p) => p.startsWith("rules:") || p.startsWith("self-test:")) ? "failed" : this.isolation;
      this.d.log(`slot ${slot}: not taking jobs: ${printable(outcome.problems.join("; "), 500)}`);
    } else if (outcome.kind === "refused") {
      // Preflight passed (the machine is fine); this slot holds (sticky, see `refusals`).
      this.lastProblems = [];
      this.isolation = "ok";
      this.refuseSlot(slot, outcome.problems.join("; "));
    } else if (outcome.kind === "waiting") {
      // Not a problem and not an isolation result (B3). Nothing was checked
      // this round either, so earlier problems and the isolation result stand
      // until a full preflight passes (#40 review).
      if (this.waitingFor !== outcome.reason) this.d.log(`slot ${slot}: waiting: ${outcome.reason}`);
      this.waitingFor = outcome.reason;
    } else if (outcome.kind === "done") {
      this.lastProblems = [];
      this.outdated = null;
      this.isolation = "ok";
      this.d.log(`slot ${slot}: ${outcome.runner} ${outcome.exit === "idle" ? "got no job within the idle cap: recycled" : `finished (exit ${outcome.exit}${outcome.disk ? ", stopped for disk" : ""})`}`);
    } else if (outcome.kind === "broker_error") {
      this.isolation = "ok"; // preflight passed before the broker call
      const action = brokerErrorAction(outcome.code, outcome.status);
      if (action !== "outdated") this.outdated = null;
      if (action === "slot") {
        this.lastProblems = [];
        this.refuseSlot(slot, `the broker counts fewer slots for this machine than it runs (${printable(outcome.error, 200)}): its RAM changed since enrollment; re-enroll it (./setup.sh remove, then ./setup.sh)`);
      } else if (action === "outdated") {
        // Not this machine's health: it's on another rack config or an older agent.
        // Short, fix first: problem lines are cut to their last 300 characters.
        this.outdated = `OUTDATED (no jobs until updated: ${OUTDATED_FIX}): ${printable(outcome.error, 200)}`;
        this.lastProblems = [];
        this.d.log(`slot ${slot}: ${this.outdated}`);
      } else if (action === "refused") {
        // Stop asking: every slot sees this before its next /jit.
        this.brokerRefusal = { reason: `the broker refused this machine (${outcome.code}): ${outcome.error}; no jobs until its status changes or the agent restarts`, status: this.brokerStatus };
        this.lastProblems = [];
        this.d.log(`slot ${slot}: ${this.brokerRefusal.reason}`);
      } else if (action === "fault") {
        this.lastProblems = [`broker: ${outcome.error}`];
        this.d.log(`slot ${slot}: broker error (not retryable, reported): ${outcome.error}`);
      } else {
        this.lastProblems = []; // busy or down upstream: the machine itself is fine
        this.d.log(`slot ${slot}: broker busy or unreachable, backing off: ${outcome.error}`);
      }
    }
    const next = afterOutcome(outcome, backoff, this.d.random ?? Math.random);
    this.setSlot(slot, next.state, outcome.kind === "done" ? outcome.runner : null);
    return { ...next, outcome };
  }

  /** Hold `slot` (sticky refusal, B2); logged once, when it starts. */
  private refuseSlot(slot: number, reason: string): void {
    this.refusals.set(slot, { reason, flavors: this.readyKey(), at: this.d.now() });
    this.d.log(`slot ${slot}: refused, holding until something changes (an image becomes ready, a restart, or ${Math.round(REFUSED_RETRY_MS / 3_600_000)} h): ${printable(reason, 500)}`);
  }

  /**
   * One round of the mirror quota watchdog; its results go in the status
   * file and the heartbeat detail (mirrorNotes). A purge is noted until the
   * next round finds the mirror under quota; a stop stays noted (the mirror
   * stays stopped until the agent restarts or `sdrr cache purge`).
   */
  async quotaOnce(): Promise<QuotaOutcome[]> {
    const out = await this.d.mirrors.checkQuotas();
    const gib = (n: number) => `${(n / 2 ** 30).toFixed(1)} GiB`;
    for (const o of out) {
      if (o.kind === "ok") this.mirrorNotes.delete(o.mirror);
      else if (o.kind === "purged") this.mirrorNotes.set(o.mirror, `mirror ${o.mirror} was over its quota (${gib(o.used)} of ${gib(o.quota)}, ${o.inodes} of ${o.quotaInodes} files): purged and restarted at ${new Date(this.d.now()).toISOString()}`);
      else this.mirrorNotes.set(o.mirror, `mirror ${o.mirror} stopped by the quota watchdog: ${o.reason}; jobs use the public registry`);
    }
    try { this.d.writeStatus(this.status()); } catch { /* status is best effort */ }
    return out;
  }

  private async loop(every: number, fn: () => Promise<unknown>): Promise<void> {
    while (!this.stopped) {
      try { await fn(); } catch (e) { this.d.log(`background task: ${printable(String((e as Error).message ?? e), 200)}`); }
      await this.d.sleep(every);
    }
  }

  /**
   * Sweep leftovers of an earlier run until it succeeds (S2): until then the
   * machine is unhealthy and no slot starts. Returns false if stopped first.
   */
  async sweepUntilClean(): Promise<boolean> {
    let backoff = 0;
    while (!this.stopped) {
      const r = await sweepLeftovers(this.d.docker, this.d.scratch.root, this.d.log);
      if (r.ok) { this.lastProblems = []; return true; }
      this.lastProblems = [`start-up sweep failed: ${r.problems.join("; ")}`];
      for (const s of this.slots) this.setSlot(s.slot, "unhealthy");
      backoff = nextBackoff(backoff);
      await this.d.sleep(backoff);
    }
    return false;
  }

  /** Run until stop(). */
  /**
   * The first preflight (rules, engine, self-test), without asking for a
   * job: it gives the first heartbeat a real isolation result instead of
   * "not checked yet", which the contract can only say as "failed".
   */
  async preflightOnce(): Promise<void> {
    let r: PreflightResult;
    try { r = await this.d.preflightLock(() => preflight(this.d, this.o.config)); } catch (e) {
      r = { ok: false, problems: [`internal error: ${printable(String((e as Error).message ?? e), 300)}`] };
    }
    this.waitingFor = null;
    if (r.ok) { this.isolation = "ok"; this.lastProblems = []; return; }
    if (r.waiting !== undefined && !r.problems.length) {
      // B3: still on its way (an image pull): neither a problem nor an isolation result; earlier problems stand.
      this.waitingFor = r.waiting;
      this.d.log(`start-up check: waiting: ${r.waiting}`);
      return;
    }
    this.lastProblems = r.problems;
    this.isolation = r.problems.some((p) => p.startsWith("rules:") || p.startsWith("self-test:")) ? "failed" : this.isolation;
    this.d.log(`start-up check: not taking jobs yet: ${printable(r.problems.join("; "), 500)}`);
  }

  /**
   * Start-up, in order: sweep leftovers, the first preflight, THEN the first
   * heartbeat. Until then heartbeatOnce sends nothing (unless there is a
   * problem to report), so a fresh machine never tells the broker
   * "isolation failed" just because nothing was checked yet; the broker
   * would mark it unhealthy, refuse the first /jit, and flip it back on the
   * next heartbeat. Returns false if stopped first.
   */
  async startup(): Promise<boolean> {
    if (!(await this.sweepUntilClean())) return false;
    // B3: one image round first, so the first preflight doesn't race the
    // pulls and report a missing base image (refresh never throws; a failed
    // pull leaves the image not ready, and preflight then waits for it).
    try { await this.d.images.refresh(); } catch (e) { this.d.log(`image refresh: ${printable(String((e as Error).message ?? e), 200)}`); }
    await this.preflightOnce();
    await this.heartbeatOnce();
    return true;
  }

  async run(): Promise<void> {
    const background = [
      this.loop(60_000, () => this.heartbeatOnce()),
      this.loop(60_000, () => uploadSpool(this.d.paths.spoolDir, this.d.uploadEntry, this.d.log)),
      this.loop(600_000, () => this.d.images.refresh()),
      this.loop(QUOTA_POLL_MS, () => this.quotaOnce()),
    ];
    // Heartbeats report the sweep's problems; otherwise they wait for the first preflight.
    if (!(await this.startup())) { await Promise.all(background); return; }
    const slots = this.slots.map(async ({ slot }) => {
      let backoff = 0;
      while (!this.stopped) {
        const r = await this.slotOnce(slot, backoff);
        backoff = r.backoff;
        if (r.waitMs) await this.d.sleep(r.waitMs);
      }
    });
    await Promise.all([...slots, ...background]);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await cleanupAll(this.d.registry, this.d.docker, this.d.log);
  }
}
