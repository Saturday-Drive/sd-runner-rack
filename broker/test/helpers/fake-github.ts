/**
 * A fake GitHub at the HTTP level (it's the `fetch` the real GitHubClient
 * uses), so the client's allowlist, JWT and token handling are under test too.
 *
 * It is also a tripwire for the broker-hardening rules. Any of these is a
 * VIOLATION: recorded in `violations` and answered with an error so the
 * calling code fails as well:
 *   - any non-GET request to a runner-group endpoint;
 *   - a DELETE of a runner whose name isn't a rack runner name;
 *   - a request to any route this fake doesn't know (the broker has no
 *     business calling it);
 *   - an installation call without the current installation token, or an
 *     App JWT that doesn't verify against the App's public key.
 * Tests assert `violations` is empty at the end.
 *
 * It also models installation-token scopes (#40 S1): a token carries only
 * what the broker asked for (and the installation was granted); a Members
 * route called with a token without `members` fails (403 by default, or
 * 404: missingMembersStatus), the way GitHub refuses an under-scoped token.
 */

import { fromBase64Url, isRackRunnerName, utf8 } from "@sdrr/shared";

export interface FakeRunner { id: number; name: string; status: "online" | "offline"; busy: boolean; labels: string[]; runner_group_id: number }
/** `invited`: has a pending org invitation (GitHub membership state "pending"), not yet a member. */
export interface FakeUser { login: string; member: boolean; admin: boolean; invited?: boolean }

export const INSTALLATION_TOKEN = "fake-installation-token-1";

/**
 * What generate-jitconfig returns: shaped like GitHub's (#40: base64 JSON of
 * the runner's three config files, each base64 of a JSON object), with fake
 * values, so the agent's strict decoder accepts it end to end.
 */
const b64 = (s: string) => btoa(s);
export const FAKE_JIT_CONFIG = b64(JSON.stringify({
  ".runner": b64(JSON.stringify({ agentId: 1, agentName: "fake", poolId: 1, serverUrl: "https://example.invalid/", workFolder: "_work" })),
  ".credentials": b64(JSON.stringify({ scheme: "OAuth", data: { clientId: "fake-client" } })),
  ".credentials_rsaparams": b64(JSON.stringify({ d: "fake-jit-rsa-marker", modulus: "AQAB" })),
}));

export class FakeGitHub {
  readonly violations: string[] = [];
  readonly calls: string[] = [];
  runners = new Map<number, FakeRunner>();
  group = { id: 7, name: "sd-runner-rack", visibility: "selected", allows_public_repositories: false, restricted_to_workflows: false, selected_workflows: [] as string[] };
  /** Paths (exact) that answer with a 302 instead: the client must not follow them. */
  redirectPaths = new Set<string>();
  /** Runner ids whose DELETE fails with a 500. */
  failDeletes = new Set<number>();
  /** Path (exact, no query) → how many more times it answers 502 before working again (a transient GitHub error). */
  failTimes = new Map<string, number>();
  groupRepos: Array<{ full_name: string; private: boolean }> = [
    { full_name: "Saturday-Drive/nf-four", private: true },
    { full_name: "Saturday-Drive/ninja-forms", private: true },
  ];
  /** Repos answered by GET /repos/Saturday-Drive/<name> (the watchdog's workflow-repository check). */
  orgRepos = new Map<string, { full_name: string; private: boolean; visibility: string; owner: string }>([
    ["nf-workflows", { full_name: "Saturday-Drive/nf-workflows", private: true, visibility: "private", owner: "Saturday-Drive" }],
  ]);
  users = new Map<string, FakeUser>();
  deprecations = new Map<string, { registration_deprecates_at: string | null; runtime_deprecates_at: string | null }>();
  jwks: unknown[] = [];
  /** Set to make every installation-token call fail (GitHub down). */
  down = false;
  /** Permissions requested for the last installation token. */
  lastTokenPermissions: unknown = null;
  /**
   * What the App installation was granted (ADMIN-SETUP §1). A token request
   * may ask for these or fewer; asking for more is answered 422, GitHub's
   * documented "Validation failed" status for this endpoint (#40 S1). The
   * token carries exactly what was asked for, and its `permissions` echo
   * says so, like GitHub's answer.
   */
  installationPermissions: Record<string, string> = { organization_self_hosted_runners: "write", metadata: "read", members: "read" };
  /**
   * Test knob: the `permissions` the token answer claims, overriding the
   * echo (null: the answer has no `permissions` field). The token's real
   * scopes don't change: only what the broker is told.
   */
  tokenPermissionsAnswer: Record<string, string> | null | undefined = undefined;
  /**
   * How a Members route answers a token WITHOUT `members` (#40 S1). GitHub's
   * docs don't name the status for a missing permission (🔶): 403 "Resource
   * not accessible by integration" is the common one, but the members
   * endpoint documents only 204/302/404, so 404 is modelled too. The broker
   * must never read either as "not a member".
   */
  missingMembersStatus: 403 | 404 = 403;
  /** Test knob: scopes left out of the token although asked for and granted (a token that, for whatever reason, lacks them). */
  withheldScopes = new Set<string>();
  /** The clock token expiry is computed from (World sets it to the test clock, so a token really expires). */
  clock: () => number = () => Date.now();
  /** Scopes of the current installation token (what the last request asked for). */
  private tokenScopes: Record<string, string> = {};
  /** Answer GET /orgs/{org}/memberships/{login} with this state for these logins, whatever the user says (a contradiction between endpoints). */
  membershipStateOverride = new Map<string, string>();
  /** How many times the org-membership endpoint was asked. */
  memberLookups = 0;
  jwksFetches = 0;
  private nextId = 1000;
  private readonly appPublicKey: CryptoKey;
  private readonly appId: string;

