/**
 * Apply an install plan, recording the manifest after every step; and
 * remove everything a manifest records, in reverse.
 */

import { posix } from "node:path";
import { NET_USER } from "@sdrr/shared";
import { groupEntry, passwdEntry } from "../account.ts";
import { at, fsx, type InstallCtx } from "./ctx.ts";
import { StepFailed, loadManifest, newManifest, saveManifest, type Manifest, type ManifestEntry, type UndoAction } from "./manifest.ts";
import type { InstallInput, Step } from "./steps.ts";
import { removeOurPolicyRc } from "./service-hold.ts";

/**
 * Run `steps` in order. A step already in the manifest is skipped (re-running
 * enroll continues where it stopped). On a failure it stops, keeps what's
 * recorded, and rethrows: `sdrr remove` then undoes exactly that.
 */
export async function applyPlan(ctx: InstallCtx, steps: readonly Step[], input: InstallInput, manifestPath: string): Promise<Manifest> {
  const m = loadManifest(at(ctx, manifestPath)) ?? newManifest(ctx.now());
  saveManifest(at(ctx, manifestPath), m);
  for (const s of steps) {
    if (m.entries.some((e) => e.step === s.id)) {
      // Recorded: skip it, unless it says it must be applied again (agent code from a new commit).
      const why = s.stale ? await s.stale(ctx, input, m) : null;
      if (!why) { ctx.log(`= ${s.title} (already done)`); continue; }
      ctx.log(`- ${s.title} (again: ${why})`);
    } else ctx.log(`- ${s.title}`);
    let undo: UndoAction[];
    try {
      undo = await s.apply(ctx, input, m);
    } catch (e) {
      // Record what a half-applied step changed (under its own id, so a
      // re-run still applies the step), then stop.
      if (e instanceof StepFailed && e.undo.length) {
        m.entries.push({ step: `${s.id}:partial`, title: `${s.title} (failed part-way)`, at: ctx.now().toISOString(), undo: e.undo });
        saveManifest(at(ctx, manifestPath), m);
      }
      throw e;
    }
    m.entries.push({ step: s.id, title: s.title, at: ctx.now().toISOString(), undo });
    saveManifest(at(ctx, manifestPath), m);
  }
  return m;
}

/** Record extra undo actions under a step id (e.g. the machine key, written during enrollment). */
export function recordStep(ctx: InstallCtx, manifestPath: string, step: string, title: string, undo: UndoAction[]): void {
  const m = loadManifest(at(ctx, manifestPath)) ?? newManifest(ctx.now());
  m.entries.push({ step, title, at: ctx.now().toISOString(), undo });
  saveManifest(at(ctx, manifestPath), m);
}

/** The only trees an undo may remove: what carries sdrr's name. */
export const SDRR_TREES = /^\/(etc\/sd-runner-rack|etc\/sdrr-agent|var\/lib\/sdrr|var\/lib\/sdrr-spool|opt\/sdrr|run\/sdrr|run\/sdrr-status|run\/sdrr-agent)(\/|$)/;

async function undoOne(ctx: InstallCtx, a: UndoAction): Promise<void> {
  switch (a.op) {
    case "rm": fsx.rm(ctx, a.path); return;
    case "rm-tree": {
      // Only trees enroll creates: never "/", a top-level dir, or a home. And
      // only a plain path: a "..", "." or empty segment could climb out of
      // the prefix (/opt/sdrr/../../home) and pass the check.
      const plain = a.path.split("/").slice(1).every((s) => s !== "" && s !== "." && s !== "..");
      if (!plain || !SDRR_TREES.test(a.path)) throw new Error(`refusing to remove ${a.path}: not an sdrr path`);
      fsx.rmTree(ctx, a.path);
      return;
    }
    case "rmdir": {
      // Only directories enroll may create outside its own trees, and only when empty.
      if (!["/etc/apt/keyrings", "/opt/sdrr"].includes(a.path)) throw new Error(`refusing to rmdir ${a.path}: not a directory enroll creates`);
      if (fsx.exists(ctx, a.path) && fsx.list(ctx, a.path).length === 0) fsx.rmdir(ctx, a.path);
      return;
    }
    case "restore-file":
      if (a.content_b64 === null) fsx.rm(ctx, a.path);
      else fsx.write(ctx, a.path, Buffer.from(a.content_b64, "base64"), a.mode);
      return;
    case "apt-purge": {
      if (!a.packages.length) return;
      const r = await ctx.exec.run("apt-get", ["purge", "-y", ...a.packages], { timeoutMs: 1_800_000, env: { DEBIAN_FRONTEND: "noninteractive" } });
      if (r.code !== 0) throw new Error(`apt-get purge failed: ${r.stderr.trim().split("\n").pop() ?? ""}`);
      return;
    }
    case "cmd": {
      const r = await ctx.exec.run(a.cmd, a.args, { timeoutMs: 300_000 });
      if (r.code !== 0 && !a.tolerate) throw new Error(`${a.cmd} ${a.args.join(" ")} failed: ${r.stderr.trim()}`);
      return;
    }
    case "userdel": {
      // Only the agent's own account, never anyone else's (a tampered manifest can't name another user).
      if (a.name !== NET_USER) throw new Error(`refusing to delete the user ${a.name}: not the agent's own account`);
      if (passwdEntry(fsx.read(ctx, "/etc/passwd")?.toString() ?? "", a.name)) {
        const r = await ctx.exec.run("userdel", [a.name], { timeoutMs: 60_000 });
        if (r.code !== 0) throw new Error(`userdel ${a.name} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""} (is sdrr-agent-net still running?)`);
      }
      // userdel removes the user's own group on Ubuntu (USERGROUPS_ENAB); if it's still there, remove it.
      if (groupEntry(fsx.read(ctx, "/etc/group")?.toString() ?? "", a.name)) {
        const g = await ctx.exec.run("groupdel", [a.name], { timeoutMs: 60_000 });
        if (g.code !== 0) throw new Error(`groupdel ${a.name} failed (exit ${g.code}): ${(g.stderr || g.stdout).trim().split("\n")[0] ?? ""}`);
      }
      return;
    }
    case "sysctl": {
      const r = await ctx.exec.run("sysctl", ["-w", `${a.key}=${a.value}`], { timeoutMs: 30_000 });
      if (r.code !== 0) throw new Error(`sysctl ${a.key}=${a.value} failed: ${r.stderr.trim()}`);
    }
  }
}

