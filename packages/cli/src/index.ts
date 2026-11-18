#!/usr/bin/env node
/**
 * @sdrr/cli: placeholder (milestone M1, M4).
 *
 * The `sdrr` command a person runs: doctor, scan, enroll, status, pause, resume, remove, isolate --test, cache purge. Scan and enroll refuse to run without a TTY or inside CI (THREAT-MODEL rule 6).
 *
 * It imports the contract so the workspace wiring is exercised by CI from
 * day one; the real code replaces this file.
 */

import { RUNNER_GROUP_NAME } from "@sdrr/shared";

export const WORKSPACE = "@sdrr/cli";
export const RUNNER_GROUP = RUNNER_GROUP_NAME;
