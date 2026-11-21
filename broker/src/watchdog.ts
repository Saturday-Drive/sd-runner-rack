/**
 * The runner-group watchdog (ARCHITECTURE "Broker hardening").
 *
 * Every 5 minutes: compare the real `sd-runner-rack` runner group with
 * config/runner-group.json (bundled at deploy from `main`, which only
 * reviewed PRs change). On ANY difference — visibility, public repos
 * allowed, the repository list, a repository that isn't private, the group
 * name, the workflow restriction (restricted_workflows), a workflow-only
 * repository (workflow_repositories) that is gone,
 * public or outside the org — the broker stops minting JIT configs and alerts. It never fixes the
 * group itself (it has no code path that could).
 *
 * Fail closed in time, too: /jit trusts a verdict only while it's fresh
 * (STALE_AFTER_S). If the cron stops running, minting stops on its own.
 */

import { ORG, RUNNER_GROUP_NAME, runnerGroupConfigured, type RunnerGroupConfig } from "@sdrr/shared";
import type { GroupRepo, OrgRepo, RunnerGroup } from "./github.ts";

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
 * Workflow restriction (THREAT-MODEL rule 3, #40 S2), from
 * config/runner-group.json `restricted_workflows`, always compared:
 *   - a list: the group must be restricted (`restricted_to_workflows`) to
 *     exactly those refs;
 *   - false (the accepted risk in `workflow_restriction_risk`): the group
 *     must NOT be restricted, so the file still describes it;
 *   - absent (only an unvalidated config can get here with a group id): a
 *     problem. Fail closed, never "not checked".
 */
export function compareGroup(cfg: RunnerGroupConfig, group: RunnerGroup, repos: GroupRepo[]): string[] {
  const problems: string[] = [];
  const workflows = cfg.restricted_workflows;
  if (workflows === undefined) {
    problems.push("config/runner-group.json doesn't state restricted_workflows");
  } else if (workflows === false) {
    if (group.restricted_to_workflows) problems.push("the group is restricted to workflows, but config/runner-group.json says restricted_workflows: false");
  } else {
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

/**
 * Check one workflow-only repository (config/runner-group.json
 * workflow_repositories, docs/WP-TESTING.md 2.2) as GitHub answers it now.
 * `live` null = GitHub said 404: the repo is gone, renamed away, or the App
 * can't see it. Pure; every failure is named.
 */
export function compareWorkflowRepo(expected: string, live: OrgRepo | null): string[] {
  const want = expected.toLowerCase();
  if (live === null) return [`workflow repository missing or not visible to the App: ${want}`];
  const problems: string[] = [];
  if (live.full_name.toLowerCase() !== want) problems.push(`workflow repository answered as another repo: ${want}`);
  if (live.owner_login !== ORG) problems.push(`workflow repository is not owned by ${ORG}: ${want}`);
  // `private: true` covers "internal" too on Enterprise; require visibility
  // "private" when GitHub reports it (it always does today).
  if (live.private !== true || (live.visibility !== "" && live.visibility !== "private")) problems.push(`workflow repository is not private: ${want}`);
  return problems;
}

/** How many times one check reads GitHub before an error becomes a failed verdict (#40 B5: one retry). */
export const CHECK_ATTEMPTS = 2;

type GroupReader = {
  getRunnerGroup(id: number): Promise<RunnerGroup>;
  listRunnerGroupRepos(id: number): Promise<GroupRepo[]>;
  getOrgRepo?(name: string): Promise<OrgRepo | null>;
};

/**
 * One read of everything the verdict needs, appending to `problems` as it
 * goes (so a drift found before an error is kept). Throws on any GitHub error.
 */
async function readAndCompare(cfg: RunnerGroupConfig & { group_id: number }, gh: GroupReader, problems: string[]): Promise<string[]> {
  const group = await gh.getRunnerGroup(cfg.group_id);
  if (group.id !== cfg.group_id) { problems.push("GitHub returned a different group id"); return problems; }
  const repos = await gh.listRunnerGroupRepos(cfg.group_id);
  problems.push(...compareGroup(cfg, group, repos));
  // Workflow-only repos are checked live on every run, never trusted from
  // the config alone. No way to look them up: a failed verdict.
  for (const full of cfg.workflow_repositories ?? []) {
    if (!gh.getOrgRepo) { problems.push("workflow repositories can't be checked (no repository lookup)"); break; }
    const name = full.slice(full.indexOf("/") + 1);
    problems.push(...compareWorkflowRepo(full, await gh.getOrgRepo(name)));
  }
  return problems;
}

/**
 * Run one check. Any error (GitHub down, bad config) is a failed verdict,
 * never a pass. A GitHub error is retried once, straight away, so a single
 * transient 5xx doesn't pause the rack for a whole 5-minute cron period
 * (#40 B5). Only errors are retried: a drift found on the first read is
 * the verdict (a retry must never be a second chance to pass).
 */
export async function checkGroup(cfg: RunnerGroupConfig, gh: GroupReader, nowIso: string): Promise<Verdict> {
  if (!runnerGroupConfigured(cfg)) return { ok: false, problems: ["runner group id not configured (config/runner-group.json group_id is null)"], checked_at: nowIso };
  let last: unknown = null;
  for (let attempt = 1; attempt <= CHECK_ATTEMPTS; attempt++) {
    const problems: string[] = [];
    try {
      await readAndCompare(cfg, gh, problems);
      return { ok: problems.length === 0, problems, checked_at: nowIso };
    } catch (e) {
      last = e;
      // A drift seen before the error is the verdict: never retried into a pass.
      if (problems.length) return { ok: false, problems: [...problems, `could not finish reading the runner group (${e instanceof Error ? e.message : "error"})`], checked_at: nowIso };
    }
  }
  return { ok: false, problems: [`could not read the runner group (${last instanceof Error ? last.message : "error"})`], checked_at: nowIso };
}

/** Is minting allowed right now, given the stored verdict? No verdict, a bad one or a stale one: no. */
export function mintingAllowed(v: Verdict | null, nowMs: number): { allowed: boolean; reason: string } {
  if (!v) return { allowed: false, reason: "the watchdog hasn't checked the runner group yet" };
  if (!v.ok) return { allowed: false, reason: "the runner group drifted from config/runner-group.json" };
  const age = (nowMs - Date.parse(v.checked_at)) / 1000;
  if (!(age >= -60 && age <= STALE_AFTER_S)) return { allowed: false, reason: "the watchdog's last check is stale" };
  return { allowed: true, reason: "" };
}
