/**
 * The Worker's environment: bindings, vars and secrets (wrangler.toml), plus
 * the small slices of the Cloudflare runtime types the broker uses.
 *
 * Why our own interfaces instead of @cloudflare/workers-types: the broker
 * needs a handful of methods, and writing them down keeps the dependency
 * tree (and the supply chain of the most valuable component) empty. The
 * shapes follow Cloudflare's documented D1 and R2 Worker APIs; tests run the
 * real SQL against a D1-shaped wrapper over SQLite (test/helpers/d1.ts).
 */

// ---------------------------------------------------------------- D1

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: { changes: number; last_row_id: number };
}

export interface D1PreparedStatement {
  bind(...values: Array<string | number | null>): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /** Runs the statements in one transaction (all or nothing). */
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}

// ---------------------------------------------------------------- R2

export interface R2ObjectBody {
  key: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  customMetadata?: Record<string, string>;
}

export interface R2Bucket {
  put(key: string, value: ArrayBuffer | Uint8Array, options?: {
    httpMetadata?: { contentType?: string };
    customMetadata?: Record<string, string>;
  }): Promise<unknown>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
}

// ---------------------------------------------------------------- Worker runtime

export interface ScheduledController { scheduledTime: number; cron: string }
export interface ExecutionContext { waitUntil(p: Promise<unknown>): void }

// ---------------------------------------------------------------- the broker's env

export interface Env {
  DB: D1Database;
  LOGS: R2Bucket;

  // vars (public, in wrangler.toml)
  /** The GitHub App's numeric id (JWT issuer). */
  GITHUB_APP_ID: string;
  /** The App's installation id on Saturday-Drive. */
  GITHUB_INSTALLATION_ID: string;
  /** The App's client id: public, handed to the CLI for the device flow. */
  GITHUB_CLIENT_ID: string;
  /** Expected `aud` of OIDC tokens on /capacity. Default: "sdrr-broker" (a dedicated audience). */
  CAPACITY_AUDIENCE?: string;
  /** Saturday-Drive's numeric org id (checked against OIDC repository_owner_id). Unset: /capacity refuses. */
  GITHUB_ORG_ID?: string;
  /**
   * Optional JSON array of workflow refs the runner group must be restricted
   * to (watchdog). Unset: workflow restriction isn't compared.
   */
  RUNNER_GROUP_RESTRICTED_WORKFLOWS?: string;
  /** Global ceiling of open rack runners (default 50). */
  MAX_RACK_RUNNERS?: string;

  // secrets (`wrangler secret put`, never in the repo)
  /** The App private key, PKCS#8 PEM (convert GitHub's PKCS#1 download once). */
  GITHUB_APP_PRIVATE_KEY: string;
  /** Optional Slack-compatible incoming webhook for admin alerts. */
  ALERT_WEBHOOK_URL?: string;
}
