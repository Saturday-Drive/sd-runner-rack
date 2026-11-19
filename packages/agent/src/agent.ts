/**
 * The sdrr-agent service: one loop per slot plus three background tasks.
 *
 *   slots       runOneJob forever: done -> straight to the next warm runner;
 *               paused -> poll; unhealthy / broker errors -> exponential
 *               backoff (30 s .. 10 min), status file updated each time
 *   heartbeat   every minute: health and isolation to the broker. Its answer
 *               can HOLD the machine (not approved, revoked, or the group
 *               watchdog paused JIT minting): then no slot asks for a job
 *   logs        every minute: upload and delete spooled _diag entries
 *   images      every 10 minutes: background pulls of wanted image digests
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

import { mayRequestJit, type HeartbeatRequest, type HeartbeatResponse, type MachineStatus } from "@sdrr/shared";
import { printable } from "@sdrr/isolation";
import { runOneJob, type JobConfig, type JobDeps, type JobOutcome } from "./job.ts";
import { cleanupAll, sweepLeftovers } from "./registry.ts";
import { uploadSpool } from "./spool.ts";
import type { SlotState, Status } from "./state.ts";

export interface AgentDeps extends JobDeps {
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse>;
  logs(req: { runner_name: string; content_base64: string; sha256: string }): Promise<unknown>;
  writeStatus(s: Status): void;
  sleep(ms: number): Promise<void>;
}

export interface AgentOptions {
  machineId: string;
  slots: number;
  runnerVersion: string;
  config: JobConfig;
}

export const BACKOFF_MIN_MS = 30_000;
export const BACKOFF_MAX_MS = 600_000;
export const PAUSED_POLL_MS = 30_000;

/** Next backoff: doubles from BACKOFF_MIN up to BACKOFF_MAX. */
export function nextBackoff(prev: number): number {
  return prev <= 0 ? BACKOFF_MIN_MS : Math.min(BACKOFF_MAX_MS, prev * 2);
}

/** How long a slot waits after an outcome before trying again (and its backoff state). */
export function afterOutcome(o: JobOutcome, backoff: number): { waitMs: number; backoff: number; state: SlotState } {
  switch (o.kind) {
    case "done": return { waitMs: 0, backoff: 0, state: "cleaning" };
    case "paused": return { waitMs: PAUSED_POLL_MS, backoff: 0, state: "paused" };
    case "unhealthy": case "refused": { const b = nextBackoff(backoff); return { waitMs: b, backoff: b, state: "unhealthy" }; }
    case "broker_error": { const b = nextBackoff(backoff); return { waitMs: b, backoff: b, state: "backoff" }; }
  }
}

export class Agent {
  readonly d: AgentDeps;
  readonly o: AgentOptions;
  stopped = false;
  /** Set from the last heartbeat answer: the broker says don't take jobs. */
  brokerHold: string | null = "waiting for the first heartbeat";
  lastProblems: string[] = [];
  isolation: "ok" | "failed" | "unknown" = "unknown";
  brokerStatus: MachineStatus | null = null;
  readonly slots: Status["slots"];

  constructor(d: AgentDeps, o: AgentOptions) {
    this.d = d;
    this.o = o;
    this.slots = Array.from({ length: o.slots }, (_, slot) => ({ slot, state: "starting" as SlotState, runner_name: null, since: new Date(d.now()).toISOString() }));
  }

  status(): Status {
    return {
      schema: 1, updated_at: new Date(this.d.now()).toISOString(), machine_id: this.o.machineId,
      health: this.lastProblems.length ? "unhealthy" : this.isolation === "ok" ? "healthy" : "starting",
      isolation: this.isolation, problems: this.lastProblems.map((p) => printable(p, 300)),
      paused: this.d.isPaused() || this.brokerHold !== null, broker_status: this.brokerStatus,
      runtime: this.o.config.runtime, flavors: this.d.images.readyFlavors(), slots: this.slots,
    };
  }

  private setSlot(slot: number, state: SlotState, runner: string | null = null): void {
    const s = this.slots[slot]!;
    s.state = state;
    s.runner_name = runner;
    s.since = new Date(this.d.now()).toISOString();
    try { this.d.writeStatus(this.status()); } catch { /* status is best effort */ }
  }

  /** One heartbeat; updates the broker hold. Returns the answer, or null when the broker is unreachable. */
  async heartbeatOnce(): Promise<HeartbeatResponse | null> {
    try {
      const r = await this.d.heartbeat({
        healthy: this.lastProblems.length === 0 && this.isolation === "ok",
        isolation: this.isolation === "ok" ? "ok" : "failed",
        detail: printable(this.lastProblems.join("; "), 500),
        runner_version: this.o.runnerVersion,
        flavors: this.d.images.readyFlavors(),
      });
      this.brokerStatus = r.status;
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
    if (this.brokerHold) {
      this.setSlot(slot, "paused");
      return { waitMs: PAUSED_POLL_MS, backoff: 0, outcome: { kind: "paused" } };
    }
    this.setSlot(slot, "checking");
    let outcome: JobOutcome;
    try {
      outcome = await runOneJob(this.d, this.o.config, slot);
    } catch (e) {
      outcome = { kind: "unhealthy", problems: [`internal error: ${printable(String((e as Error).message ?? e), 300)}`] };
    }
    if (outcome.kind === "unhealthy" || outcome.kind === "refused") {
      this.lastProblems = outcome.problems;
      this.isolation = outcome.problems.some((p) => p.startsWith("rules:") || p.startsWith("self-test:")) ? "failed" : this.isolation;
      this.d.log(`slot ${slot}: not taking jobs: ${printable(outcome.problems.join("; "), 500)}`);
    } else if (outcome.kind === "done") {
      this.lastProblems = [];
      this.isolation = "ok";
      this.d.log(`slot ${slot}: ${outcome.runner} finished (exit ${outcome.exit}${outcome.disk ? ", stopped for disk" : ""})`);
    } else if (outcome.kind === "broker_error") {
      this.isolation = "ok"; // preflight passed before the broker call
      this.lastProblems = [];
      this.d.log(`slot ${slot}: broker: ${outcome.error}`);
    }
    const next = afterOutcome(outcome, backoff);
    this.setSlot(slot, next.state, outcome.kind === "done" ? outcome.runner : null);
    return { ...next, outcome };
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
  async run(): Promise<void> {
    const background = [
      this.loop(60_000, () => this.heartbeatOnce()),
      this.loop(60_000, () => uploadSpool(this.d.paths.spoolDir, { logs: (r) => this.d.logs(r) }, this.d.log)),
      this.loop(600_000, () => this.d.images.refresh()),
    ];
    // Heartbeats already run (they report the sweep's problems); slots wait for a clean sweep.
    if (!(await this.sweepUntilClean())) { await Promise.all(background); return; }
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
