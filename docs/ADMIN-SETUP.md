# Admin setup (one time)

Who does what: **app manager** = someone who can create GitHub Apps in the org. **Owner** = a Saturday-Drive org owner. Steps marked *(owner)* likely need an owner. 🔶 = check the exact permission when doing it.

## 1. Create the GitHub App (app manager)

Org **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
|-------|-------|
| Name | `SD Runner Rack` |
| Homepage URL | this repo's URL |
| Webhook | **Off** for v1 (v2 may use `workflow_job` events for autoscaling) |
| Callback URL | Leave empty: it's ignored when the App uses the device flow |
| **Enable Device Flow** | **Checked**. `sdrr enroll` signs the owner in with it, and GitHub refuses the device flow until it's enabled |
| Permissions: Organization → **Self-hosted runners** | **Read and write** (JIT configs, reading the runner group, listing and deleting `sdrr-*` runners) |
| Permissions: Organization → **Members** | **Read-only** (is this person an active org member, are they in `runner-rack-admins`, is a machine's owner still in the org) |
| Permissions: Repository → **Metadata** | **Read-only** (whether the group's repos are private) |
| Every other permission | **No access** |
| Where can it be installed? | **Only on this account** |

Checked against GitHub's "Permissions required for GitHub Apps" reference on 2026-11-19. Two things to know:
- **Self-hosted runners: write** also allows runner-group writes, and GitHub can't split it. The rule "the broker never changes the runner group" is therefore enforced by the broker's code (an allowlist of the exact GitHub calls it may make) and by the watchdog, not by the App's permissions. See [THREAT-MODEL.md](THREAT-MODEL.md#remaining-risks-we-accept-for-v1).
- A person's GitHub sign-in is used for one call only: "who are you?". Membership and the admin team are checked with the App's own token, so they don't depend on what that person's token can see. Whether GitHub answers exactly as documented (for example 404 for a non-member) stays 🔶 until it's run against Saturday-Drive.
- **Members: read is required.** The broker asks for exactly `organization_self_hosted_runners: write`, `metadata: read` and `members: read` in every installation token (`INSTALLATION_TOKEN_PERMISSIONS` in `broker/src/github.ts`). If the App lacks any of them, GitHub refuses the token, and the broker mints nothing (fail closed). A machine's owner is marked as having left the org (permanent, re-enroll to come back) only on a definitive answer: `GET /orgs/{org}/members/{login}` says 404, GitHub listed `members` in the token it granted, and `GET /orgs/{org}/memberships/{login}` agrees. A 403, a 404 from a token without Members, or the two endpoints disagreeing is "unknown": that `/jit` gets `github_error`, an alert names the machine (at most daily), and the broker asks again on the next request. GitHub's docs don't say which status a token without the permission gets 🔶. ⚠️ The owner is recorded by **login**: an owner who renames their GitHub account looks exactly like one who left (both endpoints answer 404), so their machines are flagged and must be re-enrolled.

Then generate a **private key**. Store it **only** in the broker's secret store. Never commit it, never put it on a rack machine, never paste it in chat.

## 2. Install the App on Saturday-Drive *(owner, 🔶)*

App managers can create and configure org apps, but installing one on the org usually needs an owner, or an owner approving an install request. Note the **installation id**; the broker needs it.

## 3. Create the runner group

*(owner)* In the UI: Settings → Actions → Runner groups → New runner group.
- Name: `sd-runner-rack`
- Repository access: **Selected repositories** (none yet)
- **Allow public repositories: unchecked** (the default)

Record the group's `id`. The broker passes it on every JIT request.

Create it as a person, in the UI. Rule: the App/broker never creates or edits runner groups, so a compromised broker can't open the rack to public repos.

Adding a repo: only add **private** repos that pass the [onboarding checklist](USING-THE-RACK.md#onboarding-checklist-required-before-a-repo-joins). Then:
1. Add the repo to `config/runner-group.json` by PR.
2. Add it to the runner group in the GitHub UI (Settings → Actions → Runner groups → `sd-runner-rack` → Selected repositories).

The broker never changes the group itself (see [ARCHITECTURE.md](ARCHITECTURE.md#broker-hardening)). Until both steps match, the watchdog keeps the rack paused.

**The workflow restriction is a required decision.** The PR that records `group_id` in `config/runner-group.json` must also set `restricted_workflows`, or the broker refuses to start (`validateRunnerGroupConfig`):
- **Exact refs** (a list): the group must be restricted (`restricted_to_workflows` in GitHub) to exactly those workflows, set in the UI in the same PR.
- **`false`**, together with `workflow_restriction_risk`, a sentence saying why (for example "the Team plan group has no Workflow access setting") and accepting that every workflow in a group repo can target the rack ([THREAT-MODEL.md](THREAT-MODEL.md#remaining-risks-we-accept-for-v1)).

An omitted field never means "don't check". The watchdog compares it on every run: refs must match the live list exactly, and with `false` a group that **is** restricted is drift too (the file no longer describes it). Either way, minting stops until file and group agree.

**Restricting the group to workflows** (`restricted_to_workflows` in GitHub): list the exact refs in `config/runner-group.json` as `restricted_workflows`, in the same PR as the UI change. A reusable workflow that lives in an org repo **outside** the group's repositories (for example `Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main`, [WP-TESTING.md](WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)) is allowed only when that repo is listed in **`workflow_repositories`**, never added to `repositories` (that would give its own workflows the rack), and only at `@refs/heads/main` or a full commit SHA. The watchdog then checks every workflow repository live on each run (it must exist, be private and belong to Saturday-Drive), so **the App's installation must include that repo** (Metadata: read is enough; it is never written). ✅ GitHub documents workflow access for groups in its Enterprise Cloud and Server docs only, but our Team plan group offers it: checked on the real group on 2026-11-30 ([WP-TESTING 2.2](WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)).

The GitHub docs confirm that organizations on the **Team plan** can create custom runner groups, and that a group allows only private repos by default.

## 4. Org Actions settings *(owner)*: check these

- **Fork pull request workflows in private repos:** off, or at least "require approval".
- Allowed actions: prefer "selected", or at least require SHA pinning.
- The default `GITHUB_TOKEN` permission: **read**.
- **This repo** (sd-runner-rack, private): Settings → Actions → General → Access → "Accessible from repositories in the Saturday-Drive organization", so other org repos can call `actions/pick-runner` (the [hosted fallback](USING-THE-RACK.md#hosted-fallback)). Callers pin it to a full commit SHA.

## 5. Deploy the broker

Decided: a Cloudflare Worker with D1, R2 and a cron trigger (see [ARCHITECTURE.md](ARCHITECTURE.md#broker-implementation-two-options)). The exact deploy steps are in the [manual checklist](MANUAL-CHECKLIST.md#step-4-cloudflare-d1-r2-the-audit-lock-deploy), steps 4 and 5. It needs:

- Secrets: the App's private key (a Worker secret). Not secret, set in `broker/wrangler.toml` by PR: the App id, installation id, client id and the D1 database id. **`GITHUB_ORG_ID`** is already filled in (`67600703`, from `gh api /orgs/Saturday-Drive --jq .id`); without it `/capacity` refuses every request. While any `REPLACE_WITH_` placeholder is left, the deploy refuses (`node check-deploy.ts`, also wrangler's `[build]` command) and a Worker running anyway answers every request `503 not_configured`. The runner group id goes in `config/runner-group.json`.
- HTTPS only, and nothing else exposed.
- Storage for the machines table and the audit log.
- A GitHub team **`runner-rack-admins`**, whose members approve machines (`POST /machines/{id}/approve`).
- The **group watchdog**: a scheduled check every 5 minutes against `config/runner-group.json` in this repo. If the group drifts, JIT minting stops and the admins are alerted (see [ARCHITECTURE.md](ARCHITECTURE.md#broker-hardening)). To add a repo to the rack, update that file by PR **and** add the repo in the GitHub UI. Until both match, the watchdog keeps the rack paused.
- An alert channel (Slack or email) for watchdog, runner-version and health alerts.
- Object storage for **runner logs** (`_diag`), kept 14 days and readable by rack admins only.
- If the scale-set option is chosen ([ARCHITECTURE.md](ARCHITECTURE.md#broker-implementation-two-options)): a small always-on VM or container service for the listener, since it holds a long-running connection.
- **`config/rack.json`, by PR**, once the broker is deployed and the images are published: **the one rack configuration** every machine enforces and the broker compares them with ([ARCHITECTURE.md](ARCHITECTURE.md#one-rack-configuration)). It holds `rack_config_version` (a positive integer: bump it in every PR that changes the file), `min_agent_version` (x.y.z: agents older than this get no jobs), and the rack settings (`broker_url`, `runtime`, `runner_version`, `runner_deadline`, `probe_node`, digest-pinned `images`, `network`, `mirrors`, `limits`, `disk_floor_gib`, `job_max_hours`; the agent's own strict schema, `packages/agent/src/config.ts`). A machine's own values (`slots`, `lan`, its id and key) are refused here, and `network.resolvers` may only be `9.9.9.9` / `1.1.1.2`. The committed file was `rack_config_version: 0` (not published) until 2026-11-30, when version 1 was published with the broker URL `https://runners-broker.ninjaforms.com`. At version 0, `./setup.sh` runs its checks and stops before `sudo` with exit 4, changing nothing, and the broker mints nothing. **Everything but the broker URL is already decided** in `config/rack.draft.json` (read by nothing but the publish command; CI keeps it in step with `images/flavors.json` and the mirror catalog). Publishing is one command once the broker is deployed: `node config/publish-rack.ts --broker-url https://<broker host>` writes `config/rack.json` with the next version, validates it with the agent's and the broker's own code, prints its hash, and refuses a non-https URL, an IP literal, a LAN, reserved, wildcard-IP or tailnet name (a text check only: the review confirms it is the broker's route), a placeholder, or a `wrangler.toml` that still has placeholders ([MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md#65-publish-configrackjson)). Send the result by PR. **The broker bundles this file at deploy time**: after merging a change, deploy the broker from `main` (section 6), then every machine shows `OUTDATED` until its owner runs `./setup.sh update`; `sdrr rack` lists who is behind. Apply the D1 migrations before such a deploy (`wrangler d1 migrations apply sdrr-broker --remote`; `0002_versions.sql` adds the version columns).

## Recurring admin tasks

| When | Task |
|------|------|
| Each repo request | Check the [onboarding checklist](USING-THE-RACK.md#onboarding-checklist-required-before-a-repo-joins), then update `config/runner-group.json` by PR and the group in the UI |
| Each new machine | Approve or reject it in the broker (`GET /machines`, then `POST /machines/{id}/approve`, as a `runner-rack-admins` member: [MANUAL-CHECKLIST.md 8.3](MANUAL-CHECKLIST.md#83-approval)). Owners set machines up themselves, at the terminal or with Claude Code's `/join-rack` on that machine (THREAT-MODEL rule 6), and send you the machine id; approving stays yours, always by hand, never by an agent. Before approving: the owner is who you expect, the machine is a spare one (not a daily laptop), `./setup.sh status` on it showed the isolation checks passing. **Not a rented cloud server (VPS), until the VPS support is built** ([HARDWARE](HARDWARE.md#vps-hosts-designed-not-built)): today it would get `sd-rack` and take any rack job. Which repos use the rack stays yours too (the runner group plus `config/runner-group.json` by PR) |
| On alert | Watchdog drift: find out who changed the group in the org **audit log**. Runner-version deadline: merge the image rebuild PR |
| Monthly | Review the org audit log for runner and runner-group events, remove stale machines, and check the org Actions settings (section 4) |
| After a `config/rack.json` change is deployed | `sdrr rack`: ask the owners of `outdated` machines to run `./setup.sh update` |

## 6. Protect this repo *(owner or repo admin)*

- Branch protection on `main`: PRs required, at least 1 review.
- The broker deploys only from `main`.
- CODEOWNERS on `packages/agent/`, `packages/isolation/`, `packages/shared/`, `broker/`, `images/`, `.github/` and `config/`.

## Rotating and revoking

- **App key leaked:** revoke the key in the App settings, generate a new one, and update the broker. Existing runners finish their single job; new JIT requests use the new key.
- **Machine compromised:** `POST /machines/{id}/revoke`, then delete its runners from the org runner list.
- **Someone leaves the org:** nothing to do by hand for their machines. Once a day the broker checks each machine's owner; when the owner is no longer an active member, the machine gets no more jobs and is flagged on `GET /machines`. The flag is permanent: the machine must be removed (`sdrr remove`) and, if someone else takes it over, enrolled again by its new owner. Also remove the person from `runner-rack-admins` if they were in it.
- **Turning the whole rack off:** remove every repo from the runner group. Jobs then stay queued until they time out, so switch the workflows back to hosted runners first.
