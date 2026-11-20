/**
 * @sdrr/agent: the root `sdrr-agent` service on each enrolled machine, and
 * the machine-side operations the CLI calls (enroll, status, pause, resume,
 * isolate --test, cache purge, remove).
 *
 *   agent.ts      slot loops + heartbeat, log upload and image refresh
 *   job.ts        one job: preflight (rules, self-test, disk, image, runner
 *                 deadline) -> JIT -> fresh hardened container -> spool -> wipe
 *   checks.ts     re-apply + verify nft rules; run the self-test container
 *   enroll.ts     the enrollment flow (install, full self-test, key, device flow)
 *   attended.ts   rule 6 for an attended Claude Code session (process-table checks)
 *   ops.ts        status / pause / resume / isolate --test / cache purge / remove
 *   install/      the install steps, their manifest of undo actions, apply/remove
 *   broker.ts     signed, validated broker client
 *   docker.ts     the docker CLI pinned to the rack socket
 *   scratch.ts    per-job scratch; symlink-proof reads of job output
 *   spool.ts      redacted _diag spool and background upload
 *   images.ts     digest-pinned images, background pulls, runner deadline
 *   mirrors.ts    jobs' registry overrides; the mirror quota watchdog
 *   mirror-lock.ts the cross-process lock around every mirror start, quota round and purge (#27)
 *   registry.ts  leftovers sweep and signal cleanup
 *   hostfacts.ts  host network facts and controls for the self-test
 *   config.ts     agent.json and machine.key, strictly validated
 *   state.ts      paths, status file, pause flag
 *   main.ts       the service entry point
 *   net-main.ts   the net process (sdrr-agent user): machine key, broker client, status file
 *   ipc.ts        the agent socket between the two (NetLink, runNetSide)
 *   account.ts    the locked sdrr-agent system user, checked
 *   version.ts    the agent version and commit it reports
 */

export * from "./agent.ts";
export * from "./attended.ts";
export * from "./broker.ts";
export * from "./checks.ts";
export * from "./config.ts";
export * from "./docker.ts";
export * from "./enroll.ts";
export * from "./forward.ts";
export * from "./hostfacts.ts";
export * from "./images.ts";
export * from "./job.ts";
export * from "./mirrors.ts";
export * from "./mirror-lock.ts";
export * from "./ops.ts";
export * from "./redact.ts";
export * from "./safe-read.ts";
export * from "./registry.ts";
export * from "./scratch.ts";
export * from "./spool.ts";
export * from "./state.ts";
export * from "./sys.ts";
export * from "./tar.ts";
export * from "./install/ctx.ts";
export * from "./install/manifest.ts";
export * from "./install/pins.ts";
export * from "./install/run.ts";
export * from "./install/steps.ts";
export { buildAgent, mutex, netGroup, type BuildOptions, type NetSide } from "./main.ts";
export * from "./account.ts";
export * from "./ipc.ts";
export * from "./version.ts";
export { brokerUrlFrom, netSideDeps } from "./net-main.ts";
