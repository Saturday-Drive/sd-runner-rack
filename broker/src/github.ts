/**
 * The broker's only door to GitHub.
 *
 * Broker hardening (docs/ARCHITECTURE.md): the App's "Self-hosted runners:
 * write" permission can't be narrowed, so the code narrows itself. Every call
 * goes through `call()`, which refuses any method + path that isn't on the
 * allowlist below. In particular, nothing here can change a runner group,
 * and a runner is deleted only after GitHub confirms that the runner with
 * that id has a rack name (isRackRunnerName).
 *
 * Two kinds of credentials:
 *   - the installation token (from the App JWT), scoped down when requested
 *     to INSTALLATION_TOKEN_PERMISSIONS (self-hosted runners write,
 *     metadata read, members read);
 *   - a person's user token (from the device flow), used once per request to
 *     learn who they are and whether they're in the org / admin team. Never
 *     stored, never logged.
 */

import { ADMIN_TEAM, ORG, isRackRunnerName } from "@sdrr/shared";
import { importAppKey, signAppJwt } from "./jwt.ts";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const API = "https://api.github.com";
const ORG_SEG = encodeURIComponent(ORG);
const TEAM_SEG = encodeURIComponent(ADMIN_TEAM);
/** A repo name segment: GitHub's charset, 1-100 chars, never "." or ".." (".github" is fine). Same rule as runner-group.ts. */
const REPO_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** [method, path regex, credential] — the complete list of GitHub calls the broker may make. */
const ALLOWED: ReadonlyArray<readonly [string, RegExp, "app-jwt" | "installation" | "user"]> = [
  ["POST", /^\/app\/installations\/\d+\/access_tokens$/, "app-jwt"],
  ["POST", new RegExp(`^/orgs/${ORG_SEG}/actions/runners/generate-jitconfig$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/actions/runners\\?per_page=100&page=\\d{1,3}$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/actions/runners/\\d+$`), "installation"],
  ["DELETE", new RegExp(`^/orgs/${ORG_SEG}/actions/runners/\\d+$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/actions/runner-groups/\\d+$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/actions/runner-groups/\\d+/repositories\\?per_page=100&page=\\d{1,3}$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/actions/runners/deprecations/\\d+\\.\\d+\\.\\d+$`), "installation"],
  // The watchdog: is each workflow-only repo (runner-group.json
  // workflow_repositories) still a private org repo? Read-only (Metadata:
  // read). The name rule refuses "." / ".." and anything with a slash.
  ["GET", new RegExp(`^/repos/${ORG_SEG}/(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$`), "installation"],
  // The daily "is the owner still in the org?" check (needs Members: read on the App).
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/members/[A-Za-z0-9-]{1,39}$`), "installation"],
  // A person's user token is used for exactly one call: who are you? Membership
  // and the admin team are then checked with the installation token (Members:
  // read), so they don't depend on what that user's token can see (team
  // visibility, org app restrictions). docs.github.com "Permissions required
  // for GitHub Apps", checked 2026-11-19.
  ["GET", /^\/user$/, "user"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/memberships/[A-Za-z0-9-]{1,39}$`), "installation"],
  ["GET", new RegExp(`^/orgs/${ORG_SEG}/teams/${TEAM_SEG}/memberships/[A-Za-z0-9-]{1,39}$`), "installation"],
];

export class GitHubRefused extends Error {}
export class GitHubError extends Error {
  readonly status: number;
  constructor(status: number, what: string) {
    // `what` is a fixed description; GitHub's response body is never included.
    super(`GitHub ${what}: HTTP ${status}`);
    this.status = status;
  }
}

export interface Runner { id: number; name: string; status: string; busy: boolean; labels: string[]; runner_group_id?: number; version?: string }
export interface RunnerGroup {
  id: number; name: string; visibility: string; allows_public_repositories: boolean;
  restricted_to_workflows: boolean; selected_workflows: string[];
}
export interface GroupRepo { full_name: string; private: boolean }
/** An org repo as GET /repos answers it (only the fields the watchdog checks). */
export interface OrgRepo { full_name: string; private: boolean; visibility: string; owner_login: string }
export interface Deprecation { runner_version: string; registration_deprecates_at: string | null; runtime_deprecates_at: string | null }

