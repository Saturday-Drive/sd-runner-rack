/**
 * @sdrr/scanner: placeholder (milestone M1).
 *
 * `sdrr scan`: read-only discovery of candidate machines on the person's own network, ported from New0/deviceRack `packages/scanner`. Reports only; never connects with credentials or changes anything.
 *
 * It imports the contract so the workspace wiring is exercised by CI from
 * day one; the real code replaces this file.
 */

import { RUNNER_GROUP_NAME } from "@sdrr/shared";

export const WORKSPACE = "@sdrr/scanner";
export const RUNNER_GROUP = RUNNER_GROUP_NAME;
