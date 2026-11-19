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
}

const workflowRef = str({
  min: 3, max: 300,
  pattern: new RegExp(`^${ORG}/[A-Za-z0-9._-]{1,100}/\\.github/workflows/[A-Za-z0-9._-]{1,100}\\.ya?ml@[A-Za-z0-9._/-]{1,150}$`),
});

const repoName = str({ min: 3, max: 140, pattern: new RegExp(`^${ORG}/[A-Za-z0-9._-]{1,100}$`) });

const shape: Validator<RunnerGroupConfig> = objectWithOptional(
  {
    $comment: str({ max: 2000 }),
    name: literal(RUNNER_GROUP_NAME),
    group_id: nullable(int({ min: 1 })),
    visibility: literal("selected"),
    allows_public_repositories: literal(false),
    repositories: array(repoName, { max: 500, unique: true }),
    restricted_workflows: array(workflowRef, { min: 1, max: 100, unique: true }),
  },
  ["$comment", "restricted_workflows"],
) as Validator<RunnerGroupConfig>;

export function validateRunnerGroupConfig(v: unknown): Result<RunnerGroupConfig> {
  const r = shape(v);
  if (!r.ok) return r;
  // Case-insensitive uniqueness: GitHub repo names aren't case-sensitive.
  const lower = r.value.repositories.map((x) => x.toLowerCase());
  if (new Set(lower).size !== lower.length) return err("repositories: duplicate (case-insensitive)");
  // A restricted workflow must live in one of the group's repositories.
  for (const w of r.value.restricted_workflows ?? []) {
    const repo = w.split("/.github/")[0]!.toLowerCase();
    if (!lower.includes(repo)) return err(`restricted_workflows: ${w} is not in a listed repository`);
  }
  return ok(r.value);
}

/** The watchdog may only let minting continue when the group id is known. */
export function runnerGroupConfigured(c: RunnerGroupConfig): c is RunnerGroupConfig & { group_id: number } {
  return c.group_id !== null;
}