/** What the broker needs from GitHub. The real implementation is below; tests use it with a fake fetch. */
export interface GitHubApp {
  generateJitConfig(name: string, runnerGroupId: number, labels: string[]): Promise<{ runnerId: number; encodedJitConfig: string }>;
  listRunners(): Promise<Runner[]>;
  getRunner(id: number): Promise<Runner | null>;
  /** Deletes only a runner whose current name (as GitHub reports it) is a rack name. */
  deleteRackRunner(id: number): Promise<"deleted" | "gone">;
  getRunnerGroup(id: number): Promise<RunnerGroup>;
  listRunnerGroupRepos(id: number): Promise<GroupRepo[]>;
  /** A repo in the org by name, or null when GitHub says 404 (missing, or not visible to the App). */
  getOrgRepo(name: string): Promise<OrgRepo | null>;
  runnerDeprecation(version: string): Promise<Deprecation>;
  /**
   * Is this login an org member right now? (installation token: the owner
   * isn't there to lend a token). "not_member" only on a definitive answer
   * (see ownerMembership below); anything ambiguous is "unknown", never
   * "not_member", because "not_member" locks the machine out for good.
   */
  ownerMembership(login: string): Promise<Membership>;
}

/** The owner check's answer. Only "not_member" may ever lead to markOwnerLeft. */
export type Membership = "member" | "not_member" | "unknown";

/**
 * What the broker asks for in every installation token (#40 S1). `members:
 * read` is what the membership checks (ownerMembership, isOrgMember,
 * isAdmin) need: docs.github.com "Permissions required for GitHub Apps",
 * Organization permissions for "Members" (read) lists GET
 * /orgs/{org}/members/{username}, /orgs/{org}/memberships/{username} and
 * /orgs/{org}/teams/{team_slug}/memberships/{username}. Without it they fail.
 * The App itself must hold each of these (ADMIN-SETUP §1), or GitHub refuses
 * the token and the broker gets no token at all (fail closed).
 */
export const INSTALLATION_TOKEN_PERMISSIONS = Object.freeze({
  organization_self_hosted_runners: "write",
  metadata: "read",
  members: "read",
});

export interface GitHubUsers {
  /** Login of the token's user, or null if the token is invalid. */
  login(userToken: string): Promise<string | null>;
  /** Active (not merely invited) org member? Checked with the installation token. */
  isOrgMember(login: string): Promise<boolean>;
  /** Active member of the runner-rack-admins team? Checked with the installation token. */
  isAdmin(login: string): Promise<boolean>;
}

export interface GitHubOptions {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  fetch?: Fetch;
  nowS?: () => number;
}

function asRunner(r: unknown): Runner {
  const o = r as Record<string, unknown>;
  if (typeof o?.["id"] !== "number" || typeof o["name"] !== "string" || typeof o["status"] !== "string" || typeof o["busy"] !== "boolean") {
    throw new GitHubError(200, "returned an unexpected runner shape");
  }
  const labels = Array.isArray(o["labels"]) ? (o["labels"] as Array<{ name?: unknown }>).map((l) => String(l?.name ?? "")) : [];
  return { id: o["id"], name: o["name"], status: o["status"], busy: o["busy"], labels,
    ...(typeof o["runner_group_id"] === "number" ? { runner_group_id: o["runner_group_id"] } : {}),
    ...(typeof o["version"] === "string" ? { version: o["version"] } : {}) };
}

export class GitHubClient implements GitHubApp, GitHubUsers {
  private readonly o: Required<Omit<GitHubOptions, "fetch" | "nowS">>;
  private readonly fetchFn: Fetch;
  private readonly nowS: () => number;
  private key: CryptoKey | null = null;
  /** `permissions`: what GitHub says the token was granted (its answer's `permissions`), null when it didn't say. */
  private token: { value: string; expiresAtS: number; permissions: Record<string, string> | null } | null = null;

