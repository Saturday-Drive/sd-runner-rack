/**
 * @sdrr/broker: placeholder (milestone M3).
 *
 * The rack broker (option A) on Cloudflare Workers + D1 (+ R2 for logs): enrollment with admin approval, JIT configs, revoke, /capacity, /logs, and the 5-minute runner-group watchdog. The only holder of the GitHub App key.
 *
 * It imports the contract so the workspace wiring is exercised by CI from
 * day one; the real code replaces this file.
 */

import { RUNNER_GROUP_NAME } from "@sdrr/shared";

export const WORKSPACE = "@sdrr/broker";
export const RUNNER_GROUP = RUNNER_GROUP_NAME;
