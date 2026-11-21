/**
 * Per-isolate caches (#40 P2, P3). One Worker isolate serves many requests
 * and keeps its Deps (index.ts makeDeps), so these live there. Each isolate
 * has its own: nothing here is shared or authoritative.
 *
 * What may be cached, and what never is:
 *   - the watchdog verdict, for the heartbeat's `paused_by_watchdog` hint
 *     only (VERDICT_TTL_MS). /jit always reads the verdict fresh from D1:
 *     the mint gate is never answered from a cache.
 *   - GitHub's runner list, for /capacity only (RUNNERS_TTL_MS). A cached
 *     list can only over-count a runner that took a job since it was read,
 *     so every idle runner a /capacity answer counted is claimed for the
 *     rest of the entry's life: the next answer from the same entry doesn't
 *     count it again (conservative; at worst a job takes the hosted
 *     fallback). An error is never cached.
 */

import type { Runner } from "./github.ts";
import type { Verdict } from "./watchdog.ts";

export const VERDICT_TTL_MS = 30_000;
export const RUNNERS_TTL_MS = 15_000;

export class IsolateCache {
  private verdict: { atMs: number; value: Verdict | null } | null = null;
  private runners: { atMs: number; list: Runner[]; claimed: Set<number> } | null = null;

  /** The cached verdict, or undefined when there is none or it's older than the TTL (clock going back: a miss too). */
  getVerdict(nowMs: number): Verdict | null | undefined {
    const v = this.verdict;
    if (!v || nowMs < v.atMs || nowMs - v.atMs >= VERDICT_TTL_MS) return undefined;
    return v.value;
  }

  setVerdict(value: Verdict | null, nowMs: number): void { this.verdict = { atMs: nowMs, value }; }

  /** Fresh cached runners plus the ids already claimed, or null (fetch again). */
  getRunners(nowMs: number): { list: Runner[]; claimed: Set<number> } | null {
    const r = this.runners;
    if (!r || nowMs < r.atMs || nowMs - r.atMs >= RUNNERS_TTL_MS) return null;
    return r;
  }

  setRunners(list: Runner[], nowMs: number): { list: Runner[]; claimed: Set<number> } {
    this.runners = { atMs: nowMs, list, claimed: new Set() };
    return this.runners;
  }
}
