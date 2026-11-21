# @sdrr/broker

The rack broker (option A, docs/ARCHITECTURE.md): a Cloudflare Worker with D1 (state), R2 (runner logs, 14 days) and a 5-minute cron. It is the **only** holder of the GitHub App key.

## Layout

| File | What it does |
|---|---|
| `src/index.ts` | Worker entry: builds the dependencies from bindings/secrets, bundles `config/runner-group.json` |
| `src/app.ts` | Every endpoint and the cron, against interfaces (store, GitHub, R2, alerts, clock) |
| `src/github.ts` | The only door to GitHub: an allowlist of method + path, checked before any network I/O |
| `src/watchdog.ts` | Runner-group drift check and the "may we mint?" gate (fail closed, stale after 15 min) |
| `src/store.ts` | All SQL (D1). `migrations/` is the schema (append-only: `0001_init.sql`, `0002_versions.sql`, `0003_jit_indexes.sql`) |
| `src/jwt.ts`, `src/oidc.ts` | App JWT (RS256 via WebCrypto) and GitHub Actions OIDC verification |
| `src/logs.ts` | `_diag` uploads: hash check, gzip-bomb cap, server-side token redaction |
| `packages/shared/src/keys.ts` (shared, not in `src/`) | Refuses small-order / unimportable Ed25519 machine keys at enrollment |
| `src/alerts.ts` | Slack-compatible webhook alerts |
| `src/cache.ts` | Per-isolate caches: the watchdog verdict for the heartbeat hint (30 s), the runner list for `/capacity` (15 s, each answer claims the runner it counted). Never the `/jit` gate |

No runtime or dev dependencies beyond the workspace's TypeScript: the Worker bindings are typed in `src/env.ts`, and `tsconfig.worker.json` type-checks `src/` with Web Worker globals and no Node types.

## Endpoints

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/enroll/start` | none | 10/hour per IP, ≤ 50 open enrollments, 15-minute expiry |
| POST | `/enroll/finish` | user token (org member) + Ed25519 proof of the enrollment id | proof checked **before** the token is used; token never stored |
| POST | `/machines/{id}/approve` | user token (`runner-rack-admins`) | pending → approved only |
| POST | `/jit` | machine signature | approved only; rack not paused; slot < machine's slots by enrollment RAM (1, or 2 from 16 GB), else `slot_out_of_range`; owner still in the org (only a definitive "not a member" flags it; ambiguous → `github_error`); 240 requests/hour, 120 GitHub-backed checks/hour and 60 mint attempts/hour per machine (`slot_busy` doesn't count as a mint); one open runner per slot and the global ceiling in one atomic insert |
| POST | `/heartbeat` | machine signature | approved ↔ unhealthy from `healthy` + `isolation`, in one `UPDATE … RETURNING`; flavors re-derive the `img-*` labels (written only when changed; accepted risk, THREAT-MODEL) |
| POST | `/machines/{id}/revoke` | that machine's signature, its owner, or an admin | deletes the machine's rack runners; the cron retries failures |
| GET | `/machines` | user token (org member) | |
| GET | `/health` | user token (org member) | watchdog verdict, minting allowed or not, alert delivery failures, pending machines, open runners |
| GET | `/capacity?labels=a,b` | Actions OIDC token for audience `sdrr-broker`: `runner_environment = github-hosted`, owner Saturday-Drive by name and id, a rack repo | rate-limited per client before verification; 0 while the rack is paused; the runner list is cached 15 s per isolate and each answer claims the runner it counted; an `img-wp-e2e` request counts only runners of machines in the 8 GB RAM class or above |
| POST | `/logs` | machine signature | approved/unhealthy machines, runners the broker minted for them, once per runner (reserved before the R2 write), ≤ 8 MiB gzip, ≤ 16 MiB decompressed (413 past it), redacted as a stream |
| GET | `/logs/{runner}` | user token (`runner-rack-admins`) | gzip tarball; reads are audited |

Error codes the agent and CLI must handle: `bad_request` (400), `unauthorized` (401, the same body for every signature failure), `forbidden` (403), `not_found` (404), `conflict` (409), `slot_busy` (409: the slot's runner is still registered and online), `slot_out_of_range` (409: the slot is beyond the machine's slots by the RAM recorded at enrollment; not retryable), `outdated` (409), `too_large` (413), `rate_limited` (429), `rack_paused` (503: watchdog drift, stale or missing verdict, or group not configured), `rack_full` (503), `not_configured` (503: a `REPLACE_WITH_` placeholder or a missing App value in the Worker env; every request, and the cron does nothing; `check-deploy.ts` refuses such a deploy), `github_error` (502), `internal` (500, fixed message).

## Cron (every 5 minutes)

1. Watchdog: live group vs `config/runner-group.json` (name, `visibility: selected`, no public repos, exact repo set, all private, the workflow restriction: exact refs, or not restricted when `restricted_workflows: false`). A GitHub error is retried once in the same run. Drift → minting stops, one alert per distinct drift, another alert on resume. Every check is audited. It never edits the group.
2. Reconcile: close JIT rows whose runner is gone; delete rack runners of revoked or unknown machines. Runners whose names aren't rack names are never touched.
3. Housekeeping: expired nonces and enrollments; log reservations that never completed (after 10 minutes); logs past 14 days (R2 + table); closed JIT rows past 30 days.
4. Runner end-of-life, once a day per version: `GET /orgs/{org}/actions/runners/deprecations/{version}`; alert within 14 days.

## Tests

`npm test -w broker` (or `node --test broker/test/*.test.ts`). `test/workerd.test.ts` runs the actual Worker in workerd (miniflare, a pinned devDependency; the workerd binary arrives through its platform optionalDependency, so `npm ci --ignore-scripts` is enough), one request per endpoint plus the cron. The suite runs the real SQL on `node:sqlite` with the real migration, and the real `GitHubClient` against `test/helpers/fake-github.ts`. That fake records a violation on any runner-group write, any delete of a non-rack runner, or any unknown route. A mutation script (each security guard broken in turn) confirmed the suite catches every one.

Manual steps (App setup, secrets, D1/R2, deploy, first real JIT runner): `docs/MANUAL-CHECKLIST.md`, steps 1–5 and 12.