  constructor(appPublicKey: CryptoKey, appId: string) {
    this.appPublicKey = appPublicKey;
    this.appId = appId;
  }

  /**
   * The device flow: which App client id it accepts, which user token it
   * hands out once the person "entered the code", and how many polls answer
   * authorization_pending first.
   */
  deviceFlow = { clientId: "Iv1.testclient", token: "tok-member", pendingPolls: 1, deviceCode: "fake-device-code-1", userCode: "WDJB-MJHT" };
  /** access_token polls seen (each one, pending or not). */
  devicePolls = 0;

  private deviceFlowAnswer(path: string, rawBody: string): Response {
    const j = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    let b: Record<string, unknown>;
    try { b = JSON.parse(rawBody) as Record<string, unknown>; } catch { return j({ error: "bad_request" }); }
    // Like GitHub: errors come back as 200 + {error} when JSON is asked for.
    if (b.client_id !== this.deviceFlow.clientId) return j({ error: "incorrect_client_credentials" });
    if (path === "/login/device/code") {
      return j({ device_code: this.deviceFlow.deviceCode, user_code: this.deviceFlow.userCode, verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    }
    if (b.device_code !== this.deviceFlow.deviceCode) return j({ error: "incorrect_device_code" });
    if (b.grant_type !== "urn:ietf:params:oauth:grant-type:device_code") return j({ error: "unsupported_grant_type" });
    this.devicePolls++;
    if (this.devicePolls <= this.deviceFlow.pendingPolls) return j({ error: "authorization_pending" });
    return j({ access_token: this.deviceFlow.token, token_type: "bearer", scope: "" });
  }

  addRunner(r: Omit<FakeRunner, "id" | "runner_group_id"> & { id?: number }): FakeRunner {
    const runner: FakeRunner = { id: r.id ?? this.nextId++, runner_group_id: this.group.id, ...r };
    this.runners.set(runner.id, runner);
    return runner;
  }

  private violation(msg: string): Response {
    this.violations.push(msg);
    return new Response(JSON.stringify({ message: "violation" }), { status: 418 });
  }

  private async appJwtValid(auth: string | null): Promise<boolean> {
    const m = /^Bearer ([^.]+)\.([^.]+)\.([^.]+)$/.exec(auth ?? "");
    if (!m) return false;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", this.appPublicKey, fromBase64Url(m[3]!), utf8(`${m[1]}.${m[2]}`));
    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(m[2]!))) as { iss?: string; iat?: number; exp?: number };
    return ok && claims.iss === this.appId && typeof claims.exp === "number" && typeof claims.iat === "number" && claims.exp - claims.iat <= 600;
  }

