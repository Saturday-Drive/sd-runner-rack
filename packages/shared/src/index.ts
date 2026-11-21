/**
 * @sdrr/shared: the contract between the CLI, the agent and the broker.
 *
 * Runtime-neutral on purpose: this package must run unchanged in Node 22 and
 * in a Cloudflare Worker, so it uses only Web platform APIs (WebCrypto,
 * TextEncoder, btoa/atob) and never imports `node:*`. tsconfig.contract.json
 * type-checks it with the WebWorker lib and no Node types to enforce that.
 */

export * from "./constants.ts";
export * from "./encoding.ts";
export * from "./validate.ts";
export * from "./labels.ts";
export * from "./status.ts";
export * from "./agent-status.ts";
export * from "./signing.ts";
export * from "./api.ts";
export * from "./runner-group.ts";
export * from "./keys.ts";
export * from "./rack-config.ts";
export * from "./ipc.ts";
export * from "./jit.ts";
