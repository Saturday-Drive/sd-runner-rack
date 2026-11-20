# wp/workflows: the rack lane for nf-workflows (handover)

Rollout step 5 of [WP-TESTING.md](../../docs/WP-TESTING.md#4-rollout), prepared here for an engineer (Stuart or any other) to review and copy into `Saturday-Drive/nf-workflows`. **Nothing here has run on a real runner: tested against fakes** (the checker's tests below), and `actionlint` was not run on these files.

| File | What |
|---|---|
| `rack-unit.yml` | The reusable rack workflow (`on: workflow_call`): hosted `pick` job, then one rack job per PHP version, no coverage, no secrets ([WP-TESTING.md 2.2](../../docs/WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)) |
| `example-caller.yml` | A plugin repo's `unit.yml`: the advisory rack lane plus the required hosted one-version job |
| `CODEOWNERS.example` | The lines for nf-workflows' `.github/CODEOWNERS` |
| `check-rack-workflow.ts` | Refuses a rack workflow (or a caller, with `--caller`) that breaks a 2.2 rule it checks. A guardrail for review, not the boundary: CODEOWNERS review and pick-runner's runtime secrets guard are. Tests: `node --test wp/workflows/check-rack-workflow.test.ts` (part of `npm test`) |

## In nf-workflows, in this order

1. **Branch protection on `main`** (a repo admin): require a pull request, "Require review from Code Owners", no force pushes, no deletions, and include administrators. Whoever can push to `main` decides what runs on team machines.
2. **CODEOWNERS** from `CODEOWNERS.example`, with the real team names, merged under that protection.
3. **Copy `rack-unit.yml`** to `.github/workflows/rack-unit.yml` unchanged, and run the checker on the copy from an sd-runner-rack checkout: `node wp/workflows/check-rack-workflow.ts <path-to-nf-workflows>/.github/workflows/rack-unit.yml`. The `pick-runner` pin is sd-runner-rack `main` at `84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c`; this repo's Settings → Actions → General → Access must allow org repositories first ([ADMIN-SETUP.md](../../docs/ADMIN-SETUP.md#4-org-actions-settings-owner-check-these)).
4. **Runner group** (an org owner, then a reviewed `config/runner-group.json` PR here): restrict `sd-runner-rack` to exactly `Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main`, never a wildcard, plus the exact refs of any rack workflow already in use (nf-four's). nf-workflows goes in `workflow_repositories`, not `repositories`. 🔶 Whether GitHub stores `@refs/heads/main` or `@main` is checked on the real group; the watchdog pauses the rack until the config matches.
5. ⚠️ **Team plan:** GitHub documents workflow access for runner groups only in its Enterprise editions. Check on the real group (Settings → Actions → Runner groups → `sd-runner-rack`) whether it offers "Selected workflows" at all. If not, the rack can't be limited to `rack-unit.yml`, and the add-on rollout waits for a security review of that gap ([WP-TESTING.md 2.2](../../docs/WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)).
6. **Pilot on ninja-forms core** with a caller like `example-caller.yml`: the rack job is never a required status check; the hosted one-version job is.

## Things a caller must know

- **Never pass `secrets:`** (above all `secrets: inherit`). The pick job fails the run on purpose if any secret arrives.
- **The calling job grants `contents: read` and `id-token: write`.** A called workflow can only lower the caller's permissions; `rack-unit.yml` gives `id-token` to the hosted pick job only (to ask the broker), never to the rack job. Without it, pick still works but always picks the hosted fallback.
- Forks, `pull_request_target` and `workflow_run` never reach the rack: both jobs skip. The hosted required job covers them.
- On the rack the job takes PHP from the image (`/opt/php/<ver>/bin`, checked against `/opt/php/versions`); on hosted fallback it uses `setup-php`. A version the image doesn't ship fails the job.
- Composer gets the job's own `GITHUB_TOKEN` on the `composer install` step only. That step also runs the repo's Composer scripts and plugins with the token in their environment; it can only read this repo and ends with the job. Pass `composer-flags: --no-scripts --no-plugins` if the suite doesn't need them.
- The rack job's timeout is fixed at 30 minutes, not an input; the checker allows a literal of at most 60.
- **Bumping pick-runner** means changing `PICK_SHA` in `check-rack-workflow.ts` and the pin in `rack-unit.yml` in one reviewed PR here, then copying the file to nf-workflows again. The checker refuses any other SHA, because pick-runner carries the secrets guard.
- **Composer cache** (WP-TESTING 2.4 item 3): both lanes restore Composer's download cache (`COMPOSER_CACHE_DIR=/tmp/sdrr-composer-cache`, keyed by OS, PHP version and `composer.lock`, no `restore-keys`); only a push to the default branch saves it. A pull-request job never uploads, and `vendor/` and `COMPOSER_HOME` are never cached. The first default-branch push after a lockfile change fills each PHP version's entry; the hosted lane's existing caches (other paths and keys) aren't reused. The checker refuses the combined `actions/cache`, a save step without the default-branch guard, `restore-keys`, and any cache dir but `/tmp/sdrr-composer-cache`. A rack job may use only `actions/checkout`, `shivammathur/setup-php`, `actions/cache/restore` and `actions/cache/save`, written exactly (so no other cache action, case or path form slips past the cache rules). It is a guardrail: GitHub's cache scoping is the boundary.
- Not built yet: splitting across processes (pass a paratest command as `test-command`).