  private user(auth: string | null): FakeUser | null {
    const t = /^Bearer (.+)$/.exec(auth ?? "")?.[1];
    return t ? this.users.get(t) ?? null : null;
  }

  readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const auth = new Headers(init.headers).get("authorization");
    const path = url.pathname;
    this.calls.push(`${method} ${path}${url.search}`);
    const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (url.host === "token.actions.githubusercontent.com" && path === "/.well-known/jwks") {
      if (init.redirect !== "manual") return this.violation(`JWKS fetch without redirect: "manual"`);
      this.jwksFetches++;
      if (this.redirectPaths.has(path)) return new Response(null, { status: 302, headers: { location: "https://evil.example/jwks" } });
      return j(200, { keys: this.jwks });
    }
    // GitHub's OAuth device flow (github.com, not the API): the CLI's calls during
    // `sdrr enroll`. The broker never calls these; only a machine does.
    if (url.host === "github.com" && method === "POST" && (path === "/login/device/code" || path === "/login/oauth/access_token")) {
      return this.deviceFlowAnswer(path, String(init.body ?? ""));
    }
    if (url.host !== "api.github.com") return this.violation(`unexpected host ${url.host}`);
    if (init.redirect !== "manual") return this.violation(`fetch without redirect: "manual" (${String(init.redirect)})`);
    if (this.redirectPaths.has(path)) return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });

    // Broker hardening tripwires first.
    if (/\/actions\/runner-groups(\/|$)/.test(path) && method !== "GET") return this.violation(`runner-group write: ${method} ${path}`);

    let m: RegExpExecArray | null;
    if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)) && method === "POST") {
      if (!(await this.appJwtValid(auth))) return this.violation("installation token requested without a valid App JWT");
      if (this.down) return j(503, { message: "down" });
      const asked = (JSON.parse(String(init.body ?? "{}")) as { permissions?: Record<string, string> }).permissions ?? null;
      this.lastTokenPermissions = asked;
      // No `permissions` at all = everything the installation has (GitHub's default).
      const scopes = asked ?? { ...this.installationPermissions };
      const rank = (x: string | undefined) => (x === "write" ? 2 : x === "read" ? 1 : 0);
      for (const [k, v] of Object.entries(scopes)) {
        if (rank(v) === 0 || rank(v) > rank(this.installationPermissions[k])) return j(422, { message: "The permissions requested are not granted to this installation." });
      }
      this.tokenScopes = Object.fromEntries(Object.entries(scopes).filter(([k]) => !this.withheldScopes.has(k)));
      const echo = this.tokenPermissionsAnswer === undefined ? this.tokenScopes : this.tokenPermissionsAnswer;
      return j(201, { token: INSTALLATION_TOKEN, expires_at: new Date(this.clock() + 3600_000).toISOString(), ...(echo === null ? {} : { permissions: echo }) });
    }

    // User-token routes.
    if (path === "/user" && method === "GET") {
      const u = this.user(auth);
      return u ? j(200, { login: u.login }) : j(401, { message: "Bad credentials" });
    }

    // Installation-token routes.
    if (auth !== `Bearer ${INSTALLATION_TOKEN}`) return this.violation(`installation route without the installation token: ${method} ${path}`);
    if (this.down) return j(503, { message: "down" });
    const fails = this.failTimes.get(path) ?? 0;
    if (fails > 0) { this.failTimes.set(path, fails - 1); return j(502, { message: "Server Error" }); }
    const wire = (r: FakeRunner) => ({ ...r, os: "Linux", ephemeral: true, labels: r.labels.map((name) => ({ name })) });

    if (path === "/orgs/Saturday-Drive/actions/runners/generate-jitconfig" && method === "POST") {
      const b = JSON.parse(String(init.body)) as { name: string; runner_group_id: number; labels: string[] };
      if (b.runner_group_id !== this.group.id) return this.violation(`JIT into group ${b.runner_group_id}`);
      if ([...this.runners.values()].some((r) => r.name === b.name)) return j(409, { message: "Already exists" });
      const r = this.addRunner({ name: b.name, status: "offline", busy: false, labels: b.labels });
      return j(201, { runner: wire(r), encoded_jit_config: FAKE_JIT_CONFIG });
    }
    if (path === "/orgs/Saturday-Drive/actions/runners" && method === "GET") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const all = [...this.runners.values()];
      return j(200, { total_count: all.length, runners: all.slice((page - 1) * 100, page * 100).map(wire) });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/actions\/runners\/(\d+)$/.exec(path))) {
      const r = this.runners.get(Number(m[1]));
      if (method === "GET") return r ? j(200, wire(r)) : j(404, { message: "Not Found" });
      if (method === "DELETE") {
        if (!r) return j(404, { message: "Not Found" });
        if (!isRackRunnerName(r.name)) return this.violation(`deleted a non-rack runner: ${r.name}`);
        if (this.failDeletes.has(r.id)) return j(500, { message: "Server Error" });
        this.runners.delete(r.id);
        return new Response(null, { status: 204 });
      }
    }
    if ((m = /^\/orgs\/Saturday-Drive\/actions\/runner-groups\/(\d+)$/.exec(path)) && method === "GET") {
      return Number(m[1]) === this.group.id ? j(200, this.group) : j(404, { message: "Not Found" });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/actions\/runner-groups\/(\d+)\/repositories$/.exec(path)) && method === "GET") {
      return j(200, { total_count: this.groupRepos.length, repositories: this.groupRepos });
    }
    if ((m = /^\/repos\/Saturday-Drive\/([^/]+)$/.exec(path)) && method === "GET") {
      // Like GitHub: names are case-insensitive, the answer has the canonical name.
      const r = [...this.orgRepos.values()].find((x) => x.full_name.toLowerCase() === `saturday-drive/${m![1]!.toLowerCase()}`);
      return r ? j(200, { ...r, owner: { login: r.owner, type: "Organization" } }) : j(404, { message: "Not Found" });
    }
    // Members routes need the token's `members` scope (docs.github.com
    // "Permissions required for GitHub Apps": Members, read).
    const membersRoute = /^\/orgs\/Saturday-Drive\/(members|memberships|teams\/[^/]+\/memberships)\/[^/]+$/.test(path);
    if (membersRoute && method === "GET" && !this.tokenScopes["members"]) {
      if (/\/members\//.test(path)) this.memberLookups++;
      return this.missingMembersStatus === 403
        ? j(403, { message: "Resource not accessible by integration" })
        : j(404, { message: "Not Found" });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/memberships\/([^/]+)$/.exec(path)) && method === "GET") {
      const forced = this.membershipStateOverride.get(m[1]!);
      if (forced) return j(200, { state: forced, role: "member" });
      const u = [...this.users.values()].find((x) => x.login === m![1]);
      if (!u || !(u.member || u.invited)) return j(404, { message: "Not Found" });
      return j(200, { state: u.member ? "active" : "pending", role: "member" });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/teams\/runner-rack-admins\/memberships\/([^/]+)$/.exec(path)) && method === "GET") {
      const u = [...this.users.values()].find((x) => x.login === m![1]);
      return u?.admin ? j(200, { state: "active", role: "member" }) : j(404, { message: "Not Found" });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/members\/([^/]+)$/.exec(path)) && method === "GET") {
      this.memberLookups++;
      const u = [...this.users.values()].find((x) => x.login === m![1]);
      return u?.member ? new Response(null, { status: 204 }) : j(404, { message: "Not Found" });
    }
    if ((m = /^\/orgs\/Saturday-Drive\/actions\/runners\/deprecations\/([\d.]+)$/.exec(path)) && method === "GET") {
      const d = this.deprecations.get(m[1]!) ?? { registration_deprecates_at: null, runtime_deprecates_at: null };
      return j(200, { runner_version: m[1], ...d });
    }
    return this.violation(`unknown GitHub route: ${method} ${path}`);
  };
}
