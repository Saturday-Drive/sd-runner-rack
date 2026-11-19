/**
 * @sdrr/broker: the Cloudflare Worker entry point (option A, ARCHITECTURE
 * "Broker implementation"). A thin adapter: it builds the dependencies from
 * the Worker's bindings and secrets and hands requests and cron ticks to the
 * core in app.ts.
 *
 * config/runner-group.json is bundled at deploy time. The broker deploys
 * only from `main` (ADMIN-SETUP §6), so the watchdog compares the live group
 * with the reviewed file, never with anything a request could supply.
 */

import { validateRunnerGroupConfig, type RunnerGroupConfig } from "@sdrr/shared";
import runnerGroupJson from "../../config/runner-group.json" with { type: "json" };
import { Broker, type Deps } from "./app.ts";
import { WebhookAlerter } from "./alerts.ts";
import type { Env, ExecutionContext, ScheduledController } from "./env.ts";
import { GitHubClient, type Fetch } from "./github.ts";
import { DEFAULT_AUDIENCE, JwksCache } from "./oidc.ts";
import { Store } from "./store.ts";

/** The bundled runner-group config. An invalid file throws at startup: the Worker refuses to run. */
export function loadRunnerGroupConfig(raw: unknown = runnerGroupJson): RunnerGroupConfig {
  const v = validateRunnerGroupConfig(raw);
  if (!v.ok) throw new Error(`config/runner-group.json is invalid: ${v.error}`);
  return v.value;
}

/** RUNNER_GROUP_RESTRICTED_WORKFLOWS → a list, or null when unset. Malformed: throw (the Worker refuses to run). */
export function parseRestrictedWorkflows(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === "") return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new Error("RUNNER_GROUP_RESTRICTED_WORKFLOWS is not JSON"); }
  if (!Array.isArray(v) || v.length === 0 || v.length > 100 || !v.every((x) => typeof x === "string" && /^[A-Za-z0-9._/@-]{3,300}$/.test(x))) {
    throw new Error("RUNNER_GROUP_RESTRICTED_WORKFLOWS must be a non-empty JSON array of workflow refs");
  }
  return v as string[];
}

/** GITHUB_ORG_ID → a positive integer, or null when unset or malformed (/capacity then refuses). */
export function parseOrgId(raw: string | undefined): number | null {
  return raw && /^\d{1,15}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

/** One isolate keeps its JWKS and installation-token caches between requests. */
let cached: { env: Env; fetchFn: Fetch; deps: Deps } | null = null;

const globalFetch: Fetch = (i, init) => fetch(i, init);

export function makeDeps(env: Env, fetchFn: Fetch = globalFetch, now: () => Date = () => new Date()): Deps {
  // Keyed on the fetch function too, so deps built for one transport are never reused with another.
  if (cached && cached.env === env && cached.fetchFn === fetchFn) return cached.deps;
  const maxRunners = Number(env.MAX_RACK_RUNNERS ?? "50");
  const gh = new GitHubClient({
    appId: env.GITHUB_APP_ID, installationId: env.GITHUB_INSTALLATION_ID, privateKeyPem: env.GITHUB_APP_PRIVATE_KEY,
    fetch: fetchFn, nowS: () => Math.floor(now().getTime() / 1000),
  });
  const deps: Deps = {
    store: new Store(env.DB),
    github: gh,
    users: gh,
    logs: env.LOGS,
    alerts: new WebhookAlerter(env.ALERT_WEBHOOK_URL, fetchFn),
    config: loadRunnerGroupConfig(),
    jwks: new JwksCache(fetchFn),
    settings: {
      clientId: env.GITHUB_CLIENT_ID,
      audience: env.CAPACITY_AUDIENCE || DEFAULT_AUDIENCE,
      orgId: parseOrgId(env.GITHUB_ORG_ID),
      maxRackRunners: Number.isInteger(maxRunners) && maxRunners > 0 && maxRunners <= 1000 ? maxRunners : 50,
      restrictedWorkflows: parseRestrictedWorkflows(env.RUNNER_GROUP_RESTRICTED_WORKFLOWS),
    },
    now,
  };
  cached = { env, fetchFn, deps };
  return deps;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return await new Broker(makeDeps(env)).fetch(req);
  },
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(new Broker(makeDeps(env)).scheduled());
  },
};
