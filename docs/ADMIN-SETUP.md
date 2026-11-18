# Admin setup (one time)

Who does what: **app manager** = someone who can create GitHub Apps in the org. **Owner** = a Saturday-Drive org owner. Steps marked *(owner)* likely need an owner. 🔶 = check the exact permission when doing it.

## 1. Create the GitHub App (app manager)

Org **Settings → Developer settings → GitHub Apps → New GitHub App**.

| Field | Value |
|-------|-------|
| Name | `SD Runner Rack` |
| Homepage URL | this repo's URL |
| Webhook | **Off** for v1 (v2 may use `workflow_job` events for autoscaling) |
| Permissions: Organization → **Self-hosted runners** | **Read and write** |
| Every other permission | **No access** |
| Where can it be installed? | **Only on this account** |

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

The GitHub docs confirm that organizations on the **Team plan** can create custom runner groups, and that a group allows only private repos by default.

## 4. Org Actions settings *(owner)*: check these

- **Fork pull request workflows in private repos:** off, or at least "require approval".
- Allowed actions: prefer "selected", or at least require SHA pinning.
- The default `GITHUB_TOKEN` permission: **read**.

## 5. Deploy the broker

Hosting is still an open decision (see [ROADMAP.md](ROADMAP.md)). Whatever runs it needs:

- Secrets: the App id, installation id, private key and runner group id.
- HTTPS only, and nothing else exposed.
- Storage for the machines table and the audit log.
- A GitHub team **`runner-rack-admins`**, whose members approve machines (`POST /machines/{id}/approve`).
- The **group watchdog**: a scheduled check every 5 minutes against `config/runner-group.json` in this repo. If the group drifts, JIT minting stops and the admins are alerted (see [ARCHITECTURE.md](ARCHITECTURE.md#broker-hardening)). To add a repo to the rack, update that file by PR **and** add the repo in the GitHub UI. Until both match, the watchdog keeps the rack paused.
- An alert channel (Slack or email) for watchdog, runner-version and health alerts.
- Object storage for **runner logs** (`_diag`), kept 14 days and readable by rack admins only.
- If the scale-set option is chosen ([ARCHITECTURE.md](ARCHITECTURE.md#broker-implementation-two-options)): a small always-on VM or container service for the listener, since it holds a long-running connection.

## Recurring admin tasks

| When | Task |
|------|------|
| Each repo request | Check the [onboarding checklist](USING-THE-RACK.md#onboarding-checklist-required-before-a-repo-joins), then update `config/runner-group.json` by PR and the group in the UI |
| Each new machine | Approve or reject it in the broker |
| On alert | Watchdog drift: find out who changed the group in the org **audit log**. Runner-version deadline: merge the image rebuild PR |
| Monthly | Review the org audit log for runner and runner-group events, remove stale machines, and check the org Actions settings (section 4) |

## 6. Protect this repo *(owner or repo admin)*

- Branch protection on `main`: PRs required, at least 1 review.
- The broker deploys only from `main`.
- CODEOWNERS on `src/agent/`, `src/isolation/` and `broker/`.

## Rotating and revoking

- **App key leaked:** revoke the key in the App settings, generate a new one, and update the broker. Existing runners finish their single job; new JIT requests use the new key.
- **Machine compromised:** `POST /machines/{id}/revoke`, then delete its runners from the org runner list.
- **Turning the whole rack off:** remove every repo from the runner group. Jobs then stay queued until they time out, so switch the workflows back to hosted runners first.
