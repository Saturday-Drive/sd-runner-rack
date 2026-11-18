/**
 * @sdrr/agent: placeholder (milestone M4).
 *
 * The root `sdrr-agent` service on each enrolled machine: checks isolation, runs the self-test, asks the broker for one JIT config per slot, runs one job per fresh container, wipes it, spools and uploads `_diag` logs in the background.
 *
 * It imports the contract so the workspace wiring is exercised by CI from
 * day one; the real code replaces this file.
 */

import { RUNNER_GROUP_NAME } from "@sdrr/shared";

export const WORKSPACE = "@sdrr/agent";
export const RUNNER_GROUP = RUNNER_GROUP_NAME;