  constructor(o: GitHubOptions) {
    this.o = { appId: o.appId, installationId: o.installationId, privateKeyPem: o.privateKeyPem };
    this.fetchFn = o.fetch ?? ((i, init) => fetch(i, init));
    this.nowS = o.nowS ?? (() => Math.floor(Date.now() / 1000));
    if (!/^\d+$/.test(this.o.appId) || !/^\d+$/.test(this.o.installationId)) throw new Error("GitHub App id and installation id must be numeric");
  }

  /** The single exit to GitHub. Refuses anything off the allowlist before any network I/O. */
  async call(method: string, path: string, credential: "app-jwt" | "installation" | "user", body?: unknown, userToken?: string): Promise<Response> {
    const rule = ALLOWED.find(([m, re]) => m === method && re.test(path));
    if (!rule) throw new GitHubRefused(`refused: ${method} ${path} is not an allowed GitHub call`);
    if (rule[2] !== credential) throw new GitHubRefused(`refused: ${method} ${path} needs ${rule[2]} credentials`);
    let auth: string;
    if (credential === "app-jwt") auth = `Bearer ${await this.appJwt()}`;
    else if (credential === "installation") auth = `Bearer ${await this.installationToken()}`;
    else {
      if (!userToken) throw new GitHubRefused("refused: user call without a user token");
      auth = `Bearer ${userToken}`;
    }
    const res = await this.fetchFn(API + path, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "sd-runner-rack-broker",
        authorization: auth,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // workerd refuses redirect: "error" ("use manual and check the status
      // code"). Never follow a redirect; any 3xx is a failure.
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) throw new GitHubError(res.status, "redirected the call (not followed)");
    return res;
  }

  private async appJwt(): Promise<string> {
    this.key ??= await importAppKey(this.o.privateKeyPem);
    return await signAppJwt(this.key, this.o.appId, this.nowS());
  }

