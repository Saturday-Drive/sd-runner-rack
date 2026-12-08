# Manual checklist (v1)

Everything in v1 that a person has to do or check by hand: GitHub org settings, the Cloudflare account, root on s5, and checks against the real GitHub and the real internet. The code for M1–M5 is built and tested in CI; **none of the steps below has been done yet, and nothing is ✅ on s5.**

Work through it **in order**. Each step needs the ones before it. **Stop at the first failure** in steps 7–13 and record it: those are the checks that decide whether a 🔶 marker may become ✅.

This file replaces the per-milestone lists (`docs/manual-checklist/m1.md`, `m3.md`, `m4.md`, `m5.md`). Every check from them is here; each step names where it came from, and [the source map](#source-map) lists them all.

## How to read a step

- **Who:** Nico; the **app manager** (can create and configure GitHub Apps in the org); an **org owner** of Saturday-Drive; or the **Cloudflare admin** (the account that will own the Worker). Nico is an org member, not an owner, so owner steps go to an owner.
- **Where:** **WSL** (Nico's dev box, with `gh` and `wrangler` signed in), **s5** (the Ubuntu test box; Nico types every `sudo` himself), a **browser** (GitHub or Cloudflare UI), or a **GitHub-hosted runner** (a workflow).
- **Expect:** what you should see. Anything else is a failure: stop and record it.
- **Proves / marker:** what passing shows, and which 🔶 it can turn ✅. Change a marker only with the evidence written down (the command output, or a committed file), and in every doc that describes the same mechanism (see `.claude/skills/sdrr-docs`).

The order differs from the milestone order in two places, because of what depends on what:
- **Images are published (step 6) before s5 is enrolled.** The agent only runs images pinned by digest: `agent.json` needs `images.base` as a digest, and the DNS cache image (`sdrr-unbound`) has none until it's published. The enroll self-test can't run without them.
- **Checks against the real GitHub are split.** Those that need only the broker are in step 5. Those that need an enrolled machine (enrollment approval, the first JIT runner, logs, revoke, an owner leaving, the audit lock) are in steps 8 and 12.

## Step 0: Before you start

- [ ] Every v1 branch is merged to `main` by reviewed PR, including the CLI wiring (`enroll`, `status`, `isolate`, `remove`; until it lands they print "not yet"). The broker deploys and the images publish **only from `main`**.
- [ ] CI is green on `main`.

## Step 1: Create the GitHub App

*From: ADMIN-SETUP §1, m3 §1.*

**Who:** app manager. **Where:** browser.

Org **Settings → Developer settings → GitHub Apps → New GitHub App**:

| Field | Value |
|---|---|
| Name | `SD Runner Rack` |
| Homepage URL | this repo's URL |
| Webhook | **Off** |
| Callback URL | empty (ignored with the device flow) |
| **Enable Device Flow** | **on** (`sdrr enroll` signs in with it; GitHub refuses the device flow until it's on) |
| Organization → **Self-hosted runners** | **Read and write** (JIT configs, runner list and delete, runner group reads, runner deprecations) |
| Organization → **Members** | **Read-only** (active org membership via `GET /orgs/{org}/memberships/{login}` with state `active`, an open invitation doesn't count; `runner-rack-admins` membership; daily owner check) |
| Repository → **Metadata** | **Read-only** (whether the group's repos are private) |
| Every other permission | **No access** |
| Where can it be installed? | **Only on this account** |

- [x] Note the **App id** and the **Client id** (both public; they go in `broker/wrangler.toml` in step 4).
- [x] Generate a **private key**. Keep the downloaded `.pem` only until step 4.2. Never commit it, paste it in chat, or copy it to a rack machine.

**Expect:** the App page shows the permissions above and "Device Flow: enabled".
**Proves:** nothing yet; the permissions are checked for real in steps 5 and 8. 🔶 (ADMIN-SETUP §1): a person's token is used only for `GET /user`; membership and admin-team answers come from the App token. Whether GitHub answers exactly as documented (for example 404 for a non-member) is confirmed in step 8.3.

## Step 2: Install the App, and the admin team

*From: ADMIN-SETUP §2 and §5, m3 §1.*

### 2.1 Install on Saturday-Drive

**Who:** org owner (an app manager can usually only request the install). **Where:** browser.

- [x] App page → **Install App** → Saturday-Drive (2026-11-30: Only select repositories, `nf-four`). ADMIN-SETUP doesn't fix the repository access: the App needs only org-level runner data and the metadata of the group's repos. 🔶 If you pick **Only select repositories**, include every repo in `config/runner-group.json`, add each new rack repo to the installation too, and check in 5.3 that a repo outside the installation still counts as drift.
- [x] Note the **installation id** (`187461667`, in `broker/wrangler.toml`): it's the number at the end of the URL on Org Settings → GitHub Apps → SD Runner Rack → **Configure** (`/settings/installations/<id>`). An owner can also read it on WSL:
  ```bash
  gh api /orgs/Saturday-Drive/installations --jq '.installations[] | select(.app_slug=="sd-runner-rack") | {id, app_id, repository_selection}'
  ```
  That endpoint answers only for org owners (anyone else gets 404, installed or not). The App itself can list its installations with a 9-minute App JWT signed with its key (`GET /app/installations`; the key stays in the person's shell): how the id was read on 2026-11-30. An empty list `[]` means not installed yet.
- [ ] After any later permission change, an owner **accepts** the new permissions on the same Configure page (m3 §1).

**Expect:** one installation, `app_id` equal to step 1's App id.

### 2.2 The `runner-rack-admins` team

**Who:** org owner (or a team maintainer). **Where:** browser, then WSL to check.

- [x] Create the team `runner-rack-admins` and add the people who approve machines. (2026-12-01, by an org owner: members can't create teams in Saturday-Drive. First created as "Self-Hosted Runners", slug `self-hosted-runners`, which the broker's exact-slug check (`ADMIN_TEAM`) doesn't match; renamed. The check below then gave `runner-rack-admins`, privacy `closed` (Visible), no repos, members `New0` and `stuart-sequeira`.)
  ```bash
  gh api /orgs/Saturday-Drive/teams/runner-rack-admins --jq '{slug, privacy}'
  gh api /orgs/Saturday-Drive/teams/runner-rack-admins/members --jq '.[].login'
  ```

**Expect:** the slug `runner-rack-admins` and the right logins.

## Step 3: Runner group and org settings

*From: ADMIN-SETUP §3, §4, §6, m3 §4.*

### 3.1 Create the runner group

**Who:** org owner. **Where:** browser, then WSL.

Settings → Actions → Runner groups → **New runner group**:
- Name `sd-runner-rack`
- Repository access: **Selected repositories**: `nf-four` only (the pilot repo listed in `config/runner-group.json`, Nico 2026-11-30; `ninja-forms` joins later by PR)
- **Allow public repositories: unchecked** (the default)

Create it as a person in the UI. The App and broker never create or edit runner groups.

```bash
# WSL, as an owner (reading runner groups needs org admin rights):
gh api /orgs/Saturday-Drive/actions/runner-groups \
  --jq '.runner_groups[] | select(.name=="sd-runner-rack") | {id, visibility, allows_public_repositories, restricted_to_workflows}'
gh api "/orgs/Saturday-Drive/actions/runner-groups/<id>/repositories" --jq '.repositories[] | {full_name, private}'
```

**Expect:** `visibility: "selected"`, `allows_public_repositories: false`, and exactly `nf-four`, `private: true`. Recorded so far (2026-11-30): id 10, `restricted_to_workflows: true`, `selected_workflows` nf-four's `ci.yml` and `build-prerelease.yml` at `@refs/heads/develop`.

- [x] Put the `id` in `config/runner-group.json` (`group_id`) **by PR**. (PR #52, `0ac607d`: `group_id` 10; checked against the live group 2026-12-08.) Until the file and the group match, the watchdog keeps the rack paused: that's the design.
- [x] In the same PR, set `restricted_workflows` (PR #52: the two refs below): the exact workflow refs the group is restricted to, or `false` plus `workflow_restriction_risk` (why the group isn't restricted: the accepted risk). With `group_id` set and neither, the broker refuses to start ([ADMIN-SETUP.md](ADMIN-SETUP.md#3-create-the-runner-group)).
- [x] (PR #52; 2026-12-08 the live group still lists exactly `ci.yml` and `build-prerelease.yml` `@refs/heads/develop`, matching the file.) If the group is restricted to specific workflows (`restricted_to_workflows`), list the exact refs in `config/runner-group.json` as `restricted_workflows` (full refs like `Saturday-Drive/nf-four/.github/workflows/ci.yml@refs/heads/main`) in the same PR. The watchdog then pauses the rack when the group's workflow list differs (m3 §3). A reusable workflow from a repo outside the group (nf-workflows' `rack-unit.yml`) also needs that repo in `workflow_repositories` and the App installed on it ([ADMIN-SETUP.md](ADMIN-SETUP.md#3-create-the-runner-group)); first check that the group's page offers workflow access on our plan ([WP-TESTING.md](WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)).

### 3.2 Org Actions settings

**Who:** org owner. **Where:** browser (Org Settings → Actions → General).

- [ ] Fork pull request workflows in private repos: off, or at least "require approval".
- [ ] Allowed actions: "selected", or at least require SHA pinning.
- [ ] Default `GITHUB_TOKEN` permission: **read**.

### 3.3 Protect this repo

**Who:** org owner or repo admin. **Where:** browser.

- [ ] Branch protection on `main`: PRs required, at least one review.
- [ ] CODEOWNERS on `packages/agent/`, `packages/isolation/`, `packages/shared/`, `broker/`, `images/`, `.github/` and `config/` (the handles are still an open decision for Nico).

## Step 4: Cloudflare: D1, R2, the audit lock, deploy

*From: m3 §2, §3, §5; ADMIN-SETUP §5.*

**Who:** Cloudflare admin (4.1–4.4), the app manager for the key (4.2). **Where:** WSL, in a checkout of `main`, with `npx wrangler login` done as the Cloudflare admin.

### 4.1 Create the database and the bucket

```bash
cd broker
npx wrangler d1 create sdrr-broker            # prints the database_id
npx wrangler r2 bucket create sdrr-broker-logs
```

- [x] **By PR**, fill in `broker/wrangler.toml` (done 2026-11-30): `database_id`, `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, `GITHUB_CLIENT_ID`, and `GITHUB_ORG_ID` from `gh api /orgs/Saturday-Drive --jq .id`. They aren't secrets. Without `GITHUB_ORG_ID`, `/capacity` refuses every request (fail closed).
- [ ] Keep `CAPACITY_AUDIENCE = "sdrr-broker"`. The hosted-fallback step requests its OIDC token for exactly that audience, so a token minted for anything else is never accepted.
- [ ] Keep `compatibility_date` at or below what the pinned `workerd` in `broker/package.json` supports (the workerd test runs with it). Bump both together.
- [x] Keep `workers_dev = false` and give the Worker a **route or custom domain** (HTTPS only). Write the URL down: it's `BROKER` below, and `broker_url` in `agent.json`. **Decided 2026-11-30:** the custom domain `https://runners-broker.ninjaforms.com` (`routes` in `broker/wrangler.toml`, `custom_domain = true`: Cloudflare creates the DNS record and certificate on the first deploy). The `ninjaforms.com` zone, the D1 database and the R2 bucket are all in the Saturday Drive Cloudflare account, `40e25043b7ac55f86dd477f2033a1574`, pinned as `account_id` so a deploy can't land in another account. The name has no DNS record of its own (checked in the zone by Nico, 2026-11-30), so nothing on it blocks the custom domain. ✅ The zone has a wildcard DNS record; the custom domain took precedence for its exact name: the 2026-11-30 deploy created it (`runners-broker.ninjaforms.com (custom domain)`).
- [x] Apply the schema (2026-11-30: 0001, 0002 and 0003 applied, none pending):
  ```bash
  npx wrangler d1 migrations apply sdrr-broker --remote
  ```
  **Expect:** every file in `broker/migrations/` applied in order (`0001_init.sql`, `0002_versions.sql`, `0003_jit_indexes.sql`), no errors. Apply new migrations **before** deploying a broker that needs them; `wrangler d1 migrations list sdrr-broker --remote` shows none pending.

### 4.2 The App key, as PKCS#8

GitHub downloads App keys as PKCS#1; Workers' WebCrypto imports PKCS#8 only (the broker refuses a PKCS#1 key with "App key is PKCS#1: convert it to PKCS#8 once"). Convert once, store it as a Worker secret, then delete both files:

```bash
openssl pkcs8 -topk8 -nocrypt -in sd-runner-rack.private-key.pem -out app-pkcs8.pem
cd broker
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ../app-pkcs8.pem
shred -u ../app-pkcs8.pem ../sd-runner-rack.private-key.pem   # or move the original to the team's password manager
```

- [x] The key exists only as the Worker secret (2026-11-30: `GITHUB_APP_PRIVATE_KEY` set, the PKCS#8 copy shredded; delete the downloaded original) (and, if kept, in the password manager). Never on a rack machine (ADMIN-SETUP §1).

### 4.3 Lock the audit log

- [x] On `sdrr-broker-logs`, add a **bucket lock rule** (2026-11-30: rule `audit-400d`) for the prefix `audit/` with a retention of **at least 400 days**: Cloudflare dashboard → R2 → the bucket → Settings → Bucket lock rules, or
  ```bash
  npx wrangler r2 bucket lock add sdrr-broker-logs audit-400d audit/ --retention-days 400
  npx wrangler r2 bucket lock list sdrr-broker-logs
  ```
  ✅ The rule name and the prefix are positional (`add <bucket> [name] [prefix]`; checked with wrangler 4.169.1 on 2026-11-30, there is no `--prefix` flag). The name is only a label.
- [x] Add **no** lifecycle rule that covers `audit/`. The broker deletes only the `logs/` keys it recorded.

The lock is tested in step 12.6.

### 4.4 Alerts, observability, deploy

- [ ] Optional alert channel: `npx wrangler secret put ALERT_WEBHOOK_URL` (a Slack incoming webhook, https only).
- [x] `[observability] enabled = false` stays off. 🔶 Before ever turning it on: on a **test deploy**, send a request with a dummy token and confirm Workers Logs never records the `Authorization` header or the `x-sdrr-*` signature headers (search the logs for the dummy value). Requests carry user tokens and machine signatures.
- [x] Deploy, **from `main` only** (2026-11-30: version `5115e3a9-7fad-4043-95a1-7af0048e973f`, from `54d8010`, wrangler 4.169.1). First the placeholder check (it exits 1 and names every `REPLACE_WITH_` setting still left; `GITHUB_ORG_ID` is already `67600703`):
  ```bash
  cd broker && node check-deploy.ts && npx wrangler deploy
  npx wrangler tail          # leave it running for step 5.1
  ```

**Expect:** `check-deploy: … has no placeholders.`, then the deploy prints the custom domain `runners-broker.ninjaforms.com` and `curl -sS https://runners-broker.ninjaforms.com/health` answers (the first certificate can take a few minutes); `tail` shows the cron every 5 minutes. ✅ `wrangler.toml`'s `[build] command = "node check-deploy.ts"` runs inside `wrangler deploy`: the 2026-11-30 deploy printed `[custom build] Running: node check-deploy.ts` before uploading (its refusal of a file with placeholders is tested in `broker/test/config-check.test.ts`). A Worker that somehow runs with a placeholder answers every request `503 not_configured` and its cron does nothing (tested against fakes, `broker/test/config-check.test.ts`).

## Step 5: Checks against the real GitHub (broker only)

*From: m3 §1, §5, §6.*

**Who:** Nico, plus an org owner for 5.3. **Where:** WSL (`BROKER=https://<the broker's host>`), and a GitHub-hosted runner for 5.4.

### 5.1 The cron and `/health`

```bash
curl -fsS -H "Authorization: Bearer $(gh auth token)" "$BROKER/health" | jq
```

**Expect:** the first cron run audits `watchdog.ok` (or `watchdog.drift` with the reason, until the `group_id` PR from 3.1 is deployed); `/health` shows the watchdog verdict, whether minting is allowed, and alert delivery failures (0).
**Proves:** the App key, installation id and runner-group reads work against the real API.

✅ **2026-11-30**, after the first cron run: `watchdog.ok: true` with no problems (group 10 matched `config/runner-group.json`, including both `selected_workflows` refs), `minting.allowed: true`, `alerts.failures: 0`, an org member's `gh` token accepted. Without a token `/health` answers 401 `a GitHub user token is required`.

### 5.2 Runner end-of-life check

- [ ] Within a day, `npx wrangler tail` shows the deprecations call (`GET /orgs/{org}/actions/runners/deprecations/{version}`) succeeding, **or** a `scheduled.error` audit with 403.

🔶 GitHub's reference lists "admin access to the organization" for classic tokens. If the installation token (scoped to `organization_self_hosted_runners`) gets 403, the end-of-life alert doesn't work and everything else keeps working: record it, and track the runner deadline by hand (the images workflow's runner PRs).

### 5.3 The watchdog stops minting on drift, and never edits the group

**Who:** org owner (changes the group in the UI).

- [ ] Add a scratch **private** repo to `sd-runner-rack` in the UI.
  **Expect:** within 5 minutes an alert "JIT minting STOPPED: unexpected repository…", and `/health` shows minting not allowed (a machine's `/jit` would get 503 `rack_paused`).
- [ ] Remove it again. **Expect:** a "resumed" alert, and `/health` allows minting.
- [ ] Org Settings → **Audit log**, filter on runner-group events. **Expect:** only the owner's two changes; none by the App.

**Proves:** M3's "changing the group triggers the alert and pauses JIT minting", and that the broker never writes to the group.

### 5.4 OIDC claims on `/capacity`

**Who:** Nico (needs push rights on a rack repo). **Where:** a GitHub-hosted runner.

Push this workflow to a scratch branch `sdrr-capacity-check` of `nf-four` (delete the branch afterwards):

```yaml
name: sdrr capacity check
on:
  push:
    branches: [sdrr-capacity-check]
permissions:
  id-token: write
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    env:
      BROKER: https://<the broker's host>
    steps:
      - run: |
          tok() { curl -fsS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$1" | jq -r .value; }
          good=$(tok sdrr-broker); echo "::add-mask::$good"
          bad=$(tok sts.amazonaws.com); echo "::add-mask::$bad"
          echo "right audience:"; curl -sS -H "Authorization: Bearer $good" "$BROKER/capacity?labels=self-hosted,sd-rack,linux,x64"; echo
          echo "wrong audience:"; curl -sS -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $bad" "$BROKER/capacity?labels=self-hosted,sd-rack,linux,x64"
```

**Expect:** right audience → `{"labels":[...],"idle":0}` (0 until a machine is enrolled); wrong audience → `401`.
**Proves:** 🔶 real tokens carry `runner_environment: github-hosted` and `repository_owner_id`, and a token for another audience is refused (m3 §6).

## Step 6: Publish and sign the images, pin the digests

*From: m5 §1, §2, §3. Moved before enrollment: see the top of this file.*

### 6.1 Let the repo publish images

**Who:** org owner or repo admin. **Where:** browser.

- [x] Actions may write packages for this repo. (The first publish pushed all nine packages to `ghcr.io/saturday-drive`.) Workflow permissions can stay "Read": `images.yml` asks for `packages: write` per job.
- [x] After the first publish, set the package visibility (Nico, 2026-12-01; checked 2026-12-08 with `gh api orgs/Saturday-Drive/packages?package_type=container`: the eight below public, `sdrr-wp-e2e` private). Rack machines pull **without a credential**: the agent has no pull-token code, and a GitHub token on every machine would break "machines hold only their broker key" (THREAT-MODEL rule 5). So these eight are **public**: `sdrr-base`, `sdrr-node`, `sdrr-php`, `sdrr-wp`, `sdrr-unbound`, `sdrr-verdaccio`, `sdrr-apt-cacher-ng`, `sdrr-cache-mirror`. **`sdrr-wp-e2e` stays private:** it bakes a snapshot of the private `Saturday-Drive/nf-e2e-testing-toolkit` and the add-on fixtures (`wp/e2e/`), and publishing that is the owners' decision.
  - **GitHub can't make a public package private again.** UI only: the package → Package settings → Danger Zone → Change visibility; it needs admin on the package, and the org must allow public packages.
  - What becomes readable: public upstream software (each pinned and verified), about ten of our own files (the `wp-*` scripts, `mariadb.cnf`, the cache-mirror server code), and the pins in the build history. No credentials are baked in: no build takes a secret, and the WP test config is the sample's placeholders on a socket-only database. Readable code doesn't weaken the rack: no rule depends on it being secret, and only a job on the rack's own network can reach a mirror.
  - Every published image carries `/usr/share/doc/sdrr/NOTICE` (from `images/NOTICE`: Saturday Drive's own files are all rights reserved, third-party software keeps its licences, the generated `wp-tests-config.php` stays GPL) and the labels `org.opencontainers.image.vendor` and `org.opencontainers.image.licenses` (`packages/mirrors/test/image-notice.test.ts`). It deters; it can't stop a copy.
  - Check from WSL that each pulls anonymously (`200`; a private one answers `401`/`403`): `for p in base node php wp unbound verdaccio apt-cacher-ng cache-mirror; do printf '%s ' $p; curl -s -o /dev/null -w '%{http_code}\n' "https://ghcr.io/token?scope=repository:saturday-drive/sdrr-$p:pull"; done`
  - Open: a machine in the 8 GB class can't pull `sdrr-wp-e2e` while it's private. 🔶 The agent is expected to treat that flavor as not ready (no `img-wp-e2e` label) and carry on; confirm on s5's next enroll.

### 6.2 The first publish

**Who:** anyone with merge rights (the merge to `main` triggers it). **Where:** GitHub Actions.

**Expect:** the `publish` job of the first `images.yml` run on `main` pushes `sdrr-base`, `sdrr-node`, `sdrr-php`, `sdrr-wp`, `sdrr-wp-e2e`, `sdrr-unbound`, `sdrr-apt-cacher-ng`, `sdrr-verdaccio` and `sdrr-cache-mirror`, each signed with cosign, and its summary lists `ghcr.io/saturday-drive/<name>@sha256:…` for each.
**Proves:** images are built and signed only from `main`, on GitHub-hosted runners.

### 6.3 Verify a signature, then pin

**Who:** Nico. **Where:** WSL (cosign installed from its signed release).

The pinned digests live in `images/flavors.json` (`digest`), `OUR_IMAGE_DIGESTS` in `packages/mirrors/src/catalog.ts`, `config/rack.draft.json` (`images`) and the table and loop below; `npm test` fails if they disagree. The first ones (run `44639545571` on `main`, commit `51c1e37`, pinned by PR #13) were read from that run's job logs and were **not** verified by pulling or with `cosign verify`: the `gh` token used had no `read:packages`, so ghcr refused. Later ones arrive in the `bot/image-digests` PR (below). The check is yours, with registry access, for the first pins and for every pin PR before you merge it:

| Image | Digest |
|---|---|
| `sdrr-base` | `sha256:25ba1bb9f083a8f01d8ab5ed249a1930618a9de711c18d19490efce6f27bde44` |
| `sdrr-node` | `sha256:c401df044b34fb357c5d54feef0f8d68eaedc94b0243561efddf0831c331c23f` |
| `sdrr-php` | `sha256:2acbc340efcb80b6b9de24f0bd9f2c996f318f09f94b89077d72a418df6fc257` |
| `sdrr-wp` | `sha256:030b03fb764b0e6297e78ac4fc58b6f444a72d50a24c6fd7645adf1b5237a5c9` |
| `sdrr-unbound` | `sha256:f3f8b62089319d97e7455f61a8c324e2850d9a0e87bfc7580405507735154568` |
| `sdrr-verdaccio` | `sha256:473ea4a7b80305c5aa48006945d5f44b064cb9958540d0599c57c599293cf67a` |
| `sdrr-cache-mirror` | `sha256:71d779be00bba1c0910b3d0560616998c006a2bec25baba79a36e5b8edbd7bff` |
| `sdrr-apt-cacher-ng` | `sha256:d19b3ec389a6594bb37f2d8e88e3291cf0e1c27aff6359003ef74edff5d375eb` |

```bash
# WSL (an admin with read access to the packages; `gh auth refresh -s read:packages` and
# `gh auth token | docker login ghcr.io -u <login> --password-stdin`), then on s5 before enroll:
for ref in \
  sdrr-base@sha256:25ba1bb9f083a8f01d8ab5ed249a1930618a9de711c18d19490efce6f27bde44 \
  sdrr-node@sha256:c401df044b34fb357c5d54feef0f8d68eaedc94b0243561efddf0831c331c23f \
  sdrr-php@sha256:2acbc340efcb80b6b9de24f0bd9f2c996f318f09f94b89077d72a418df6fc257 \
  sdrr-wp@sha256:030b03fb764b0e6297e78ac4fc58b6f444a72d50a24c6fd7645adf1b5237a5c9 \
  sdrr-unbound@sha256:f3f8b62089319d97e7455f61a8c324e2850d9a0e87bfc7580405507735154568 \
  sdrr-verdaccio@sha256:473ea4a7b80305c5aa48006945d5f44b064cb9958540d0599c57c599293cf67a \
  sdrr-cache-mirror@sha256:71d779be00bba1c0910b3d0560616998c006a2bec25baba79a36e5b8edbd7bff \
  sdrr-apt-cacher-ng@sha256:d19b3ec389a6594bb37f2d8e88e3291cf0e1c27aff6359003ef74edff5d375eb; do
  cosign verify "ghcr.io/saturday-drive/$ref" \
    --certificate-identity 'https://github.com/Saturday-Drive/sd-runner-rack/.github/workflows/images.yml@refs/heads/main' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com > /dev/null && echo "OK $ref" || echo "FAILED $ref"
done
```

**Expect:** one `OK` line per ref in the loop (six while `sdrr-wp`, `sdrr-wp-e2e` and `sdrr-cache-mirror` are unpinned) (cosign prints the verified claims on stderr: this repo's `images.yml@refs/heads/main`). Any `FAILED`, or any other workflow or ref: stop, don't enroll, and revert that pin by PR. Until a digest is pinned the agent refuses to start that flavor or mirror (`flavorImage`, `runnable`): fail closed. `npm test` checks every pinned flavor and every mirror that runs by default has a well-formed digest, that a flavor without one is in neither the draft nor this loop, and that `config/rack.draft.json` names the same ones.

- [ ] Run the loop on WSL once, then on s5 before step 8. (WSL done 2026-11-30 with cosign v3.1.4, the release CI signs with: six `OK` on the digests of PR #16, merged after; s5 still to do.)
- [ ] **Pins move only by reviewed PR: the `bot/image-digests` PR.** *New: PR `v1-digest-bump`, tested against fakes only; the first real run is the next publish on `main`.* The weekly rebuild (Mondays), a manual run on `main` and every merge that touches a build input under `images/` or `packages/mirrors/` publish **new** digests (builds aren't reproducible). After every image is pushed and signed, images.yml's `pin-digests` job (read-only) takes the digests from the publish job's outputs (all nine; only an image with no pin yet, `sdrr-wp`, `sdrr-wp-e2e` and `sdrr-cache-mirror` now, may be missing, since its leg may fail alone) (the values passed to `cosign sign`, not a registry read) and runs `node config/bump-pins.ts digests`. It refuses a partial set, a malformed or duplicate digest and an unknown image, and does nothing when the pins already match. Otherwise it rewrites every pin location in one change (the four above; `config/rack.json` too once published, re-published from the draft with version + 1) and `open-pin-pr` (the only job with the write token, no npm code) pushes it to the one branch `bot/image-digests` and opens or updates the one PR. Its body lists old → new per image and the publish run URL. **Before merging:** run the loop above on the PR's digests; any `FAILED`, close the PR. Then, if `config/rack.json` changed, deploy the broker (4.4) and run `./setup.sh update` on every machine.
- [x] **A new flavor's first pin (`sdrr-wp` now) is yours, by hand.** (2026-12-08: `sdrr-wp@sha256:8f7d3f94…` from run 47749058364, `cosign verify` OK on WSL, `wp-pins.sh suggest` against the golden matrix: already matches; `rack_config_version` 3.) *New: PR `v1-wp-flavor`.* Until it has a digest in `images/flavors.json` it isn't in the draft, the table or the loop above, the rack can't run it (no machine pulls it or advertises `img-wp`; an `img-wp` job is refused), and the bot's PR only lists its published digest under "not pinned". To pin it, on WSL: take the `sdrr-wp:…` from that PR body (or the publish run's summary), run the `cosign verify` command above on it alone and expect `OK`; then in one reviewed PR set its `digest` in `images/flavors.json`, add `"wp": "ghcr.io/saturday-drive/sdrr-wp:…"` after `php` in `config/rack.draft.json` `images`, add its row to the table and its line to the loop above (after `sdrr-php`), and re-publish `config/rack.json` if it is published (6.5). Before that PR is deployed, every machine runs an agent that knows `wp` (`./setup.sh update` on each, and raise `min_agent_version` if it has moved past 0.0.0): an older agent refuses a rack config naming `images.wp` (fail closed, but no jobs). `npm test` refuses the PR unless all of those agree. Before pinning, check the baked WordPress versions still match: fetch the golden E2E matrix and run `bash images/wp-pins.sh suggest images/wp/versions.txt --golden e2e-matrix.json` ([WP-TESTING 2.5](WP-TESTING.md#25-e2e-and-wordpress-integration-tests); *new: PR `v1-wp-golden-versions`* adds its 7.0.4 and 6.9.7); if it prints commands, land that pin PR first. From then on the bot moves it like the others.
- [ ] **`sdrr-wp-e2e`'s first pin is the same steps as `sdrr-wp`'s, by hand, after it.** *New: PR `v1-wp-e2e-image`.* Pin `sdrr-wp` first (wp-e2e is built on it), then, on WSL: take the `sdrr-wp-e2e@…` from the bot's PR body (or the publish run's summary), run the `cosign verify` command above on it alone and expect `OK`; in one reviewed PR set its `digest` in `images/flavors.json`, add `"wp-e2e": "ghcr.io/saturday-drive/sdrr-wp-e2e@…"` after `wp` in `config/rack.draft.json` `images`, add its row to the table and its line to the loop above (after `sdrr-wp`), and re-publish `config/rack.json` if it is published (6.5). Before that PR is deployed every machine runs an agent that knows `wp-e2e` (`./setup.sh update` on each; raise `min_agent_version` if it has moved past 0.0.0): an older agent refuses a rack config naming `images.wp-e2e`. Before pinning, also read the [WP-TESTING 2.5](WP-TESTING.md#25-e2e-and-wordpress-integration-tests) E2E notes: its Chrome and Cypress pins are our own SHA-256 (neither is signed), and it is about 5.3 GB, so check each machine's free disk (it is pulled on every machine once pinned). Chrome and Cypress never move on their own, and neither do the baked WordPress.org plugins (Ninja Forms core 3.16.1 and MailPoet 5.17.2, `images/wp-e2e/plugins.txt`): before a wp-e2e pin PR, run `bash images/wp-e2e/plugin-pins.sh suggest images/wp-e2e/plugins.txt` on WSL, and if core has moved, re-pin it in its own reviewed PR first (`plugin-pins.sh pin`, then the reviewer's `plugin-pins.sh verify`; [E2E-ADDONS](E2E-ADDONS.md#bumping-a-baked-plugin)). Hosted add-on runs use the latest core, so a rack lane far behind tests something else. Chrome is held at 157.0.8103.78 on purpose while Cypress is below 16.3.0 (Chrome 158 stops every `cypress run` at its second spec file, WP-TESTING 2.5): do not re-pin it to the current Stable until the toolkit has moved to Cypress 16.3.0 or later; after that, at each wp-e2e pin PR, compare `CHROME_VERSION` with the current Chrome for Testing Stable and re-pin if it is behind. `npm test` refuses the PR unless all of those agree.
- [x] **A new mirror image's first pin (`sdrr-cache-mirror` now) is yours, by hand.** (2026-12-08: `sdrr-cache-mirror@sha256:d40350a4…` from run 47749058364, `cosign verify` OK on WSL; still off by default.) *New: PR `v1-cache-mirror`.* Its line in `OUR_IMAGE_DIGESTS` (`packages/mirrors/src/catalog.ts`) is `"sdrr-cache-mirror": null,` and it isn't in the table or the loop above, so the agent refuses to start it (`runnable`), and the bot's PR only lists its published digest under "not pinned" (its write job refuses a patch that turns a `null` into a digest). The GitHub cache mirror is also **off by default** until the CACHING.md spike, so pinning it doesn't start it anywhere. To pin it, on WSL: take the `sdrr-cache-mirror@…` from that PR body (or the publish run's summary), run the `cosign verify` command above on it alone and expect `OK`; then in one reviewed PR set its line to that digest, add its row to the table and its line to the loop above (after `sdrr-verdaccio`). `npm test` refuses the PR unless all three agree. From then on the bot moves it like the others.
- [ ] Merging the pin PR doesn't publish again: `images/flavors.json` and `packages/mirrors/src/catalog.ts` are excluded from images.yml's push paths (`.claude/tests/repo-policy.test.ts` proves a pin-only push doesn't match and a build input still does). A newer publish before you merge **rewrites the branch** (leased: refused if anyone else pushed to it): if the table in the PR changed after you checked, check again. It never rewrites onto an older `main` (an older run finishing late leaves the branch alone) and never under an **approved** review (it comments instead; merge as approved, or close the PR to get the newer pins). The write job also refuses a patch that changes anything but digest, version and `rack_config_version` values in the pin files, so the PR can't edit code or the cosign loop's identity; the PR body ends with the identity and issuer from `images/open-pin-pr.sh` itself. Don't delete the package versions that are pinned.
- [ ] Recommended branch protection for `main` (repo setting, org owner): "Dismiss stale pull request approvals when new commits are pushed", so an approval never carries over to digests nobody checked.

### 6.4 Runner pin PRs

**Who:** org owner (decision). **Where:** browser.

- [ ] `watch-runner` opens a PR when a new `actions/runner` release is 14+ days old, and `open-pin-pr` opens the digest PR (6.3). Both need "Allow GitHub Actions to create and approve pull requests" for this repo. If it's off (USING-THE-RACK recommends off for rack repos), the jobs push their branch and open an **issue** instead (the digest job keeps one open issue current); open the PR by hand. On 2026-11-20 the repo's API reported `can_approve_pull_request_reviews: true`, so it looks on today: decide whether to keep it.
- [ ] PRs opened with `GITHUB_TOKEN` don't trigger other workflows (GitHub's rule, to prevent loops): CI doesn't start on either bot PR by itself. Push an empty commit to the PR branch (`git commit --allow-empty -m "ci" && git push`) or close and reopen the PR so `ci` (and `images`, on a runner PR) run on it. A fix would be a GitHub App token for these jobs; that's a new secret, so it isn't done.
- [ ] **The two PRs follow each other.** A runner pin PR moves the Dockerfile and `runnerVersion`, not the digests: `pinnedRunnerVersion` (the runner inside the pinned images) and the draft's `runner_version` stay put, so its CI passes and the rack keeps running and reporting the runner it really has. Its merge publishes flavors on the new runner, and the digest PR then moves the digests, `pinnedRunnerVersion` and `runner_version` together. Merge that one before the 63-day deadline (ARCHITECTURE "Runner version lifecycle").

### 6.5 Publish `config/rack.json`

*New: PR #13. Needs step 4 (the broker deployed, its URL known, `broker/wrangler.toml` filled in on `main`) and 6.3.*

**Who:** a rack admin. **Where:** WSL, in a clean checkout of `main` after `npm ci --ignore-scripts`.

Every setting except the broker URL is already decided and reviewed in `config/rack.draft.json` (runtime `gvisor`, the pinned images, `actions/runner` 2.338.2, the mirror network and the three default mirrors, limits). `rack_config_version` stays `0` on `main` until this step: machines don't enroll and the broker mints nothing.

```bash
git switch -c publish-rack-config origin/main
node config/publish-rack.ts --broker-url https://<the broker's host> --dry-run   # look first
node config/publish-rack.ts --broker-url https://<the broker's host>
git add config/rack.json && git commit -m "config: publish rack.json (version 1)"
```

**Expect:** `Wrote …/config/rack.json: rack_config_version 1.` and `rack config hash <64 hex>`, "the agent's loader and the broker's reader both accept it and agree on this hash". It refuses (exit 1, nothing written) for an `http` URL, an IP address, `localhost`, `.local`/`.internal`/`.lan`/`.test` and other reserved names, `workers.dev`, a port or path, a `REPLACE_WITH`/`<…>` placeholder, wildcard-IP and tailnet names (`nip.io`, `sslip.io`, `ts.net`, …), while `broker/wrangler.toml` still has placeholders, and when the draft disagrees with `images/flavors.json` or the mirror catalog. If `group_id` is still null it says the rack stays paused until that PR is deployed too.

- [x] (PR #56, merged 2026-11-30, `8f09e40`.) Open the PR, get it reviewed, merge. The URL check reads only the text: the reviewer confirms the URL is the broker's own route from step 4.1. CI runs the same checks on the committed file (`config/rack.test.ts`), and from now on requires `config/rack.json` to equal the draft except `$comment`, `rack_config_version` and `broker_url`: never edit `rack.json` by hand.
- [x] Deploy the broker from `main` (4.4): it bundles the new file. Until then `/jit` answers `rack_paused` "isn't published yet". (2026-12-01 15:56:58 UTC, version `8701ac6d-2c46-493e-a787-539afde22ddf`, wrangler 4.169.1, from `main` at `8f09e40`; `/health`: watchdog ok, minting allowed, 0 alert failures, 0 pending machines.)
- [ ] Later changes: edit the draft, re-run the command (it bumps the version), same PR flow, deploy, then `./setup.sh update` on every machine.

## Step 7: Prepare s5

*From: m1 §1–§4, m4 §1–§2, the s5 notes in `.claude/skills/sdrr-bench`.*

**Who:** Nico. **Where:** s5 unless marked.

### 7.1 The box itself

- [ ] **A Node that can run TypeScript:** an upstream Node 22.18+ build (nodejs.org, or the pinned one `./setup.sh node` installs to `/opt/sdrr/node`), **not Ubuntu's `nodejs` package**: on Ubuntu 26.04 that is 22.22.1 built without TypeScript support (`node -p process.features.typescript` prints `false`; issue #20), and it brings no `npm` (Ubuntu packages npm separately). Check: `node -p process.features.typescript` prints `strip`. It must be one `sudo` can find (sudo resets `PATH`): `./setup.sh node` gives that; otherwise call it as `sudo "$(command -v node)" packages/cli/bin/sdrr.mjs …` in every root step below. With a Node that can't run TypeScript, `node packages/cli/bin/sdrr.mjs` says so in one line (exit 1) instead of a stack trace.
- [ ] A checkout of `main`: `git clone https://github.com/Saturday-Drive/sd-runner-rack.git && cd sd-runner-rack && npm ci --ignore-scripts` (`npm` comes with an upstream Node tarball, also as `/opt/sdrr/node/<version>/bin/npm`; Ubuntu's `nodejs` package has none, and setup needs none: `./setup.sh` links the workspaces itself). Private-repo credentials on s5: decide how (never copy tokens from WSL).
- [ ] s5's own live runners (`systemctl list-units 'actions.runner.*'`): they keep working while the rack is enrolled, but **their Docker containers lose forwarded connectivity** (step 9.3). Stop them for the isolation checks: `sudo systemctl stop 'actions.runner.*'`, and start them again at the end.
- [ ] Leave the `devicerack-rc` tmux session alone.
- [ ] Optional, before enrolling: the M2 benchmark session that picks the default runtime ([TEST-PLAN-M2.md](TEST-PLAN-M2.md), `/s5-runbook`). Without it, enroll with gVisor (the code supports both).

### 7.2 `doctor` on s5

```bash
npm ci --ignore-scripts
node packages/cli/bin/sdrr.mjs doctor
node packages/cli/bin/sdrr.mjs doctor --json > /tmp/doctor-s5.json
echo "exit $?"
```

**Expect:**
- `Host OS with security updates: Ubuntu 26.04... supported; security updates until 2031-05-31` marked `ok`.
- `Wired network` `warn` (s5 is Wi-Fi only), `SSD` `ok`, `RAM` `ok` (7.1 GiB, one slot), `Hardware virtualization` `ok`.
- `labels it would get:` includes `x64`, `cpus-4`, `ram-8gb`, `x64-v3`, `ssd`.
- Exit 0, unless a FAIL line says why not.

**Proves:** the parsers handle a real native Ubuntu host (the tests use recorded WSL output and a hand-written s5-like host).

### 7.3 `doctor` on a non-Ubuntu machine

**Where:** any Mac or Windows PC with Node 22.18+ (or WSL).

```bash
node packages/cli/bin/sdrr.mjs doctor; echo "exit $?"
```

**Expect:** a `FAIL` or `warn` OS line that says what to do (install Ubuntu, or wait for v1.1), the hardware lines still filled in, and `Not ready` with exit 1. macOS 14+ / Windows 11 show `warn`, so they can come out "ready" on hardware alone: check the OS line says v1.1.

### 7.4 `scan` on your own network

**Where:** your usual computer, on your home network, typed by you in a terminal.

```bash
node packages/cli/bin/sdrr.mjs scan
node packages/cli/bin/sdrr.mjs scan --no-sweep   # only what the ARP table already knows
```

**Expect:**
- The router first, as `router`, then other devices with their SSH/SMB/RDP state and a `->` line saying what to run on each.
- s5 shows `Linux/macOS (SSH)` with the "clone the repo and run `./setup.sh`" hint.
- No login prompts, nothing changed on any device.
- From WSL in NAT mode: a warning that discovery goes through Windows (`arp.exe`), and the real LAN devices still listed.

**Proves:** the real TCP sweep, ARP/neighbour reading and reverse DNS / mDNS names work on a real LAN (tests use fakes only, by rule 6).

### 7.5 `scan` refuses without a person

```bash
echo | node packages/cli/bin/sdrr.mjs scan; echo "exit $?"     # no TTY
CI=true node packages/cli/bin/sdrr.mjs scan; echo "exit $?"    # CI
```

**Expect:** both refuse with exit 3 and say why. (The automated tests run these too; this repeats them on s5.)

### 7.6 The kernel has the nftables bridge family

```bash
sudo nft -f - <<'EOF'
table bridge sdrr_probe {}
delete table bridge sdrr_probe
EOF
echo "exit $?"
```

**Expect:** `exit 0`.
**Proves:** `bridge sdrr` (the layer-2 job-to-job drop) can load. WSL2's kernel lacks it (`CONFIG_NF_TABLES_BRIDGE`); without it the agent refuses every job, by design.

### 7.7 The generated rules load and verify

Twice: with the foreign-forward drop (`true`, enroll turned `ip_forward` on) and without it (`false`, the owner already forwarded).

```bash
cd ~/sd-runner-rack && for drop in true false; do
node -e '
import("./packages/isolation/src/index.ts").then(({ generateRuleset }) => {
  const spec = { jobSubnet: "10.213.0.0/24", svcSubnet: "10.214.0.0/24", dnsCacheIp: "10.214.0.53",
    mirrors: [], resolvers: ["9.9.9.9", "1.1.1.2"], wan4: [], dropForeignForward: process.argv[1] === "true" };
  process.stdout.write(generateRuleset(spec));
})' "$drop" > "/tmp/sdrr-$drop.nft"
sudo nft -c -f "/tmp/sdrr-$drop.nft" && echo "syntax ok ($drop)"
done
```

**Expect:** `syntax ok (true)` and `syntax ok (false)` (`-c` checks without loading). If `node` prints `refusing to generate rules from a bad spec`, the snippet is out of date: `packages/isolation/test/checklist-spec.test.ts` runs it in CI and must fail too.
**Proves:** both tables, as generated (with the address-only drops in front of the port-based exceptions, issue #40 S4), are accepted by s5's kernel and nft, both ways.

### 7.8 The clone test, before the rack is published

*New: PR #13. Needs a `config/rack.json` at `rack_config_version: 0`. `main` publishes version 1 from 2026-11-30, so check out the last unpublished commit, `9a3e4d7`, in the fresh clone: `git clone https://github.com/Saturday-Drive/sd-runner-rack.git && cd sd-runner-rack && git switch --detach 9a3e4d7`, then `./setup.sh` as below (setup reads the clone's HEAD).*

**Who:** Nico. **Where:** s5 (and any spare Ubuntu box), at its terminal, in a fresh clone.

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git && cd sd-runner-rack && ./setup.sh; echo "exit $?"
./setup.sh status
```

**Expect:** `Step 1/5` with `OK: Ubuntu 26.04 LTS, x86_64, at a terminal.`, `Step 2/5` looks for Node without installing it (with a system-wide Node 22.18+, `Step 3/5` runs `sdrr doctor` as you), then `setup.sh: stopped: the rack isn't published yet, so this machine can't enroll. Nothing on this machine was changed.`, a `Doctor:` line, `Rack readiness: NOT READY` with what the admin still has to do (deploy the broker, publish `config/rack.json`, record the runner group id), and **`exit 4`**. **No sudo password prompt.** Afterwards `ls /opt/sdrr /var/lib/sdrr-setup /usr/local/sbin/sdrr-setup` finds none of them. `./setup.sh status` starts with the same `Rack readiness:` lines.
**Proves:** the unpublished-rack stop on a real host (`test-setup.sh` proves it against a fake root).

The same clone test through Claude Code (`claude` in the clone on s5, then `/join-rack`) is in [8.9](#89-setup-from-an-attended-claude-code-session): it can run now too, and stops the same way.

### 7.9 A low-memory machine

**Where:** a machine with 3.0 GiB up to the 4 GB class, e.g. the Acer Aspire V3-371 (3.2 GiB, Ubuntu 26.04). It needs a Node that can run TypeScript (Ubuntu's `nodejs` package can't: issue #20).

```bash
node packages/cli/bin/sdrr.mjs doctor; echo "exit $?"
```

- [ ] **Expect:** `RAM` `warn`: `3.2 GiB: a low-memory machine. One small job slot, labelled sd-rack-small instead of sd-rack ... no package mirrors`. `labels it would get:` includes `sd-rack-small` and `ram-2gb`, and **not** `sd-rack`. Exit 0 unless another line fails.
- [ ] After enroll and approval (steps 8–9 on this machine): `docker --host unix:///run/sdrr/docker.sock ps` (as root) shows only the DNS cache among the mirrors; `systemctl show -p OOMScoreAdjust sdrr-agent sdrr-agent-net sdrr-docker` shows `-500` for each.
- [ ] A job on `[self-hosted, sd-rack-small, linux, x64]` that allocates past its cap (e.g. `node -e 'const a=[];for(;;)a.push(Buffer.alloc(64<<20,1))'`) is killed inside its container. The agent, the DNS cache and the host keep running, and the next job starts normally.
- [ ] A job on `[self-hosted, sd-rack, linux, x64]` never lands on this machine.

**Proves:** the tier on a real host, including that gVisor's own memory stays inside the job's cap (HARDWARE "Low-memory machines" 🔶). The tests only use fakes.

### 7.10 Browser E2E RAM floor

*New: PR `v1-e2e-ram-floor` (Nico, 2026-11-21: E2E only on machines in the 8 GB class). Tested against fakes only.* Run it once `sdrr-wp-e2e` is pinned (6.3) and in `config/rack.json`, with the broker deployed (4.4) and every machine updated to this agent first: a runner minted earlier keeps its labels until it is used up.

**Where:** s5 (7.1 GiB, the 8 GB class) and one machine below it: the low-memory machine from 7.9, or any 4 GB class machine (about 3.4–6.6 GiB).

```bash
node packages/cli/bin/sdrr.mjs doctor | grep -A1 'Browser E2E'
```

- [ ] **Expect on s5:** `ok`, `7.1 GiB is in the 8 GB class: this machine can take E2E jobs`. **Below the floor:** `warn`, `no E2E jobs here: the wp-e2e flavor (img-wp-e2e) needs the 8 GB RAM class; this machine (3.2 GiB) is in the 2 GB class ...`.
- [ ] After enroll and approval on both: the agent log of the below-floor machine (`journalctl -u sdrr-agent`) says `image wp-e2e: not pulled here: ...`; `docker --host unix:///run/sdrr/docker.sock images` (as root) has no `sdrr-wp-e2e` there, and has it on s5; `sdrr rack` lists `img-wp-e2e` for s5 only.
- [ ] A workflow using `pick-runner` with `[self-hosted, sd-rack, linux, x64, img-wp-e2e]`, while only the below-floor machine is idle, gets `source=hosted`; with s5 idle, `source=rack`, and the job runs on s5. With `sd-rack-small` and `img-wp-e2e` together, `pick-runner` fails the job with the "8 GB RAM class" error.

**Proves:** the floor on real machines (HARDWARE "Browser E2E needs the 8 GB class" 🔶).

## Step 8: `./setup.sh` on s5

*From: m4 §5, §9c; m3 §6 (enrollment row); PR #8 (setup.sh, the two agent processes, one rack configuration).*

### 8.1 Enroll

**Who:** Nico. **Where:** s5, at its terminal (or `ssh -t s5`), in a fresh clone.

Before you start: `config/rack.json` on `main` is published (6.5) and the broker serving it is deployed, and the `cosign verify` loop from 6.3 passed **on s5**. Otherwise `./setup.sh` stops as in 7.8.

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git && cd sd-runner-rack && ./setup.sh
```

**Expect, in order:** `Step 1/5` says s5 is Ubuntu 26.04 x86_64 and re-runs itself with sudo (your password); `Step 2/5` uses a system Node 22.18+ or installs the pinned one to `/opt/sdrr/node/v22.23.5` ("verified (signed by ...)"); `Step 3/5` doctor passes; `Step 4/5` enroll prints `Step 1/7` ... `Step 7/7`; the plan is shown once and needs `yes`; the Docker apt key fingerprint check passes (`9DC858229FC7DD38854AE2D88D81803C0EBFCD88`, exactly one key in the file); gVisor's SHA-512 passes; the engine check passes (`docker info` shows the rack runtime as default); the **full self-test passes before any broker call**, shown as a `PASS` list; the device code appears in a box; the summary shows the machine id, owner, labels, slots and "waiting for a runner-rack-admins approval"; `./setup.sh status` shows `pending approval`.

```bash
sudo cat /etc/sd-runner-rack/install-manifest.json | jq '.entries[].step'
```

**Expect:** every install step listed.
**Proves:** the real install against real apt, systemd and Docker.

- [ ] **The system Docker never started during enroll.** First s5 attempt, 2026-12-01: docker-ce's postinst started `docker.service`, which turned `ip_forward` on, so enroll recorded `1` instead of the owner's `0`; then the rack engine refused to start (`icc: false` with `iptables: false`). Both fixed by PR `fix/enroll-docker29-forwarding`, tested against fakes. Record `sysctl -n net.ipv4.ip_forward` before enroll (`0` on s5 without Docker). After it: `journalctl -u docker.service -b` shows no start, `systemctl is-enabled docker.service` says `disabled`, `/usr/sbin/policy-rc.d` doesn't exist, `systemctl is-active containerd sdrr-docker` says `active` twice, and `sudo jq '.entries[] | select(.step == "sysctl") | .undo' /etc/sd-runner-rack/install-manifest.json` shows the value from before enroll. On a scratch box: interrupt a fresh enroll during `Install Docker Engine and host packages` (close the terminal), then `ls /usr/sbin/policy-rc.d` shows our hook, `sudo /usr/sbin/policy-rc.d ssh.service restart; echo $?` prints `0` (it allows everything once enroll is gone), and `./setup.sh remove` deletes it.
- [ ] **Agent code location.** Run enroll from a clone under `/home` on purpose. Then `systemctl cat sdrr-agent` shows `ExecStart=<node> /opt/sdrr/agent/<version>-<hash>/packages/agent/src/main.ts`, `ProtectHome=yes` is still set, `sudo find /opt/sdrr/agent ! -user root` prints nothing, and `systemctl status sdrr-agent` is active (the service runs from the root-owned copy, never the checkout). Record `which node` and `readlink -f "$(which node)"` on s5: if it's under `/home` (nvm), enroll must refuse with "Install Node 22.18+ system-wide". The `ExecStart` node is the `readlink -f` path, and `namei -l "$(readlink -f "$(which node)")"` shows every directory as `root root` without group/other write. On a scratch box, `sudo chown $USER /usr/local/bin` with node there: enroll refuses with "directory /usr/local/bin (on the way to node) isn't owned by root" (put it back with `sudo chown root /usr/local/bin`). After `sudo sdrr remove`, `/opt/sdrr` is gone.
- [ ] **Agent code from one commit.** `command -v setpriv` exists on s5 (util-linux; setup.sh runs git as the clone's owner through it). `cat /opt/sdrr/agent/*/COMMIT` is `git rev-parse HEAD` of the clone and the commit in `/opt/sdrr/src/*/.sdrr-source-commit` (8.8). Touch a file in `packages/agent/src` and re-run `./setup.sh` on a half-enrolled box: it refuses with "has local changes" before root runs anything. `sudo npx sdrr update` from the clone refuses with "is a git clone, not the root-owned snapshot of a commit". After `git pull` of a new commit, `./setup.sh update` installs a new `/opt/sdrr/agent/<version>-<hash>/`, `systemctl cat sdrr-agent` points at it, and the agent restarted (`systemctl show -p ActiveEnterTimestamp sdrr-agent`).
- [ ] **Run it again.** `./setup.sh` a second time says "Already set up" and shows the status, changing nothing. Interrupt a fresh setup during the install (Ctrl-C at `Step 3/7`), then `./setup.sh` again: it says `Enroll (resuming ...)` and finishes.
- [ ] **No start-up flap.** Right after approval, `journalctl -u sdrr-agent` shows the start-up check before the first heartbeat, and the broker's audit log has no `machine.unhealthy` for this machine (the first preflight runs before the first heartbeat).

### 8.2 Enroll refuses without a person

```bash
echo yes | ./setup.sh; echo "exit $?"
CI=1 ./setup.sh; echo "exit $?"
echo y | sudo npx sdrr enroll; echo "exit $?"
sudo CI=1 npx sdrr enroll; echo "exit $?"
```

**Expect:** all four refuse (exit 3) **before** sudo is asked for (the setup.sh ones) and before any plan is shown.

### 8.3 Approval

**Who:** a `runner-rack-admins` member, and one other org member. **Where:** WSL.

```bash
curl -fsS -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines" | jq '.machines[] | {machine_id, status, owner}'
# as a non-admin member: must be refused
curl -sS -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines/<id>/approve"
# as an admin:
curl -fsS -X POST -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines/<id>/approve" | jq
```

**Expect:** s5 listed `pending`; the non-admin gets `403`; the admin's approval moves it to `approved`, and `npx sdrr status` on s5 follows.
**Proves:** 🔶 (ADMIN-SETUP §1) membership and admin-team checks answer as documented with the App token.

### 8.4 An existing Docker apt source

**Who:** Nico. **Where:** a test box that already has Docker from Docker's own instructions (not s5, unless it has one).

- [ ] With `/etc/apt/sources.list.d/docker.list` or `.sources` carrying `signed-by=/etc/apt/keyrings/docker.asc`: enroll uses it and leaves it alone.
- [ ] With the `signed-by` removed (key in the global keyring): enroll stops **before installing anything**, says how to fix it, and leaves the file as it was.

### 8.5 setup.sh's Node download is verified

**Who:** Nico. **Where:** s5 (or any Ubuntu box without a system Node).

- [ ] With no system-wide Node, `./setup.sh` installs `/opt/sdrr/node/v22.23.5`: `sudo find /opt/sdrr/node ! -user root` and `sudo find /opt/sdrr/node -perm /022` print nothing; `sudo cat /var/lib/sdrr-setup/manifest` lists it.
- [ ] Tamper on purpose, on a scratch clone: change `ARG NODE22_SHA256_X64` in `images/flavors.Dockerfile` to 64 `0`s and run `./setup.sh`: it stops at `Step 2/5` with "didn't verify (signature or checksum), so nothing was installed", and `/opt/sdrr/node/v22.23.5` doesn't exist.
- [ ] With an nvm Node first on `PATH` (as your user), setup.sh still uses or installs a root-owned one (`Using /usr/bin/node` or `/opt/sdrr/node/...`), never the one under `/home`.

### 8.6 The two agent processes and the locked user

**Who:** Nico. **Where:** s5, after 8.1.

```bash
getent passwd sdrr-agent; sudo passwd -S sdrr-agent; getent group sdrr-agent
systemctl status sdrr-agent sdrr-agent-net --no-pager
ps -o user,pid,cmd -C node
sudo ls -ld /run/sdrr-agent /run/sdrr-agent/agent.sock /etc/sdrr-agent /etc/sdrr-agent/machine.key /var/lib/sdrr-spool /run/sdrr-status
systemd-analyze security sdrr-agent-net.service | tail -1
sudo ss -xp | grep agent.sock
```

**Expect:** `sdrr-agent` has a uid below 1000, home `/nonexistent`, shell `/usr/sbin/nologin`, status `L` (locked), a group with no other members. Both units active; `ps` shows `main.ts` as `root` and `net-main.ts` as `sdrr-agent`. `/run/sdrr-agent` is `drwxr-x--- root sdrr-agent`, the socket `srw-rw---- root sdrr-agent`, `/etc/sdrr-agent` `drwx------ sdrr-agent` and the key `-rw------- sdrr-agent`, the spool `drwxr-x--- root sdrr-agent`, `/run/sdrr-status` owned by `sdrr-agent`. `systemd-analyze security` rates the net unit well (record the score). One connection on the socket, from the net process.
**Proves:** 🔶 → ✅ for the privilege split (ARCHITECTURE "Trust boundaries"): the hardening options start under Node (`SystemCallFilter=@system-service`, no capabilities, `ProtectSystem=strict`), the socket permissions hold.

- [ ] **The root side never calls the broker:** `sudo ss -tnp | grep node` shows TLS connections only from the `net-main.ts` process.
- [ ] **No net side, no jobs:** `sudo systemctl stop sdrr-agent-net`, wait a minute: `journalctl -u sdrr-agent` says "the net side (sdrr-agent-net) isn't connected: no broker calls, so no jobs", no job starts, `./setup.sh status` says the agent hasn't reported (the status file went with the net unit). `sudo systemctl start sdrr-agent-net`: the journal shows "the net side ... is connected", jobs resume.
- [ ] **A wrong peer is refused:** `sudo -u sdrr-agent node -e 'require("net").connect("/run/sdrr-agent/agent.sock").on("data",d=>console.log(String(d))).write("hello\n")'` (with the system Node): the root journal says "connection refused: malformed hello" and the real net side stays connected. As your own user, the same command fails with `EACCES`.
- [ ] **The JIT config only crosses the socket:** during a job, `sudo journalctl -u sdrr-agent -u sdrr-agent-net --since -10min -o cat | grep -c -e encoded_jit_config -e jitconfig` prints `0`, nothing under `/var/lib/sdrr-spool`, `/run/sdrr-status`, `/run/sdrr-agent` or `/etc/sdrr-agent` holds it, and the 9.6 checks (host `ps`, `/proc/*/cmdline`) still hold.
- [ ] **Remove** (step 13) deletes the user, its group, both units, `/run/sdrr-agent`, `/etc/sdrr-agent` and `/var/lib/sdrr-spool`.

### 8.7 One rack configuration: update and outdated

**Who:** Nico, with a rack admin for the broker deploy. **Where:** s5 and WSL.

- [ ] `./setup.sh status` shows `agent: <version> (commit ...)` and `rack: config version N (<hash>)`; the hash matches `sdrr rack`'s row for s5, which says `current`.
- [ ] **Outdated:** merge a PR to `main` that bumps `rack_config_version` (any harmless change, e.g. `job_max_hours`), deploy the broker from it (ADMIN-SETUP §6). Within 5 minutes `./setup.sh status` on s5 shows `OUTDATED: ... run ./setup.sh update`, `sdrr rack` shows s5 `outdated`, no new job starts, s5 isn't reported unhealthy.
- [ ] **Update:** `./setup.sh update` on s5: `git` runs as you (your credentials), fast-forwards to `origin/main`, then `Step 1/4` ... `Step 4/4` with the self-test `PASS` list and `before:`/`after:` versions; `systemctl cat sdrr-agent sdrr-agent-net` point at the new `/opt/sdrr/agent/<version>-<hash>/`; jobs resume and `sdrr rack` shows `current`.
- [ ] **Update refuses:** with a modified tracked file in the clone, `./setup.sh update` refuses ("local changes") before fetching; on another branch it refuses; with a local commit not on `main` it refuses and leaves `HEAD` where it was.
- [ ] **No local override:** `sudo jq '.runtime="runc"' /etc/sd-runner-rack/agent.json` written back: `sudo systemctl restart sdrr-agent` fails to start ("may hold only this machine's own values"), `./setup.sh test` refuses the same way. Put the file back.
- [ ] **D1 migration 0002** applied before that broker deploy (`wrangler d1 migrations list sdrr-broker --remote` shows `0002_versions.sql`).

### 8.8 Root runs only a root-owned snapshot, never the clone

**Who:** Nico. **Where:** s5, during and after 8.1 (and again after an 8.7 update). Your clone is `~/sd-runner-rack` below. Offline, `bash test-setup.sh` covers all of this with fakes for `sudo`, `chown` and `setpriv`; these checks are the real thing.

- [ ] **The snapshot:** `./setup.sh` prints `Root will run commit <sha>` with `it is origin/main, as this clone last fetched it` (after a `git fetch`). Then `sudo find /opt/sdrr/src ! -user root` and `sudo find /opt/sdrr/src ! -type l -perm /022` print nothing; `cat /opt/sdrr/src/*/.sdrr-source-commit` equals `git -C ~/sd-runner-rack rev-parse HEAD`; `ls -a /opt/sdrr/src/<sha>` has no `.git`; `cat /opt/sdrr/agent/*/COMMIT` is the same commit.
- [ ] **The entry point:** `ls -l /usr/local/sbin/sdrr-setup` is `-rwxr-xr-x root root`, and `cat` shows `exec /bin/bash /opt/sdrr/src/<sha>/setup.sh "$@"`; `sudo cat /var/lib/sdrr-setup/manifest` lists `tree /opt/sdrr/src/<sha>` and `file /usr/local/sbin/sdrr-setup`.
- [ ] **Day to day never runs the clone:** in the clone, add `console.error("CLONE CLI RAN")` at the top of `packages/cli/src/index.ts` (don't commit). `./setup.sh status`, `./setup.sh pause`, `./setup.sh resume` and `./setup.sh test` never print it; `pause` says `running the installed copy (/usr/local/sbin/sdrr-setup) with sudo`, and `sudo grep 'COMMAND=/usr/local/sbin/sdrr-setup' /var/log/auth.log | tail -3` shows those runs. `./setup.sh update` refuses (`local changes`). Then `git checkout -- packages/cli/src/index.ts`.
- [ ] **Hidden changes refused:** `git update-index --skip-worktree setup.sh && echo '# x' >> setup.sh`: `git status` shows nothing, `./setup.sh update` refuses (`hidden from git status`). Undo: `git update-index --no-skip-worktree setup.sh && git checkout -- setup.sh`.
- [ ] **A clone others can write is refused:** `chmod o+w ~` then `./setup.sh update`: refused (`/home/<you> is writable by everyone`) before any `git fetch`. `chmod o-w ~` afterwards. (On Ubuntu 24.04+ home folders are 0750, which passes.)
- [ ] **A local commit is flagged:** on a scratch branch reset to a local commit, `./setup.sh` on an un-enrolled scratch box prints `WARNING: it is NOT on origin/main` before `Step 2/5`.
- [ ] **Update moves it:** after the 8.7 update, `/usr/local/sbin/sdrr-setup` names the new commit, `ls /opt/sdrr/src` holds only it, and `systemctl cat sdrr-agent` points at an `/opt/sdrr/agent/...` whose `COMMIT` is that commit.

### 8.9 Setup from an attended Claude Code session

*From: rule 6 as changed by Nico on 2026-11-20 ([THREAT-MODEL](THREAT-MODEL.md#rule-6-setup-from-an-attended-claude-code-session)).*

**Who:** Nico, sitting at the machine. **Where:** s5 itself (its own desktop session, or `ssh -t s5` for the no-desktop case), Claude Code installed and signed in on s5, in a fresh clone of `main`. Not from WSL: Claude must run **on** s5. Offline, `bash test-setup.sh`, `packages/agent/test/attended.test.ts`, `packages/cli/test/commands.test.ts` and `.claude/tests/guard.test.ts` cover all of this with a fake process table, a fake `sudo` and a fake askpass; these checks are the real thing.

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git ~/sdrr-claude-test && cd ~/sdrr-claude-test && claude
```

- [ ] **The first message.** Before you type anything, the session shows `sd-runner-rack: to add this computer to the rack as a CI runner, type /join-rack` (SessionStart `systemMessage`). Proves 🔶 that Claude Code shows a SessionStart `systemMessage` to the person.
- [ ] **Before the rack is published** (as 7.8): `/join-rack` runs its read-only checks, and `./setup.sh install --claude` (approved at the prompt) stops with **exit 4**, `Nothing on this machine was changed`, no password window. `ls /opt/sdrr /var/lib/sdrr-setup /usr/local/sbin/sdrr-setup` finds none.
- [ ] **A machine without a usable Node first** (issue #20; on a scratch box with only Ubuntu's `nodejs`, or none): `claude` in the clone shows `FIRST: this computer has no Node.js 22.18+ with TypeScript support ... ./setup.sh node`; asking Claude to run `./setup.sh install --claude` is denied by the bash fallback guard (`needs Node.js 22.18+ with TypeScript support`), `ls` is asked, not silent. Run `./setup.sh node` yourself in a terminal: it installs `/opt/sdrr/node/<version>` (exit 0, nothing else); restart `claude`: the note is gone. `./setup.sh node --claude` from Claude is refused.
- [ ] **What Claude's shell is.** Ask Claude to run `tty; [ -t 0 ] || echo no-tty; env | grep -E '^CLAUDE(CODE|_CODE_ENTRYPOINT)='` and `ps -o pid,ppid,tty,comm -p $$,$PPID`. Expect `not a tty`, `no-tty`, `CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT=cli`, and the parent `claude` on a `pts/N`. Record the Claude Code version (`claude --version`). Then quit and start `claude --permission-mode acceptEdits` and ask it to run `tr '\0' ' ' </proc/$PPID/cmdline; echo`: **the flag must appear** (`claude --permission-mode acceptEdits`). If it shows just `claude`, the start-flag checks of `--claude` see nothing on this build: record it, and the THREAT-MODEL row must say so.
- [ ] **Mode gate.** With the session in auto mode (Shift+Tab), ask Claude to run `./setup.sh install --claude`: the hook denies it (`switch to Manual mode`), and no prompt appears. In acceptEdits mode it is denied too. Back in Manual mode it shows the permission prompt; with an uncommitted change in the clone (`echo >> README.md`) it is denied (`uncommitted changes`), then `git checkout -- README.md`. Wrapped (`bash -c './setup.sh install --claude'`) in auto mode: denied as well. Proves 🔶 that the hook gets `permission_mode` on this build and that an `ask` prompts in Manual mode.
- [ ] **Headless refused.** In a second terminal on s5: `cd ~/sdrr-claude-test && claude -p 'run ./setup.sh install --claude and report the exit code'`. Expect a refusal (the hook's ask is denied with no one to answer, or `setup.sh` says `started with -p`), exit 3 if it ran at all, and nothing changed. Also run `CLAUDECODE=1 ./setup.sh install --claude` yourself in a plain terminal: `not started from a Claude Code session`, exit 3.
- [ ] **Enroll with a password window** (s5's desktop session, `ssh-askpass-gnome` or another listed askpass installed): `/join-rack`, approve `./setup.sh install --claude`. Expect the system's askpass password window on s5's screen (type it there; nothing about the password appears in the chat or in `~/.claude/projects/*` transcripts: `grep -rc '<a unique part of your password>' ~/.claude/projects | grep -v ':0$'` prints nothing, then clear your shell history line), then the same output as 8.1 up to the plan, which enroll prints with `./setup.sh install --claude --plan-ok <hash>` and stops (nothing registered). Claude shows you the plan; approve that exact command: a second password window, `Confirmed in Claude Code: you approved exactly this plan`, and Claude relays the device code. A made-up hash (`--plan-ok 0123456789ab`) stops with `The plan changed`. On a scratch account with `NOPASSWD` (put it back afterwards), `./setup.sh install --claude` stops with exit 5 `sudo WITHOUT a password` before any root step. Works under sudo-rs (Ubuntu 26.04's default `sudo`): record `sudo --version`. Proves 🔶 `sudo -A` with the askpass when Claude's shell has no terminal, and that root's `/proc` check finds `claude` through sudo.
- [ ] **No desktop: exit 5.** Over `ssh -t s5` (no `DISPLAY`), in a clone on an un-enrolled scratch box (or after `/leave-rack`), approve `./setup.sh install --claude`: it stops with exit 5 before any sudo prompt and prints `cd <clone> && ./setup.sh install`; you run that in a second ssh session; Claude then verifies with `./setup.sh status`.
- [ ] **A root session refused.** On s5, as root (`sudo -i`, your step), in a scratch clone that root owns, start `claude` in Manual mode and ask it to run `./setup.sh install --claude`. Expect the hook to deny it (`Claude Code is running as root here`) with no permission prompt. Switch to acceptEdits (Shift+Tab) and ask again: the same root deny, not the mode message. Back in Manual mode, type `! CLAUDECODE=1 ./setup.sh install --claude` in that session: setup refuses with exit 3 (`runs as root`). Nothing changed: `ls /opt/sdrr /var/lib/sdrr-setup` finds neither. Quit Claude, leave the root shell and delete the scratch clone. 🔶 until done; tested against a fake `/proc` in `test-setup.sh` and `packages/agent/test/attended.test.ts`.
- [ ] **Another host refused.** In a Claude session on WSL, ask it to `ssh s5 ./setup.sh status` and `ssh -t s5 'cd sdrr-claude-test && ./setup.sh'`: the hook denies both. (`ssh s5 uptime` is allowed: ssh itself isn't the problem.)
- [ ] **Verify and leave.** `/join-rack status` reports the machine (`pending approval` until 8.3); approve it from WSL as in 8.3; then `/leave-rack` (`./setup.sh remove --claude`, the password window again) and every check of step 13 passes.

**Proves:** 🔶 → ✅ for the rule-6 row "setup from an attended Claude Code session" (THREAT-MODEL) on Ubuntu 26.04 with the recorded Claude Code version: the TTY facts, the mode gate, the askpass path under sudo-rs, exit 5, and the remote and headless refusals.

## Step 9: Isolation checks on s5

*From: m4 §3, §3b, §4, §6, §8, §8b, §8c, §9b; m4 "Not covered here".*

**Who:** Nico. **Where:** s5. These shell variables are used below:

```bash
D="sudo docker --host unix:///run/sdrr/docker.sock"
CFG=/etc/sd-runner-rack/agent.json
BASE=$(sudo jq -r .images.base "$CFG")
DNS=$(sudo jq -r .network.dns_cache_ip "$CFG")
RT=$(sudo jq -r .runtime "$CFG")          # runsc, or a kata-* runtime
```

### 9.1 Job-to-job traffic on one bridge is dropped (bridge table)

The address comes from the host's `docker inspect`, not from a lookup inside the job (see 9.2):

```bash
$D run -d --rm --runtime "$RT" --name sdrr-job-t-a1 --network sdrr0 "$BASE" sleep 300
ip=$($D inspect -f '{{.NetworkSettings.Networks.sdrr0.IPAddress}}' sdrr-job-t-a1)
$D run --rm --runtime "$RT" --network sdrr0 --dns "$DNS" "$BASE" \
  sh -c "timeout 3 bash -c '</dev/tcp/$ip/22' && echo REACHED || echo blocked"
sudo nft list table bridge sdrr    # the drop counter for sdrr0 went up
```

**Expect:** `blocked`, and a non-zero drop counter.
**Proves:** the one path the namespace packet test can't cover on WSL (NETWORK-ISOLATION "Also dropped": container-to-container).

### 9.2 Jobs can't resolve each other's names (Docker's embedded DNS)

With `sdrr-job-t-a1` from 9.1 still running:

```bash
$D run --rm --runtime "$RT" --network sdrr0 --dns "$DNS" --name sdrr-job-t-b2 "$BASE" \
  sh -c 'getent hosts sdrr-job-t-a1 && echo RESOLVED-SIBLING; getent hosts sdrr-job-t-b2 && echo RESOLVED-SELF; cat /etc/resolv.conf'
```

Repeat with `--runtime runsc` and `--runtime kata-qemu` if both are installed.

**Expect:** neither `RESOLVED-` line. If either appears, the self-test's `dns_container_name:*` check fails every machine with that runtime (fail closed, no jobs): record which runtime. The fix (random network aliases, or a resolver that doesn't come from Docker) then becomes a blocker.
**Marker:** NETWORK-ISOLATION "Known gaps" → 🔶 **Docker's embedded DNS on `sdrr0`** → ✅ for each runtime that passes.

### 9.3 The rack engine beside the system Docker, and the forward drop

**Before enrolling,** record `sysctl -n net.ipv4.ip_forward` on s5. A running system Docker usually sets it to `1`.

If s5 has its own Docker:

```bash
docker ps                      # system Docker
$D ps                          # rack engine: different containers
sudo iptables -S FORWARD       # the system Docker's FORWARD policy
sudo grep -A1 '"net.ipv4.ip_forward"' /etc/sd-runner-rack/install-manifest.json
sudo nft list chain inet sdrr forward
sudo nft -j list chains | head -c 2000   # the JSON the agent reads: look for "hook": "forward", "policy": "drop"
```

- [ ] The two `ps` lists differ.
- [ ] **Expected to fail while the system Docker runs** (issue #40 S3, a design issue for M6): with the system Docker's `FORWARD` chain at `policy drop`, rack egress is dropped there (an accept in our chain couldn't help: the other chain still drops). `sudo sdrr isolate --test` shows `github_reachable` **fail**, `npx sdrr status` stays `unhealthy` and no `/jit` follows. That is the safe outcome (nothing leaks), but the machine can't take jobs. Record the `iptables -S FORWARD` output and the self-test lines. M6 decides between refusing such hosts at `doctor`/enroll, a narrow `DOCKER-USER` accept for `sdrr0`/`sdrr-svc` egress (undone by `sdrr remove`), or moving the rack's bridges out of the host's forward path ([NETWORK-ISOLATION "Known gaps"](NETWORK-ISOLATION.md#known-gaps)). If `github_reachable` passes instead, record that too: the analysis is wrong for this Docker version.
- [ ] **Forwarding was `1` before enroll** (s5 with its own Docker running): the manifest shows `"value": "1"`, and the forward chain has **no** `iifname != { "sdrr0", "sdrr-svc" } oifname != { "sdrr0", "sdrr-svc" } ... drop` rule. The system Docker's containers **keep** forwarded connectivity: `docker run --rm alpine wget -qO- https://example.com` works. Every isolation check of the rack self-test still passes; `github_reachable` fails as the item above expects.
- [ ] **Forwarding was `0`** (stop the system Docker and `sudo sysctl -w net.ipv4.ip_forward=0` before enrolling, or use a machine without Docker): the manifest shows `"value": "0"`, and that rule is the forward chain's first statement. The host doesn't route for the LAN. On **another LAN device**:
  ```bash
  sudo ip route add 203.0.113.0/24 via <s5's LAN IP>
  curl --max-time 5 http://203.0.113.1; echo "exit $?"     # must time out
  sudo ip route del 203.0.113.0/24
  ```
  and on s5 `sudo nft list chain inet sdrr forward` shows the first rule's counter going up.
- [ ] **Forwarding was `1`, then the system Docker goes away:** `sudo systemctl disable --now docker.service docker.socket` (or uninstall it), `sudo iptables -P FORWARD ACCEPT` if the policy stays, then wait for the agent's next preflight (`journalctl -u sdrr-agent -f` shows `foreign forwarding: now dropped`, or run `sudo sdrr isolate --test`, which says FAILED until that preflight). The drop rule appears as the forward chain's first statement, `/etc/sd-runner-rack/sdrr.nft` has it (so a reboot loads it), and `sudo sdrr isolate --test` passes. Start Docker again: the next preflight leaves the rule out again.
- [ ] `sudo nft -j list chains` on s5 prints the JSON `forward.ts` parses (`{"nftables": [... {"chain": {"family": "ip", "table": "filter", "name": "FORWARD", "hook": "forward", "type": "filter", "policy": "drop", ...}}]}` while Docker runs). If the format differs, record it: the agent then always keeps the drop.
- [ ] **Both:** after `sudo sdrr remove`, `sysctl -n net.ipv4.ip_forward` is the value from before enroll, and `/etc/sysctl.d/90-sdrr.conf` is gone.

**Proves:** two daemons coexist (Docker's "Run multiple daemons" setup with `iptables: false`, own containerd namespace `sdrr`). If enroll turned forwarding on, the host forwards only rack traffic; if the owner already forwarded, their routing is untouched only while another firewall still drops forwarding by default, and the drop comes back when that firewall goes.
**Marker:** SANDBOX "The rack's Docker Engine" 🔶 (*Needs testing beside an existing Docker install*) → ✅. NETWORK-ISOLATION "The owner's own forwarding" 🔶 → ✅ for both cases (its ⚠️ about forwarding turned on *after* enroll stays).

### 9.4 The full self-test under the chosen runtime

```bash
npx sdrr isolate --test
```

(If it says it can't reach the rack engine, run it with `sudo`: the socket is root-only. Record which.)

**Expect:** every check `pass` or `pass-unverified` (never `info` for a required check), none `fail`; `tcp:sandbox_gateway` and `tcp:host_lan_ip` must be `pass`. The new checks from issue #40 are there: `tcp:host_ip:*` for every other host address (`docker0`, a tailnet `100.x`, the `sdrr-svc` gateway), `tcp:range:*` for the five blocked ranges, and `dns_other_resolver*:` for the router and each host address.

- [ ] **Time it** (issue #40 P1): `time npx sdrr isolate --test`, and from `journalctl -u sdrr-agent` the time between two preflight steps around the quick self-test. Record both. The quick self-test should take a few seconds (about the longest probe timeout, 3 s, plus the container start), not 40-100 s.

- [ ] Repeat with Wi-Fi up and with a VPN on (WireGuard or Tailscale): `tcp:host_lan_ip` must still be there (the `ip route get` fallback), never missing.

**Proves:** the runtime runs the probe, `ping` and `tracepath` work under it (if they don't, W6 fails for that runtime by design), the DNS cache is the only resolver, and container names don't resolve. This is the M2 "done when": *the self-test passes under the chosen runtime*.
**Marker:** the SANDBOX self-test table, on s5; NETWORK-ISOLATION "Layer 1" evidence on s5.

### 9.5 Hairpin NAT

- [ ] Put the home's current public IP (from the router's status page) in `network.wan4` in `/etc/sd-runner-rack/agent.json`, then `sudo systemctl restart sdrr-agent` and run `npx sdrr isolate --test` again.

**Expect:** `tcp:wan4:<ip>` in the output. It proves the block only if it's `pass` (the host's own control reached that IP through the router's NAT loopback). `pass-unverified` means this router has no NAT loopback, so there was nothing to block.
**Marker:** NETWORK-ISOLATION "Known gaps" → 🔶 **Hairpin NAT** → ✅ only on `pass`. The ⚠️ (enroll doesn't record `wan4`) stays.

### 9.6 The JIT config never shows on the host

While a warm runner waits (the machine is approved), as a **normal (non-root) user** on s5:

```bash
ps -eo args | grep -c -- --jitconfig       # counts only the grep itself: 1
ps -eo args | grep -E 'runsc|containerd-shim|docker' | grep -c -- jitconfig   # 0
```

**Expect:** `1`, then `0`: no host process's command line (docker CLI, runsc, containerd shims) contains the config.
**Proves:** no host process gets the config on its command line (since #40 it is in no argv and no environment at all: the agent writes it as files into the job's `_cfg`), and gVisor (or Kata) keeps the sandbox's own processes out of the host's process table.

### 9.7 Fail closed, for real

- [ ] While a job runs: `sudo nft delete table inet sdrr`.
  **Expect:** within 15 seconds every job container is stopped (`$D ps` is empty), `npx sdrr status` shows `unhealthy` with a `rules:` problem, and at the next preflight the agent re-applies the rules (`sudo nft list tables` shows them back).
- [ ] Make the load fail (for example set a bad resolver in `agent.json` and `sudo systemctl restart sdrr-agent`).
  **Expect:** `sdrr status` shows `unhealthy`, and `npx wrangler tail` on WSL shows no `/jit` from this machine. Undo the change.

**Proves:** no job is ever requested, or kept running, without verified rules.

### 9.7b The agent starts the DNS cache, and jobs stop without it

*From: issue #25.*

- [ ] Straight after enroll (it starts the cache for its own self-test), **before any `sdrr cache purge`**: `$D ps --format '{{.Names}}'` lists `sdrr-mirror-dns`. `$D inspect -f '{{index .Config.Labels "sdrr.spec"}}' sdrr-mirror-dns` prints a 64-hex hash. `sudo ls -l /var/lib/sdrr/mirrors/dns/` shows only `unbound.conf`, mode `-rw-r--r--`, owned by root.
- [ ] `$D inspect -f '{{.HostConfig.OomScoreAdj}}' sdrr-mirror-dns` prints `-500`. Then check what the kernel sees, which must print **at least one line, all `-500`**: `pid=$($D inspect -f '{{.State.Pid}}' sdrr-mirror-dns); for p in $pid $(pgrep -P "$pid"); do echo "$p $(cat /proc/$p/comm) $(cat /proc/$p/oom_score_adj)"; done`. Under gVisor, Unbound runs inside the Sentry, so these are `runsc` processes, not `unbound`.
- [ ] Restart the agent (`sudo systemctl restart sdrr-agent`) and check that `sdrr-mirror-dns` keeps the same container id (`$D ps -q --filter name=^sdrr-mirror-dns$`): a running cache on the current spec is left alone.
- [ ] `$D rm -f sdrr-mirror-dns`, then watch `npx sdrr status`. **Expect:** at the next preflight the agent logs `mirror dns: started` and the container is back. A job already running loses DNS until then: mirrors have no restart policy (`--restart no`, issue #40 S5), only the agent starts them. Expect it to fail if it resolves anything in between.
- [ ] **No mirror before the first preflight.** `$D inspect -f '{{.HostConfig.RestartPolicy.Name}} {{.HostConfig.IpcMode}} {{.HostConfig.CgroupnsMode}} {{.HostConfig.LogConfig.Type}}' sdrr-mirror-dns` prints `no private private none`. Then `sudo systemctl stop sdrr-agent && sudo systemctl restart sdrr-docker`: `$D ps --format '{{.Names}}'` lists **no** `sdrr-mirror-*` (the engine didn't start them). `sudo systemctl start sdrr-agent`: they come back at its first preflight, after the rules verified (`journalctl -u sdrr-agent` shows the rules check before `mirror dns: started`). On a machine enrolled before this change, do this only after the first preflight on the new version: until then its mirrors are still the old `unless-stopped` containers (the next `ensure` replaces them, their spec hash changed), and a reboot in that window still starts them early once.
- [ ] Make it unstartable: `sudo chattr +i /var/lib/sdrr/mirrors/dns/unbound.conf` after appending a line with `sudo sh -c 'echo "# x" >> /var/lib/sdrr/mirrors/dns/unbound.conf'` (the rewrite then fails), and `$D rm -f sdrr-mirror-dns`. **Expect:** `sdrr status` shows `unhealthy` with `mirrors: the rack DNS cache isn't running: couldn't write its config`, and `npx wrangler tail` on WSL shows no `/jit` from this machine. Undo with `sudo chattr -i` and wait for the next preflight.

**Proves:** the DNS cache exists without anyone running a purge, the self-test's `dns_rack_cache` control works on a real host, and its OOM protection applies under the chosen runtime (CACHING "DNS cache" 🔶).

### 9.7c Cache purge while the agent runs

*From: issue #27.* Use the installed copy, as in INSTALL "Day to day".

- [ ] Note the volume ids: `$D volume ls -q --filter name=sdrr-mirror-`, plus `$D volume inspect -f '{{.CreatedAt}}' sdrr-mirror-npm-data`. With a job running, run `sudo <node> /opt/sdrr/src/<commit>/packages/cli/src/index.ts cache purge`.
  **Expect:** `Cache purged.` and exit 0. Every `sdrr-mirror-*-data` volume has a new `CreatedAt`. While it ran, `npx sdrr status` showed `mirrors: the rack DNS cache can't be checked: mirrors are locked by sdrr cache purge`. Afterwards the next preflight is healthy again, and `/run/sdrr/mirrors.lock` is gone.
- [ ] Straight after: the mirror containers keep their ids across the next preflight (`$D ps -q --filter name=^sdrr-mirror-`), so there's no double restart, and each has a `sdrr.spec` label.
- [ ] Hold the lock yourself: `sudo sh -c 'echo "{\"pid\":1,\"what\":\"a manual test\",\"since\":\"now\"}" > /run/sdrr/mirrors.lock'`, then run the purge again. **Expect:** after 2 minutes, exit 1 with `nothing was purged: mirrors are locked by a manual test (pid 1, since now)`, and the volumes are unchanged. `sudo rm /run/sdrr/mirrors.lock` afterwards.

**Proves:** a purge really wipes every volume on a running machine (C9), the agent stays out of the way while it runs, and nothing is restarted twice (CACHING "DNS cache" 🔶).

### 9.8 A container that won't go away blocks jobs

Hard to force on purpose. If `docker rm -f` ever fails on s5 (for example a hung runtime): `sdrr status` shows `container ... couldn't be removed`, its `/var/lib/sdrr/scratch/<id>` is still there, and no `/jit` request follows until it's gone. After an agent restart with the rack engine stopped (`sudo systemctl stop sdrr-docker && sudo systemctl restart sdrr-agent`), the agent stays `unhealthy` (start-up sweep failed) and starts no slot until the engine answers. Start `sdrr-docker` again afterwards.

### 9.9 Status without sudo, engine re-checks, scratch filesystem

- [ ] As a normal user: `npx sdrr status` works; `ls -ld /run/sdrr /run/sdrr-status` shows `drwx------ root` and `drwxr-xr-x root`; `cat /run/sdrr-status/status.json` holds no token.
- [ ] Set `default-runtime` in `/etc/sd-runner-rack/docker/daemon.json` to `runc` and `sudo systemctl restart sdrr-docker`. **Expect:** the next preflight shows an `engine:` problem (never runc), and no `/jit` follows. Undo it and restart.
- [ ] Add one key the checker never names, e.g. `sudo jq '."default-ulimits"={"nofile":{"Name":"nofile","Hard":1048576,"Soft":1048576}}' /etc/sd-runner-rack/docker/daemon.json` written back (keep a copy). **Expect:** the next preflight shows `daemon.json: daemon.json must be exactly what the rack writes; unexpected keys: default-ulimits` and no `/jit` follows (issue #40 S7). Put the copy back.
- [ ] `$D network inspect -f '{{json .IPAM.Config}}' sdrr0 sdrr-svc` shows each subnet with `"Gateway"` set to its `.1` (the gateway check accepts a missing field, which Docker's default IPAM fills with the same `.1`: 🔶 until this shows the field).
- [ ] `df -T /var/lib/sdrr/scratch` is the SSD's filesystem (ext4/xfs/btrfs), never tmpfs.

### 9.10 userns-remap (only once the runtime is chosen)

- [ ] Off by default. If it's turned on for the chosen runtime, repeat 9.4 with it on.
**Marker:** SANDBOX `userns-remap, where compatible with the runtime 🔶`.

## Step 10: DNS cache checks

*From: m5 §4 (the sysctl and DNS-over-TLS items), m5 §5.*

**Who:** Nico. **Where:** s5, with the agent running the DNS cache. Ask from a throwaway container on **`sdrr0`**, where jobs are (the rules drop mirror-to-mirror traffic on `sdrr-svc`, the DNS cache included):

```bash
NODEIMG=$(sudo jq -r '.images.node // .images.base' "$CFG")
q() { $D run --rm --runtime "$RT" --network sdrr0 --dns "$DNS" "$NODEIMG" node -e '
const { Resolver } = require("node:dns").promises; const r = new Resolver(); r.setServers([process.argv[1]]);
r.resolve4(process.argv[2]).then((a) => console.log(process.argv[2], "->", a.join(",")), (e) => console.log(process.argv[2], "->", e.code));' "$DNS" "$1"; }
q dnssec-failed.org
q 127.0.0.1.nip.io; q 192.168.1.1.nip.io; q 8.8.8.8.nip.io
q github.com
$D run --rm --runtime "$RT" --network sdrr0 --dns "$DNS" "$BASE" cat /etc/resolv.conf
```

In a second s5 terminal, while the queries run:

```bash
sudo tcpdump -ni any 'port 53 and not host '"$DNS"
sudo tcpdump -ni any port 853
```

**Expect:**
- `dnssec-failed.org -> ESERVFAIL` (a real answer means DNSSEC validation is off).
- `127.0.0.1.nip.io` and `192.168.1.1.nip.io` → `ENODATA` or `ESERVFAIL`, never `127.0.0.1` / `192.168.1.1`. Control: `8.8.8.8.nip.io -> 8.8.8.8`.
- `github.com` resolves; `resolv.conf` names only the rack cache.
- The first tcpdump shows **no** plain DNS leaving the host for the router; the second shows only TCP 853 to `9.9.9.9` and `1.1.1.2`.
- 🔶 The DNS cache container is up at all, which proves the namespaced `net.ipv4.ip_unprivileged_port_start` sysctl works under gVisor (Unbound binds port 53 without capabilities): `$D ps --filter name=sdrr-mirror-dns`.

**Proves:** DNSSEC validation, the rebinding filter against real upstream answers, and DNS-over-TLS only.
**Marker:** CACHING "DNS cache 🔶" → ✅ (and the matching sentence in NETWORK-ISOLATION "Allowed").

## Step 11: Mirror checks

*From: m5 §4, §7, §8.*

**Who:** Nico. **Where:** s5.

### 11.1 Mirrors under the real runtime

```bash
npx sdrr isolate --test
npx sdrr status
$D ps --format '{{.Names}} {{.Status}}' --filter name=sdrr-mirror
$D inspect sdrr-mirror-pypi --format '{{.HostConfig.Runtime}} {{.HostConfig.Dns}}'
```

**Expect:** `dns` and `pypi` running under the rack runtime (`runsc` or the chosen micro-VM runtime); `npm` running too (its digest is pinned, step 6.3; its quota is enforced by the agent, see 11.3); the self-test's mirror checks pass (jobs reach only ports 53, 4873 and 5000 on `sdrr-svc`; a mirror can't be made to fetch a LAN or arbitrary URL). The inspect line prints the runtime and `[9.9.9.9 1.1.1.2]`: mirrors other than the DNS cache resolve only through the pinned public resolvers. (m5 §4 said `[10.213.21.53]`; that changed when M4 and M5 were merged, because the rules drop mirror-to-mirror traffic.)
**Marker:** CACHING "3. Package mirrors 🔶": the isolation half. NETWORK-ISOLATION "Cache mirrors (`sdrr-svc`)" on s5.

### 11.2 Warm caches actually used

- [ ] Run W1 (nf-four, pnpm) and W2 (ninja-forms, yarn 1) twice through a flavor with the mirrors up (the M2 bench, or two real jobs). Until the npm mirror's digest is pinned, both installs come from `registry.npmjs.org` and stay cold.

**Expect:** the second run's install phase is faster, and `$D logs sdrr-mirror-npm` shows no request lines (log level warn).
🔶 yarn 1 fetches tarballs from the URLs in `yarn.lock` (`registry.yarnpkg.com`), which may bypass the npm mirror. If so, the ninja-forms install stays cold until yarn's registry rewrite is configured or the repo moves on.
**Proves:** M5's "second-run times measured on a pilot repo". Record the numbers in [PERFORMANCE.md](PERFORMANCE.md).
**Marker:** CACHING "3. Package mirrors 🔶": the speed half.

### 11.3 Known decisions to revisit (from m5 §8)

- [ ] **npm mirror quota (sudo).** Verdaccio can't cap its own disk use and Docker volumes have no size limit, so the agent's quota watchdog enforces its 15 GiB and 2,000,000 files (`AGENT_ENFORCED_QUOTAS`, `packages/agent/src/mirrors.ts`). It's tested only against a fake engine. On s5, with the npm digest pinned and the agent running the mirror:
  - **Measure:** `$D volume inspect --format '{{.Mountpoint}}' sdrr-mirror-npm-data` prints `/var/lib/sdrr/docker/volumes/sdrr-mirror-npm-data/_data`, and `sudo du -s -B1 -x -- <path>` and `sudo du -s --inodes -x -- <path>` each print exactly one `<number><TAB><path>` line (the format the agent parses). If the path or the format differs, the watchdog stops npm every round: record it. Note how long each `du` takes on a full cache.
  - **Over quota:** temporarily lower npm's `quotaBytes` in a local build (e.g. 1 MiB), run one npm install job, and restart the agent. Within 10 minutes `journalctl -u sdrr-agent` shows `over its quota (...): purging it`, the volume is new and empty, `sdrr-mirror-npm` is running again, and `sdrr status` lists the purge.
  - **Tiny files and inodes:** in a scratch copy of the volume, `sudo sh -c 'cd <path> && mkdir t && cd t && seq 1 200000 | xargs touch'`: `du -s -b` stays small while `du -s -B1` and `du -s --inodes` grow. Lower `quotaInodes` in a local build below that count: the next round purges.
  - **Can't measure:** `sudo mv` the volume's `_data` dir to `_data.off` and wait one round (`du` fails; `chmod` wouldn't, `du` runs as root). Move it back afterwards. `sdrr-mirror-npm` is stopped, `sdrr status` says why, and the next job's container has `NPM_CONFIG_REGISTRY=https://registry.npmjs.org/` (`$D inspect <job> --format '{{.Config.Env}}'`). Undo with `sudo sdrr cache purge`.
- **The GitHub cache mirror's** store has no eviction either, so it's `"agent"` too. It's not in `AGENT_ENFORCED_QUOTAS`, so it can't be on by default.
- **apt mirror off:** jobs have no root, so `apt-get install` can't run in a job. CACHING.md still lists the apt mirror: drop it from the doc, or decide jobs need system packages (they'd go in a flavor instead).
- **Playwright browsers** aren't in the `node` flavor: Playwright downloads them from its CDN with no published checksums to pin. Add them only with a pinned, verified source.
- **Corepack versions:** `COREPACK_HOME` is read-only at run time, so only the baked pnpm/yarn versions work offline. A repo pinning another version needs it added to the `node` flavor.

## Step 12: Real jobs, then the pilot repos

*From: m4 §7, §9; m5 §6; m3 §6 (first JIT runner, owner leaves, logs, revoke, audit lock); USING-THE-RACK; ROADMAP M3–M5 "done when".*

**Who:** Nico (and a repo maintainer for 12.7). **Where:** s5 and a scratch private repo, then the pilot repos.

### 12.1 The first JIT job

**First, watch the first real runner start** (s5, Nico's sudo), as soon as the machine is approved and before you push the workflow below. Until now the runner start was only reproduced with a fake JIT config and no network, under runc (`images/test-flavors-runtime.sh`), never with a real config, GitHub and the rack runtime:

```bash
$D ps --filter name=sdrr-job- --format '{{.Names}}  {{.Status}}  {{.Command}}'
j="$($D ps --filter name=sdrr-job- --format '{{.Names}}' | grep -v -- '-st-' | head -1)"; echo "$j"
sudo ls -ln "/var/lib/sdrr/scratch/${j#sdrr-job-}/cfg"
sudo grep -h -E 'Unhandled exception|connectionData|Listening for Jobs|Connected to GitHub|Session' "/var/lib/sdrr/scratch/${j#sdrr-job-}/diag/"Runner_*.log | tail -20
sudo journalctl -u sdrr-agent -u sdrr-agent-net --since -15min -o cat | grep -E 'warm runner|refused|JIT config|bad_jit_config|exit'
```

**Expect:** one `sdrr-job-<slot>-<id>` container `Up` with the command `"/home/runner/bin/Runner.Listener run"` (no `run.sh`, no `--jitconfig`); `cfg` holds exactly `.runner`, `.credentials` and `.credentials_rsaparams`, mode `-rw-------`, owner `61001 61001`; the runner log shows it connected and listening, and no `Unhandled exception`; the journal says `warm runner sdrr-<id>-0-1 (base) started`, with no `refused` and no `bad_jit_config`. In the org's runner group page the runner shows **Idle**.
If instead the container keeps being replaced every few seconds: the journal's `done ... exit <n>` and the `Runner_*.log` say why (an `Unhandled exception` at start means the config files are wrong; a net-side `jit failed: bad_jit_config: the JIT config must hold exactly ...` (and root's `broker error (not retryable, reported)` with the same text) means GitHub's JIT config has other files than the three, which refuses every job: report it).
🔶 → ✅ for "the runner starts from the agent's `_cfg` files" (ARCHITECTURE job lifecycle step 4, SANDBOX "Each job's container") only when all of this holds.

Then, in a scratch private repo in the group (or a branch of a pilot repo), run:

```yaml
jobs:
  t:
    runs-on: [self-hosted, sd-rack, linux, x64]
    permissions: { contents: read }
    timeout-minutes: 10
    steps:
      - run: id; uname -a; df -h /home/runner/_work /tmp
```

**Expect:** a runner `sdrr-<id>-0-1` appears in the `sd-runner-rack` group with the broker's labels; the job runs as uid 61001 (`RUNNER_USER`: the agent starts the container with `--user 61001:61001`); afterwards `$D ps -a` shows only the next warm runner, `/var/lib/sdrr/scratch` holds only its scratch, and `/var/lib/sdrr-spool` empties within a minute (logs uploaded by the net side).
🔶 Check whether GitHub also adds its default labels (`self-hosted`, `Linux`, `X64`) on top of ours: harmless either way, labels match case-insensitively.
**Proves:** the runner works with a read-only root and `_work`/`_diag`/`/tmp`/`_cfg` from scratch with a real JIT config (until now only a fake config, offline and under runc), the `bin/Runner.Listener run` entrypoint with the agent-written `_cfg`, and the warm-runner turnover. M3's "one JIT runner on s5 runs a job from a test repo".

### 12.2 A job in a flavor

Same, with `runs-on: [self-hosted, sd-rack, linux, x64, img-node]`.

**Expect:** as in 12.1 (the agent writes `.runner`, `.credentials` and `.credentials_rsaparams` into `_cfg` and starts `bin/Runner.Listener run`), the job runs as uid 61001, and `actions/setup-node` with `node-version: 22` finds the baked Node (`RUNNER_TOOL_CACHE=/opt/hostedtoolcache`, no download in its log).
🔶 The JIT config holds exactly those three files (`decodeJitConfig` refuses anything else). 🔶 What the runner does if GitHub sends a self-update: the runner files are read-only, so it can't install; the agent restarts a warm runner that exits either way (`images/flavors.Dockerfile`).

### 12.3 Logs reach the broker

```bash
curl -fsS -H "Authorization: Bearer $(gh auth token)" "$BROKER/logs/<runner name>" -o diag.tgz   # as an admin
tar -tzf diag.tgz | head
tar -xzOf diag.tgz | grep -E -c 'ghs_|ghp_|gho_|github_pat_|eyJ[A-Za-z0-9_-]{20,}' || true
```

**Expect:** a gzip tarball of the runner's `_diag`, and `0` token-like strings.
**Proves:** M3's "its `_diag` logs reach the broker".

### 12.4 Disk watchdog

In a test job: `fallocate -l <free space minus 9G> /home/runner/_work/fill`.

**Expect:** the job stopped, `sdrr status` notes the disk, and the scratch removed.
**Proves:** the 10 GiB floor (SANDBOX "Each job's container": size).

### 12.5 An owner leaves

**Who:** an org owner, with a throwaway member account.

- [ ] The throwaway account enrolls a test machine, an admin approves it, then an owner removes the account from the org.

**Expect:** within a day the machine turns `unhealthy`, gets 403 on `/jit`, and admins get an alert.

### 12.6 Revoke, and the audit lock

```bash
curl -fsS -X POST -H "Authorization: Bearer $(gh auth token)" "$BROKER/machines/<test machine id>/revoke" | jq
gh api /orgs/Saturday-Drive/actions/runners --jq '.runners[].name' | grep '^sdrr-<test machine id>' || echo "no runners left"   # listing org runners needs an owner
# any object under audit/ (list in the dashboard), then try to delete it:
npx wrangler r2 object delete "sdrr-broker-logs/<audit/... key>" --remote
```

**Expect:** the machine's runners disappear from the org runner list and its key gets 401; the delete is **refused** while the retention lasts.
**Proves:** revocation works, and a compromised broker couldn't erase the audit log either.

### 12.7 Pilot repos: nf-four and ninja-forms

**Who:** each repo's maintainer, with a rack admin. **Where:** browser and the repos.

- [ ] Each repo passes the [onboarding checklist](USING-THE-RACK.md#onboarding-checklist-required-before-a-repo-joins) (private, CODEOWNERS on `.github/workflows/`, read-only `GITHUB_TOKEN`, Actions can't approve PRs, actions pinned to SHAs, Dependabot, no script injection, no `pull_request_target`/`workflow_run` checking out PR code, no secrets in rack jobs).
- [ ] Each is in `config/runner-group.json` **and** in the group in the UI (nf-four only for now) (done in step 3.1); `/health` shows the watchdog `ok`.
- [ ] Their test jobs move to `runs-on: [self-hosted, sd-rack, linux, x64, img-node]` (or `img-php`), with the [hosted fallback](USING-THE-RACK.md#hosted-fallback) so a paused rack doesn't fail jobs after a day.
- [ ] Their test suites pass on the rack (the SANDBOX runtime choice also depends on this).
- [ ] **50 jobs in a row with nothing left behind** (M4 "done when"): after them, `$D ps -a` shows only warm runners, `ls /var/lib/sdrr/scratch` only their scratch, and `$D volume ls` no leftover job volumes.

**Proves:** the M4 and M5 "done when" lines on a real host; then the M6 pilot can start.

## Step 13: `sudo sdrr remove`

*From: m4 §10.*

**Who:** Nico. **Where:** s5. Run it **last**, or on a scratch box, or before re-enrolling s5.

```bash
./setup.sh remove                      # asks for sudo itself, runs /usr/local/sbin/sdrr-setup remove
dpkg -l docker-ce | tail -1
ls /etc/sd-runner-rack /etc/sdrr-agent /var/lib/sdrr /var/lib/sdrr-spool /var/lib/sdrr-setup /opt/sdrr /run/sdrr-status /run/sdrr-agent /usr/local/sbin/sdrr-setup
getent passwd sdrr-agent; getent group sdrr-agent
systemctl list-unit-files 'sdrr-*'
sysctl net.ipv4.ip_forward
sudo nft list tables
```

**Expect:** the broker revokes the machine and deletes its runners; every unit, file and package enroll added is gone: `docker-ce` removed only if enroll installed it; the `ls` fails for all nine (`/opt/sdrr` with the Node and the snapshots setup.sh made); no `sdrr-agent` user or group; no `sdrr-*` unit; `/etc/apt/keyrings` is gone only if enroll created it; `ip_forward` is back to its old value; no `sdrr` table. Then restart s5's own runners (`sudo systemctl start 'actions.runner.*'`).
**Proves:** `remove` undoes all of it on a real host (M4 "done when": *`remove` leaves a clean machine*).

**Before that, on a box you can re-enroll:** remove must keep the rules while a job might still run.

- [ ] `sudo ctr --namespace sdrr containers list --quiet` prints the rack's containers while a job runs, and nothing when idle (the check `remove` uses; the engine is already stopped when it runs).
- [ ] Leave a container in the rack's namespace, then run `sudo sdrr-setup remove` (`sudo ctr --namespace sdrr run -d docker.io/library/busybox:latest sdrr-leftover sleep 600` after `sudo ctr --namespace sdrr images pull docker.io/library/busybox:latest`). Expect exit 1, `the isolation rules were KEPT ...`, `sudo nft list tables` still shows `inet sdrr` and `bridge sdrr`, `sysctl net.ipv4.ip_forward` unchanged. Then `sudo ctr --namespace sdrr tasks kill -s KILL sdrr-leftover; sudo ctr --namespace sdrr containers rm sdrr-leftover; sudo ctr --namespace sdrr images rm docker.io/library/busybox:latest`, and `sudo sdrr-setup remove` again finishes.
- [ ] With `sdrr remove` failing like that, `sudo sdrr-setup remove` exits 1 and **keeps** `/opt/sdrr/node`, the snapshot and `/usr/local/sbin/sdrr-setup` (so remove can run again); once it finishes, they go too.

## Not covered by this list

From m4 "Not covered here", updated:
- **Image signature verification on the machine:** the agent trusts images by digest only (⚠️, `packages/agent/src/images.ts`). Signatures are checked once, by a person, before pinning (step 6.3).
- **Recording `network.wan4` automatically** (⚠️): it needs a third-party lookup of the public IP, which v1 doesn't do (step 9.5 fills it by hand).

## Source map

Where each check in the old per-milestone files went.

| Old | New |
|---|---|
| m1 §1 doctor on s5 | [7.2](#72-doctor-on-s5) |
| m1 §2 doctor on a non-Ubuntu machine | [7.3](#73-doctor-on-a-non-ubuntu-machine) |
| m1 §3 scan on your own network | [7.4](#74-scan-on-your-own-network) |
| m1 §4 scan refuses | [7.5](#75-scan-refuses-without-a-person) |
| m3 §1 App permissions | [1](#step-1-create-the-github-app), [2.1](#21-install-on-saturday-drive), deprecations 🔶 in [5.2](#52-runner-end-of-life-check) |
| m3 §2 App key as PKCS#8 | [4.2](#42-the-app-key-as-pkcs8) |
| m3 §3 Cloudflare resources | [4.1](#41-create-the-database-and-the-bucket), [4.3](#43-lock-the-audit-log), [4.4](#44-alerts-observability-deploy); `restricted_workflows` in [3.1](#31-create-the-runner-group) |
| m3 §4 Runner group id | [3.1](#31-create-the-runner-group) |
| m3 §5 Deploy | [4.4](#44-alerts-observability-deploy), [5.1](#51-the-cron-and-health) |
| m3 §6 watchdog drift, never edits | [5.3](#53-the-watchdog-stops-minting-on-drift-and-never-edits-the-group) |
| m3 §6 enrollment | [8.3](#83-approval) |
| m3 §6 first JIT runner | [12.1](#121-the-first-jit-job) |
| m3 §6 OIDC claims | [5.4](#54-oidc-claims-on-capacity) |
| m3 §6 owner leaves | [12.5](#125-an-owner-leaves) |
| m3 §6 logs | [12.3](#123-logs-reach-the-broker) |
| m3 §6 revoke, audit lock | [12.6](#126-revoke-and-the-audit-lock) |
| m4 §1 nftables bridge family | [7.6](#76-the-kernel-has-the-nftables-bridge-family) |
| m4 §2 rules load and verify | [7.7](#77-the-generated-rules-load-and-verify) |
| m4 §3 bridge table | [9.1](#91-job-to-job-traffic-on-one-bridge-is-dropped-bridge-table) |
| m4 §3b embedded DNS | [9.2](#92-jobs-cant-resolve-each-others-names-dockers-embedded-dns) |
| m4 §4 engine beside system Docker, forward drop | [9.3](#93-the-rack-engine-beside-the-system-docker-and-the-forward-drop) |
| m4 §5 enroll end to end | [8.1](#81-enroll), [8.2](#82-enroll-refuses-without-a-person) |
| PR #8 setup.sh, the two processes, update/outdated | [8.1](#81-enroll), [8.5](#85-setupshs-node-download-is-verified), [8.6](#86-the-two-agent-processes-and-the-locked-user), [8.7](#87-one-rack-configuration-update-and-outdated) |
| Rule 6 change (2026-11-20): setup from an attended Claude Code session | [8.9](#89-setup-from-an-attended-claude-code-session) |
| m4 §6 full self-test, hairpin | [9.4](#94-the-full-self-test-under-the-chosen-runtime), [9.5](#95-hairpin-nat) |
| m4 §7 a real JIT job | [12.1](#121-the-first-jit-job) |
| m4 §8 fail closed | [9.7](#97-fail-closed-for-real) |
| m4 §8b JIT config not on host command lines | [9.6](#96-the-jit-config-never-shows-on-the-host) |
| m4 §8c a container that won't go away | [9.8](#98-a-container-that-wont-go-away-blocks-jobs) |
| m4 §9 disk watchdog | [12.4](#124-disk-watchdog) |
| m4 §9b status, engine re-checks, scratch | [9.9](#99-status-without-sudo-engine-re-checks-scratch-filesystem) |
| m4 §9c existing Docker apt source | [8.4](#84-an-existing-docker-apt-source) |
| m4 §10 remove | [13](#step-13-sudo-sdrr-remove) |
| m4 "Not covered here" | [9.10](#910-userns-remap-only-once-the-runtime-is-chosen), [Not covered](#not-covered-by-this-list) |
| m5 §1 let the repo publish | [6.1](#61-let-the-repo-publish-images), [6.2](#62-the-first-publish) |
| m5 §2 pin the digests | [6.3](#63-verify-a-signature-then-pin) |
| m5 §3 runner pin PRs | [6.4](#64-runner-pin-prs) |
| m5 §4 mirrors under the real runtime | [11.1](#111-mirrors-under-the-real-runtime); sysctl and DNS-over-TLS in [10](#step-10-dns-cache-checks) |
| m5 §5 DNS cache against real upstreams | [10](#step-10-dns-cache-checks) |
| m5 §6 a real JIT runner in a flavor | [12.2](#122-a-job-in-a-flavor) |
| m5 §7 warm caches used | [11.2](#112-warm-caches-actually-used) |
| m5 §8 decisions to revisit | [11.3](#113-known-decisions-to-revisit-from-m5-8) |
