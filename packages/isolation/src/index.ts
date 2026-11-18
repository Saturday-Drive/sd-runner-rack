/**
 * @sdrr/isolation: placeholder (milestone M2, M4).
 *
 * Layer-1 network isolation (nftables `inet sdrr` for `sdrr0` / `sdrr-svc`), the hardened job-container spec, the rack Docker Engine settings, and the discovery self-test (`sdrr isolate --test`). Grows out of bench/isolation and bench/container/selftest.ts.
 *
 * It imports the contract so the workspace wiring is exercised by CI from
 * day one; the real code replaces this file.
 */

import { RUNNER_GROUP_NAME } from "@sdrr/shared";

export const WORKSPACE = "@sdrr/isolation";
export const RUNNER_GROUP = RUNNER_GROUP_NAME;