/**
 * Called before an entry is undone; problems ([] = go ahead) stop the
 * removal there: that entry and every OLDER one (undone after it) stay, and
 * so does the manifest. See ops.ts rulesRemovalProblems.
 */
export type UndoGuard = (step: string) => Promise<string[]>;

/** The isolation rules' entries ("nft", or a half-applied "nft:partial"). */
export const isRulesStep = (step: string) => step === "nft" || step === "nft:partial";

/**
 * Undo every manifest entry, newest first; within an entry, its actions
 * newest first. Keeps going after an error (best effort), reports every
 * failure, and deletes the manifest only when everything was undone.
 * A `guard` that refuses an entry stops everything from that entry on
 * (fail closed: e.g. the isolation rules stay while a job may still run).
 */
export async function removeAll(ctx: InstallCtx, manifestPath: string, guard?: UndoGuard): Promise<{ undone: number; errors: string[]; stoppedAt: string | null }> {
  // A hard-killed enroll records nothing for the hook it was holding service
  // starts with (service-hold.ts), so remove looks for it by its exact text,
  // manifest or not. An owner's own policy-rc.d is never touched.
  if (removeOurPolicyRc(ctx)) ctx.log("- removed the service-start hook a stopped enroll left (/usr/sbin/policy-rc.d)");
  const m = loadManifest(at(ctx, manifestPath));
  if (!m) return { undone: 0, errors: [], stoppedAt: null };
  const errors: string[] = [];
  let undone = 0;
  /** Entries with an action that failed: what a re-run of remove must still undo. */
  const failed: ManifestEntry[] = [];
  for (const e of [...m.entries].reverse()) {
    const refused = guard ? await guard(e.step) : [];
    if (refused.length) {
      errors.push(...refused.map((p) => `${e.step}: ${p}`));
      ctx.log(`- NOT undone: ${e.title}, nor anything installed before it (${refused.join("; ")})`);
      return { undone, errors, stoppedAt: e.step };
    }
    ctx.log(`- undo: ${e.title}`);
    let ok = true;
    for (const a of [...e.undo].reverse()) {
      try { await undoOne(ctx, a); undone++; } catch (err) { ok = false; errors.push(`${e.step}: ${String((err as Error).message ?? err)}`); }
    }
    if (!ok) failed.unshift(e);
  }
  if (!errors.length) fsx.rm(ctx, manifestPath);
  // The oldest entry (dirs) deletes the config dir, manifest included, so a
  // failure anywhere would otherwise leave nothing to re-run: write back the
  // entries that didn't fully undo (their actions are idempotent), so
  // `sdrr remove` again retries exactly those (e.g. a userdel that failed
  // while sdrr-agent-net still ran).
  // The entry that removes the manifest's own directory goes back in too:
  // writing the manifest re-creates that directory, and a successful re-run
  // must take it away again.
  else {
    const dir = posix.dirname(manifestPath);
    const ownsDir = (e: ManifestEntry) => e.undo.some((a) => a.op === "rm-tree" && (dir === a.path || dir.startsWith(`${a.path}/`)));
    saveManifest(at(ctx, manifestPath), { ...m, entries: m.entries.filter((e) => failed.includes(e) || ownsDir(e)) });
  }
  return { undone, errors, stoppedAt: null };
}
