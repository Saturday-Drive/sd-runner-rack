/**
 * @sdrr/broker: the Cloudflare Worker entry point (option A, ARCHITECTURE
 * "Broker implementation"). A thin adapter: it builds the dependencies from
 * the Worker's bindings and secrets and hands requests and cron ticks to the
 * core in app.ts.
 *
 * config/runner-group.json is bundled at deploy time. The broker deploys
 * only from `main` (ADMIN-SETUP §6), so the watchdog compares the live group
 * with the reviewed file, never with anything a request could supply.
 *
 * config/rack.json is bundled the same way: /jit compares every machine's
 * reported rack config hash and agent version with it (one rack
 * configuration, @sdrr/shared rack-config.ts), so a machine and the broker
 * agree only when both come from the same reviewed main.
 */

import { validateRunnerGroupConfig, type RunnerGroupConfig } from "@sdrr/shared";
import runnerGroupJson from "../../config/runner-group.json" with { type: "json" };
import rackJson from "../../config/rack.json" with { type: "json" };
import { Broker, type Deps } from "./app.ts";
import { envProblems } from "./config-check.ts";
import { fail } from "./http.ts";
import { WebhookAlerter } from "./alerts.ts";
import type { Env, ExecutionContext, ScheduledController } from "./env.ts";
import { GitHubClient, type Fetch } from "./github.ts";
import { DEFAULT_AUDIENCE, JwksCache } from "./oidc.ts";
import { Store } from "./store.ts";
import { IsolateCache } from "./cache.ts";

/** The bundled runner-group config. An invalid file throws at startup: the Worker refuses to run. */
export function loadRunnerGroupConfig(raw: unknown = runnerGroupJson): RunnerGroupConfig {
  const v = validateRunnerGroupConfig(raw);
  if (!v.ok) throw new Error(`config/runner-group.json is invalid: ${v.error}`);
  return v.value;
}

/** GITHUB_ORG_ID → a positive integer, or null when unset or malformed (/capacity then refuses). */
export function parseOrgId(raw: string | undefined): number | null {
  return raw && /^\d{1,15}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

/** One isolate keeps its JWKS, installation-token, verdict and runner-list caches between requests. */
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
    rackConfig: rackJson,
    jwks: new JwksCache(fetchFn),
    settings: {
      clientId: env.GITHUB_CLIENT_ID,
      audience: env.CAPACITY_AUDIENCE || DEFAULT_AUDIENCE,
      orgId: parseOrgId(env.GITHUB_ORG_ID),
      maxRackRunners: Number.isInteger(maxRunners) && maxRunners > 0 && maxRunners <= 1000 ? maxRunners : 50,
    },
    now,
    cache: new IsolateCache(),
  };
  cached = { env, fetchFn, deps };
  return deps;
}

/**
 * Fail closed on an unconfigured deploy (config-check.ts): while any env
 * value is a REPLACE_WITH_ placeholder or a required one is missing, every
 * request gets 503 `not_configured` (the setting names only, never values)
 * and the cron does nothing: no JIT config, no GitHub call.
 */
function notConfigured(env: Env): Response | null {
  const p = envProblems(env as unknown as Record<string, unknown>);
  return p.length ? fail(503, "not_configured", `the broker isn't configured (broker/wrangler.toml and secrets): ${p.join("; ")}`.slice(0, 500)) : null;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return notConfigured(env) ?? await new Broker(makeDeps(env)).fetch(req);
  },
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (notConfigured(env)) return;
    ctx.waitUntil(new Broker(makeDeps(env)).scheduled());
  },
};
