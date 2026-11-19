/**
 * The expected state of the `sd-runner-rack` runner group, kept in
 * config/runner-group.json and changed only by reviewed PR (ADMIN-SETUP §3).
 * The broker's watchdog compares the real group with it every 5 minutes and
 * stops minting JIT configs on any drift (ARCHITECTURE "Broker hardening").
 *
 * `group_id: null` means the group hasn't been created/recorded yet: the
 * watchdog treats that as "not configured" and keeps the rack paused.
 */

import { ORG, RUNNER_GROUP_NAME } from "./constants.ts";
import { array, err, literal, nullable, int, objectWithOptional, ok, str, type Result, type Validator } from "./validate.ts";

export interface RunnerGroupConfig {
  $comment?: string;
  name: typeof RUNNER_GROUP_NAME;
  group_id: number | null;
  visibility: "selected";
  allows_public_repositories: false;
  /** `owner/name`, all in the Saturday-Drive org, all private (checked by the watchdog live). */
  repositories: string[];
  /**
   * Optional (THREAT-MODEL rule 3): when present, the group must be
   * restricted to exactly these workflow refs
   * (`Saturday-Drive/<repo>/.github/workflows/<file>.yml@<ref>`), and the
   * watchdog pauses minting on any difference. Absent = not checked.
   */
  restricted_workflows?: string[];
  /**
   * Optional: org repos that only HOST a restricted (reusable) workflow and
   * are deliberately NOT in `repositories`, e.g. `Saturday-Drive/nf-workflows`
   * for rack-unit.yml (docs/WP-TESTING.md 2.2). GitHub gives the group only
   * to jobs defined in a selected workflow, run for a repo that has access to
   * the group, so the workflow repo's own workflows never get it. Each entry
   * must host at least one restricted workflow, and every restricted workflow
   * there must be pinned to `@refs/heads/main` or a full commit SHA. The
   * watchdog checks each entry live on every run: it must exist, be visible
   * to the App, belong to the org and be private, or minting stops.
   */
  workflow_repositories?: string[];
}

const workflowRef = str({
  min: 3, max: 300,
  pattern: new RegExp(`^${ORG}/[A-Za-z0-9._-]{1,100}/\\.github/workflows/[A-Za-z0-9._-]{1,100}\\.ya?ml@[A-Za-z0-9._/-]{1,150}$`),
});

/** The only refs a workflow in a `workflow_repositories` repo may be pinned to: main, or a full commit SHA. */
const CROSS_REPO_REF = /@(?:refs\/heads\/main|[0-9a-f]{40})$/;

// GitHub's repo-name charset; never "." or ".." (".github" is a real repo name). The broker's
// GET /repos allowlist uses the same rule (broker/src/github.ts REPO_NAME).
const repoName = str({ min: 3, max: 140, pattern: new RegExp(`^${ORG}/(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$`) });

const shape: Validator<RunnerGroupConfig> = objectWithOptional(
  {
    $comment: str({ max: 2000 }),
    name: literal(RUNNER_GROUP_NAME),
    group_id: nullable(int({ min: 1 })),
    visibility: literal("selected"),
    allows_public_repositories: literal(false),
    repositories: array(repoName, { max: 500, unique: true }),
    restricted_workflows: array(workflowRef, { min: 1, max: 100, unique: true }),
    workflow_repositories: array(repoName, { min: 1, max: 20, unique: true }),
  },
  ["$comment", "restricted_workflows", "workflow_repositories"],
) as Validator<RunnerGroupConfig>;

/** The repo part (`saturday-drive/<name>`) of a workflow ref, lowercased. */
export function workflowRepo(ref: string): string {
  // The first two path segments (owner/name). Not a split on "/.github/": the
  // repo itself may be named .github (Saturday-Drive/.github/.github/workflows/x.yml).
  return ref.split("/").slice(0, 2).join("/").toLowerCase();
}

export function validateRunnerGroupConfig(v: unknown): Result<RunnerGroupConfig> {
  const r = shape(v);
  if (!r.ok) return r;
  // Case-insensitive uniqueness: GitHub repo names aren't case-sensitive.
  const lower = r.value.repositories.map((x) => x.toLowerCase());
  if (new Set(lower).size !== lower.length) return err("repositories: duplicate (case-insensitive)");
  const wfRepos = (r.value.workflow_repositories ?? []).map((x) => x.toLowerCase());
  if (new Set(wfRepos).size !== wfRepos.length) return err("workflow_repositories: duplicate (case-insensitive)");
  // A workflow-only repo is never also a group repo: listing it in both would
  // hide that its own jobs get the group.
  for (const w of wfRepos) if (lower.includes(w)) return err(`workflow_repositories: ${w} is also in repositories`);
  if (wfRepos.length > 0 && !r.value.restricted_workflows) return err("workflow_repositories needs restricted_workflows");
  // A restricted workflow must live in one of the group's repositories, or in
  // an explicitly listed workflow repository with an exact ref.
  const used = new Set<string>();
  for (const w of r.value.restricted_workflows ?? []) {
    const repo = workflowRepo(w);
    if (lower.includes(repo)) continue;
    if (!wfRepos.includes(repo)) return err(`restricted_workflows: ${w} is not in a listed repository or workflow repository`);
    if (!CROSS_REPO_REF.test(w)) return err(`restricted_workflows: ${w} is in a workflow repository, so it must be pinned to @refs/heads/main or a full commit SHA`);
    used.add(repo);
  }
  for (const w of wfRepos) if (!used.has(w)) return err(`workflow_repositories: ${w} hosts none of the restricted_workflows`);
  return ok(r.value);
}

/** The watchdog may only let minting continue when the group id is known. */
export function runnerGroupConfigured(c: RunnerGroupConfig): c is RunnerGroupConfig & { group_id: number } {
  return c.group_id !== null;
}
