/**
 * The runner-group watchdog (ARCHITECTURE "Broker hardening").
 *
 * Every 5 minutes: compare the real `sd-runner-rack` runner group with
 * config/runner-group.json (bundled at deploy from `main`, which only
 * reviewed PRs change). On ANY difference — visibility, public repos
 * allowed, the repository list, a repository that isn't private, the group
 * name — the broker stops minting JIT configs and alerts. It never fixes the
 * group itself (it has no code path that could).
 *
 * Fail closed in time, too: /jit trusts a verdict only while it's fresh
 * (STALE_AFTER_S). If the cron stops running, minting stops on its own.
 */

import { RUNNER_GROUP_NAME, runnerGroupConfigured, type RunnerGroupConfig } from "@sdrr/shared";
import type { GroupRepo, RunnerGroup } from "./github.ts";

/** A verdict older than this is not trusted (3 missed 5-minute runs). */
export const STALE_AFTER_S = 15 * 60;

export interface Verdict {
  ok: boolean;
  /** Short, fixed-vocabulary reasons; safe to show admins and to alert on. */
  problems: string[];
  checked_at: string;
}

/**
 * Compare the live group with the expected config. Pure; exhaustive on purpose.
 *
 * `workflows`: when set (broker setting RUNNER_GROUP_RESTRICTED_WORKFLOWS,
 * until the shared runner-group schema grows the field), the group must be
 * restricted to exactly those workflow refs (ADMIN-SETUP / THREAT-MODEL
 * rule 3: `restricted_to_workflows`). When null, workflow restriction isn't
 * compared.
 */
export function compareGroup(cfg: RunnerGroupConfig, group: RunnerGroup, repos: GroupRepo[], workflows: string[] | null = null): string[] {
  const problems: string[] = [];
  if (workflows !== null) {
    if (!group.restricted_to_workflows) problems.push("the group is not restricted to workflows");
    const want = new Set(workflows);
    const have = new Set(group.selected_workflows);
    for (const w of [...have].sort()) if (!want.has(w)) problems.push(`unexpected selected workflow: ${w}`);
    for (const w of [...want].sort()) if (!have.has(w)) problems.push(`selected workflow missing: ${w}`);
  }
  if (group.name !== RUNNER_GROUP_NAME) problems.push(`group name is ${JSON.stringify(group.name)}, expected ${RUNNER_GROUP_NAME}`);
  if (group.visibility !== "selected") problems.push(`visibility is ${JSON.stringify(group.visibility)}, expected "selected"`);
  if (group.allows_public_repositories !== false) problems.push("public repositories are allowed");
  const want = new Set(cfg.repositories.map((r) => r.toLowerCase()));
  const have = new Set(repos.map((r) => r.full_name.toLowerCase()));
  for (const r of [...have].sort()) if (!want.has(r)) problems.push(`unexpected repository in group: ${r}`);
  for (const r of [...want].sort()) if (!have.has(r)) problems.push(`repository missing from group: ${r}`);
  for (const r of repos) if (!r.private) problems.push(`repository is not private: ${r.full_name.toLowerCase()}`);
  return problems;
}

/** Run one check. Any error (GitHub down, bad config) is a failed verdict, never a pass. */
export async function checkGroup(cfg: RunnerGroupConfig, gh: {
  getRunnerGroup(id: number): Promise<RunnerGroup>;
  listRunnerGroupRepos(id: number): Promise<GroupRepo[]>;
}, nowIso: string, workflows: string[] | null = null): Promise<Verdict> {
  if (!runnerGroupConfigured(cfg)) return { ok: false, problems: ["runner group id not configured (config/runner-group.json group_id is null)"], checked_at: nowIso };
  try {
    const group = await gh.getRunnerGroup(cfg.group_id);
    if (group.id !== cfg.group_id) return { ok: false, problems: ["GitHub returned a different group id"], checked_at: nowIso };
    const repos = await gh.listRunnerGroupRepos(cfg.group_id);
    const problems = compareGroup(cfg, group, repos, workflows);
    return { ok: problems.length === 0, problems, checked_at: nowIso };
  } catch (e) {
    return { ok: false, problems: [`could not read the runner group (${e instanceof Error ? e.message : "error"})`], checked_at: nowIso };
  }
}

/** Is minting allowed right now, given the stored verdict? No verdict, a bad one or a stale one: no. */
export function mintingAllowed(v: Verdict | null, nowMs: number): { allowed: boolean; reason: string } {
  if (!v) return { allowed: false, reason: "the watchdog hasn't checked the runner group yet" };
  if (!v.ok) return { allowed: false, reason: "the runner group drifted from config/runner-group.json" };
  const age = (nowMs - Date.parse(v.checked_at)) / 1000;
  if (!(age >= -60 && age <= STALE_AFTER_S)) return { allowed: false, reason: "the watchdog's last check is stale" };
  return { allowed: true, reason: "" };
}