  /**
   * Cached until a minute before it expires; scoped to exactly
   * INSTALLATION_TOKEN_PERMISSIONS: self-hosted runners, read-only
   * repository metadata (the watchdog's workflow-repository check, GET
   * /repos) and read-only members (the membership checks).
   */
  private async installationToken(): Promise<string> {
    const now = this.nowS();
    if (this.token && this.token.expiresAtS - 60 > now) return this.token.value;
    const r = await this.call("POST", `/app/installations/${this.o.installationId}/access_tokens`, "app-jwt",
      { permissions: { ...INSTALLATION_TOKEN_PERMISSIONS } });
    if (r.status !== 201) throw new GitHubError(r.status, "refused an installation token");
    const j = (await r.json()) as { token?: unknown; expires_at?: unknown; permissions?: unknown };
    if (typeof j.token !== "string" || typeof j.expires_at !== "string") throw new GitHubError(r.status, "returned a malformed installation token");
    const p = j.permissions;
    const permissions = p && typeof p === "object" && !Array.isArray(p)
      ? Object.fromEntries(Object.entries(p as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"))
      : null;
    this.token = { value: j.token, expiresAtS: Math.floor(Date.parse(j.expires_at) / 1000), permissions };
    return j.token;
  }

  /** Does the current installation token carry Members read (as GitHub reported when it issued it)? */
  private async tokenHasMembers(): Promise<boolean> {
    await this.installationToken();
    const m = this.token?.permissions?.["members"];
    return m === "read" || m === "write";
  }

  // ---------------------------------------------------------------- GitHubApp

  async generateJitConfig(name: string, runnerGroupId: number, labels: string[]): Promise<{ runnerId: number; encodedJitConfig: string }> {
    if (!isRackRunnerName(name)) throw new GitHubRefused(`refused: ${name} is not a rack runner name`);
    const r = await this.call("POST", `/orgs/${ORG_SEG}/actions/runners/generate-jitconfig`, "installation",
      { name, runner_group_id: runnerGroupId, labels, work_folder: "_work" });
    if (r.status !== 201) throw new GitHubError(r.status, "refused a JIT config");
    const j = (await r.json()) as { runner?: unknown; encoded_jit_config?: unknown };
    const runner = asRunner(j.runner);
    if (typeof j.encoded_jit_config !== "string" || runner.name !== name) throw new GitHubError(r.status, "returned a malformed JIT config");
    return { runnerId: runner.id, encodedJitConfig: j.encoded_jit_config };
  }

  async listRunners(): Promise<Runner[]> {
    const out: Runner[] = [];
    for (let page = 1; page <= 50; page++) {
      const r = await this.call("GET", `/orgs/${ORG_SEG}/actions/runners?per_page=100&page=${page}`, "installation");
      if (r.status !== 200) throw new GitHubError(r.status, "refused the runner list");
      const j = (await r.json()) as { runners?: unknown[] };
      const batch = (j.runners ?? []).map(asRunner);
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  async getRunner(id: number): Promise<Runner | null> {
    const r = await this.call("GET", `/orgs/${ORG_SEG}/actions/runners/${id}`, "installation");
    if (r.status === 404) return null;
    if (r.status !== 200) throw new GitHubError(r.status, "refused a runner lookup");
    return asRunner(await r.json());
  }

  async deleteRackRunner(id: number): Promise<"deleted" | "gone"> {
    // Look the runner up by id first: delete by id, but only after GitHub
    // itself says this id belongs to a rack-named runner.
    const current = await this.getRunner(id);
    if (!current) return "gone";
    if (!isRackRunnerName(current.name)) throw new GitHubRefused(`refused: runner ${id} (${current.name}) is not a rack runner`);
    const r = await this.call("DELETE", `/orgs/${ORG_SEG}/actions/runners/${id}`, "installation");
    if (r.status === 404) return "gone";
    if (r.status !== 204) throw new GitHubError(r.status, "refused a runner delete");
    return "deleted";
  }

  async getRunnerGroup(id: number): Promise<RunnerGroup> {
    const r = await this.call("GET", `/orgs/${ORG_SEG}/actions/runner-groups/${id}`, "installation");
    if (r.status !== 200) throw new GitHubError(r.status, "refused the runner group");
    const j = (await r.json()) as Record<string, unknown>;
    if (typeof j["id"] !== "number" || typeof j["name"] !== "string" || typeof j["visibility"] !== "string" || typeof j["allows_public_repositories"] !== "boolean") {
      throw new GitHubError(200, "returned an unexpected runner group shape");
    }
    const wf = j["selected_workflows"];
    return {
      id: j["id"], name: j["name"], visibility: j["visibility"], allows_public_repositories: j["allows_public_repositories"],
      restricted_to_workflows: j["restricted_to_workflows"] === true,
      selected_workflows: Array.isArray(wf) ? wf.filter((x): x is string => typeof x === "string") : [],
    };
  }

  async listRunnerGroupRepos(id: number): Promise<GroupRepo[]> {
    const out: GroupRepo[] = [];
    for (let page = 1; page <= 10; page++) {
      const r = await this.call("GET", `/orgs/${ORG_SEG}/actions/runner-groups/${id}/repositories?per_page=100&page=${page}`, "installation");
      if (r.status !== 200) throw new GitHubError(r.status, "refused the runner group repositories");
      const j = (await r.json()) as { repositories?: Array<Record<string, unknown>> };
      const batch = (j.repositories ?? []).map((x) => {
        if (typeof x["full_name"] !== "string" || typeof x["private"] !== "boolean") throw new GitHubError(200, "returned an unexpected repository shape");
        return { full_name: x["full_name"], private: x["private"] };
      });
      out.push(...batch);
      if (batch.length < 100) break;
    }
    return out;
  }

  async getOrgRepo(name: string): Promise<OrgRepo | null> {
    if (!REPO_NAME.test(name)) throw new GitHubRefused("refused: bad repository name");
    const r = await this.call("GET", `/repos/${ORG_SEG}/${name}`, "installation");
    if (r.status === 404) return null;
    if (r.status !== 200) throw new GitHubError(r.status, "refused the repository lookup");
    const j = (await r.json()) as Record<string, unknown>;
    const owner = j["owner"] as Record<string, unknown> | null | undefined;
    if (typeof j["full_name"] !== "string" || typeof j["private"] !== "boolean" || typeof owner?.["login"] !== "string") {
      throw new GitHubError(200, "returned an unexpected repository shape");
    }
    return {
      full_name: j["full_name"], private: j["private"],
      visibility: typeof j["visibility"] === "string" ? j["visibility"] : "", owner_login: owner["login"],
    };
  }

  async runnerDeprecation(version: string): Promise<Deprecation> {
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new GitHubRefused("refused: bad runner version");
    const r = await this.call("GET", `/orgs/${ORG_SEG}/actions/runners/deprecations/${version}`, "installation");
    if (r.status !== 200) throw new GitHubError(r.status, "refused the runner deprecation lookup");
    const j = (await r.json()) as Record<string, unknown>;
    const d = (k: string) => (typeof j[k] === "string" ? (j[k] as string) : null);
    return { runner_version: version, registration_deprecates_at: d("registration_deprecates_at"), runtime_deprecates_at: d("runtime_deprecates_at") };
  }

  /**
   * The daily owner check (#40 S1). "not_member" locks the machine out for
   * good (markOwnerLeft), so it needs a definitive answer, all of:
   *   1. GET /orgs/{org}/members/{login} answers 404 (documented: "Not Found
   *      if requester is an organization member and user is not a member");
   *   2. the installation token provably holds Members read: GitHub listed
   *      `members` in the `permissions` it granted the token. Without that,
   *      a 404 (or 403) may only mean the token can't see members: GitHub's
   *      docs don't say which status a missing permission gets (🔶);
   *   3. GET /orgs/{org}/memberships/{login} agrees: 404, or a state other
   *      than "active" (an invitation is not membership).
   * 204 is "member". Every other answer (403, 5xx, a contradiction between
   * the two endpoints, a token without Members) is "unknown": the caller
   * fails closed without locking anyone out, alerts, and asks again later.
   * A redirect still throws (call() never follows one); so do GitHub errors
   * on the token itself. The caller treats a throw like "unknown".
   */
  async ownerMembership(login: string): Promise<Membership> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new GitHubRefused("refused: bad login");
    const r = await this.call("GET", `/orgs/${ORG_SEG}/members/${login}`, "installation");
    if (r.status === 204) return "member";
    if (r.status !== 404) return "unknown";
    if (!(await this.tokenHasMembers())) return "unknown";
    const m = await this.call("GET", `/orgs/${ORG_SEG}/memberships/${login}`, "installation");
    if (m.status === 404) return "not_member";
    if (m.status !== 200) return "unknown";
    const j = (await m.json()) as { state?: unknown };
    if (j.state === "active") return "unknown"; // the two endpoints disagree: never a lockout
    return typeof j.state === "string" ? "not_member" : "unknown";
  }

  // ---------------------------------------------------------------- GitHubUsers

  async login(userToken: string): Promise<string | null> {
    const r = await this.call("GET", "/user", "user", undefined, userToken);
    if (r.status === 401 || r.status === 403) return null;
    if (r.status !== 200) throw new GitHubError(r.status, "refused the user lookup");
    const j = (await r.json()) as { login?: unknown };
    return typeof j.login === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(j.login) ? j.login : null;
  }

  async isOrgMember(login: string): Promise<boolean> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new GitHubRefused("refused: bad login");
    const r = await this.call("GET", `/orgs/${ORG_SEG}/memberships/${login}`, "installation");
    if (r.status === 404) return false;
    if (r.status !== 200) throw new GitHubError(r.status, "refused the org membership lookup");
    const j = (await r.json()) as { state?: unknown };
    return j.state === "active"; // "pending" = invited, not yet a member
  }

  async isAdmin(login: string): Promise<boolean> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) throw new GitHubRefused("refused: bad login");
    const r = await this.call("GET", `/orgs/${ORG_SEG}/teams/${TEAM_SEG}/memberships/${login}`, "installation");
    if (r.status === 404) return false;
    if (r.status !== 200) throw new GitHubError(r.status, "refused the admin team lookup");
    const j = (await r.json()) as { state?: unknown };
    return j.state === "active";
  }
}
