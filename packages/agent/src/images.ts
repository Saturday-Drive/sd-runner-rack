/**
 * Image flavors on the rack engine (docs/ARCHITECTURE.md "Runner version
 * lifecycle"; docs/CACHING.md "Toolchains baked into images").
 *
 *   - Every image is pinned by digest (`repo@sha256:...`): `docker pull` of a
 *     digest reference is checked by content address, so what runs is
 *     exactly what was reviewed.
 *   - Pulls happen in the background, while jobs keep running on the image
 *     already present; a new digest is used only once its pull completed
 *     (the NEXT warm runner gets it). Image swaps never cost a job.
 *   - A machine whose runner version is past GitHub's deadline is unhealthy
 *     (GitHub stops sending jobs 63 days after a newer runner ships).
 *   - ⚠️ No signature verification yet: images are trusted by digest
 *     pinning ONLY (the reviewed digests in agent.json). Cosign signing and
 *     verification of the flavors are M5. The optional `verify` hook is the
 *     seam for it: when one is passed, an image becomes ready only after it
 *     passes. main.ts passes none today.
 */

import type { Flavor } from "@sdrr/shared";
import type { Docker } from "./docker.ts";

export const DIGEST_REF_RE = /^([a-z0-9][a-z0-9._/-]*?)(?::[A-Za-z0-9._-]+)?@(sha256:[0-9a-f]{64})$/;

export function digestOf(ref: string): string | null {
  return DIGEST_REF_RE.exec(ref)?.[2] ?? null;
}

/** lastCheckFailed: the last error came from the CHECK after a completed pull (digest mismatch, signature), not from the pull itself. */
export interface ImageState { wanted: string; ready: string | null; pulling: boolean; lastError: string | null; lastCheckFailed?: boolean }

export class ImageManager {
  private readonly docker: Docker;
  private readonly log: (m: string) => void;
  private readonly verify: ((ref: string) => Promise<boolean>) | null;
  readonly state = new Map<Flavor, ImageState>();

  constructor(docker: Docker, log: (m: string) => void, verify: ((ref: string) => Promise<boolean>) | null = null) {
    this.docker = docker;
    this.log = log;
    this.verify = verify;
  }

  /** Set the wanted images (from config). A changed digest starts a background pull later. */
  want(images: Partial<Record<Flavor, string>>): void {
    for (const [flavor, ref] of Object.entries(images) as Array<[Flavor, string]>) {
      if (!digestOf(ref)) throw new Error(`image for ${flavor} is not pinned by digest: ${ref}`);
      const s = this.state.get(flavor);
      if (!s) this.state.set(flavor, { wanted: ref, ready: null, pulling: false, lastError: null });
      else if (s.wanted !== ref) s.wanted = ref; // `ready` keeps the old image until the new one is pulled
    }
  }

  /** Is `ref` already present locally with exactly its digest? */
  async present(ref: string): Promise<boolean> {
    const digest = digestOf(ref);
    if (!digest) return false;
    return (await this.docker.repoDigests(ref)).some((d) => d.endsWith(`@${digest}`));
  }

  /**
   * Pull every wanted image that isn't ready (sequentially, in the
   * background). An image becomes `ready` only after its pull completed and
   * its digest checked out (and its signature, when a verifier is set).
   */
  refresh(): Promise<void> {
    // One round at a time: a caller that arrives while one runs (start-up
    // awaiting its first round, #40 B3, next to the background loop) waits
    // for THAT round instead of returning at once past flavors it is pulling.
    if (!this.inflight) this.inflight = this.refreshNow().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private inflight: Promise<void> | null = null;

  private async refreshNow(): Promise<void> {
    for (const [flavor, s] of this.state) {
      if (s.ready === s.wanted || s.pulling) continue;
      s.pulling = true;
      let checking = false;
      try {
        if (!(await this.present(s.wanted))) await this.docker.pull(s.wanted);
        checking = true;
        if (!(await this.present(s.wanted))) throw new Error("digest mismatch after pull");
        if (this.verify && !(await this.verify(s.wanted))) throw new Error("signature verification failed");
        const old = s.ready;
        s.ready = s.wanted;
        s.lastError = null;
        s.lastCheckFailed = false;
        this.log(`image ${flavor}: now ${s.wanted}`);
        if (old && old !== s.wanted) await this.docker.removeImage(old).catch(() => undefined);
      } catch (e) {
        s.lastError = String((e as Error).message ?? e);
        s.lastCheckFailed = checking;
        this.log(`image ${flavor}: pull of ${s.wanted} failed: ${s.lastError}`);
      } finally {
        s.pulling = false;
      }
    }
  }

  /**
   * Why this flavor isn't ready, when its last attempt failed and none is
   * running now: `check` = the image arrived but failed its digest or
   * signature check (a problem to report), else the pull itself failed (a
   * network error: retried by the next round). null: ready, pulling, or not tried yet.
   */
  failure(flavor: Flavor): { error: string; check: boolean } | null {
    const s = this.state.get(flavor);
    if (!s || s.ready || s.pulling || s.lastError === null) return null;
    return { error: s.lastError, check: s.lastCheckFailed === true };
  }

  /** The image a new job of this flavor uses now (null if none is ready yet). */
  ready(flavor: Flavor): string | null {
    return this.state.get(flavor)?.ready ?? null;
  }

  /** Flavors this machine can serve right now (advertised as img-* labels by the broker). */
  readyFlavors(): Flavor[] {
    return [...this.state].filter(([, s]) => s.ready).map(([f]) => f);
  }
}

/** Is the runner past GitHub's deadline for its version? (null deadline = none announced) */
export function runnerExpired(deadlineIso: string | null, now: Date): boolean {
  return deadlineIso !== null && now.getTime() >= Date.parse(deadlineIso);
}
