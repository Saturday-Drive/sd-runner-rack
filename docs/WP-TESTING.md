# WordPress testing on the rack

**Status: design (2026-11-19).** Built in this repo so far, tested against fakes: the multi-version `php` image flavor (2.3, rollout step 2), the `pick-runner` action with its secrets guard (2.2, step 3), cross-repo restricted workflows in the runner-group config (2.2, step 4), and the pinned E2E snapshots with their sync script (2.5). Everything else is design. Measurements and upstream facts marked 🔶 are checked before building (M2 on s5, [TEST-PLAN-M2.md](TEST-PLAN-M2.md), or `upstream-fact-checker`).

Goal: fast test runs for Ninja Forms core and its add-ons first, with one setup that works for any WordPress plugin, theme or site. Everything below follows the hard rules: [THREAT-MODEL.md](THREAT-MODEL.md) (above all rule 3, no secrets on the rack), [CACHING.md](CACHING.md) C1–C9 and [USING-THE-RACK.md](USING-THE-RACK.md#3-what-may-run-on-the-rack).

## 1. What the repos do today

From a read-only survey of the org's CI on 2026-11-19 (workflow files and recent runs; no run was triggered).

- **One place to change.** Nearly every repo calls the reusable workflows in `Saturday-Drive/nf-workflows@main`: `unit.yml` (49 callers), `cypress.yml` (47), `central-e2e.yml` (46). They call the composite actions `action-nf-php-test`, `action-nf-js-test`, `action-cypress-tests`, `action-nf-install-toolkit` and `action-nf-central-e2e`, also at `@main`. The runner label `ubuntu-latest-m` (4 cores, 16 GB) is hard-coded in nf-workflows.
- **PHP unit tests need no WordPress and no database.** Core and every add-on checked use Brain Monkey + Mockery on PHPUnit 9.6 (8.5 in two add-ons). The matrix is PHP 8.0–8.5 (6 jobs). Composer dependencies are all public.
- **Coverage runs on every PR but is only used after merge.** `action-nf-php-test` sets `coverage: xdebug` and writes clover files on every run; Codecov upload happens only when `event != pull_request`. No coverage gate exists.
- **JS unit tests:** Jest through `wp-scripts`, Node 20, yarn 1.22 (core and 6 add-ons). The JS job caches `node_modules`.
- **E2E:** Cypress 14.5.4, headless Chrome, against WordPress started by `@wordpress/env` (Docker). Matrix PHP 8.1–8.5 × WP current / 6.9.7 / 7.0.4, on "ready for review". Add-ons test against the released core zip. Test data comes from the private `nf-e2e-test-data` repo; the specs call `npx wp-env run cli`.
- **Secrets in test jobs:** `APP_ID` + `APP_PRIVATE_KEY` (an org GitHub App token is minted inside every unit and E2E job), `PAT`, `E2E_TOOLKIT`, `CODECOV_TOKEN`, licence keys and third-party API secrets in add-on E2E.
- **Sites and themes** run no tests in CI today (site-ninja-forms only checks the Node version; ninjaforms.com has no workflows).
- **Add-ons:** 106 non-archived. 37 follow the full pattern, 12 a partial one, 7 use old inline workflows (one with `services: mysql:5.7`), 50 have no workflows. zoho-crm, scheduled-exports and trello run their PHP tests twice (a legacy `php.yml` beside `unit.yml`).

### Where the minutes go

| Job | Median | Notes |
|---|---|---|
| Core PHP unit, per PHP version | 718 s (30 jobs) | 529–660 s of it is `tests/includes` (2783 tests) under Xdebug coverage. 6 versions per run, 899 s wall per run (12 runs) |
| Core JS unit | 215 s | 73 s restoring `node_modules`, 39 s Jest |
| Core E2E, per cell | 1322 s (25 jobs) | One cell: 946 s Cypress (93 specs), 130 s starting WordPress (73 s wp-env), 83 s `yarn install` after a cache miss |
| Add-on E2E, per cell | 330–670 s | ~4 min fixed setup (toolkit, yarn, wp-env), often more than the tests (66–319 s); yarn cache missed in all 3 logs read |
| Add-on PHP unit | 14–32 s | PHPUnit itself ~1.5 s |

Volume, last 30 days: core 237 unit runs and 39 E2E runs, roughly 17,900 unit and 4,300 E2E job-minutes a month (estimate from run counts × medians).

**One measurement (2026-11-19, WSL dev box, not s5):** `tests/includes` at ninja-forms `develop` 703aec1, PHP 8.5.4, **no coverage**: 65 s wall, 49 s in tests, 2783 tests, 147 MB peak. No test class takes more than 7 s, so it splits well across processes. The hardware differs from `ubuntu-latest-m`, so this is an order of magnitude, not a like-for-like saving: 🔶 until W4 below runs on s5.

## 2. Design

### 2.1 Two lanes

| | **Rack lane (advisory)** | **Hosted lane (required)** |
|---|---|---|
| When | Every same-repo PR push | Every PR (`pull_request`), plus push to `develop`/`main`, nightly, release |
| PHP unit | The PHP versions the calling workflow asks for (any of 8.0–8.5), **no coverage**, split across processes | On PRs: one PHP version, with coverage as today. After merge: full 8.0–8.5 matrix with coverage and Codecov upload, as today |
| JS unit | Jest | Jest with coverage after merge |
| E2E | Hosted in v1 (see 2.5) | Full golden matrix |
| Secrets | **None** (2.2) | As today |
| Required status check | **Never** | **Yes** |

**The rack lane is advisory: no check that can run on the rack is ever a required status check.** At least one required check on every PR runs only on hosted runners, here the one-version hosted PHPUnit job. Checks that may run on the rack (including through hosted fallback) get names that differ from hosted-only checks, so branch protection can never require a check that might have run on a team machine ([USING-THE-RACK.md](USING-THE-RACK.md#4-things-to-know)). Even so, a PR's hosted cost drops from 6 jobs of ~12 min to one.

**Every PHP version is available on the rack; the calling workflow decides which to test** (Nico, 2026-11-19). `rack-unit.yml` takes the list as an input (for example `php-versions: '["8.0","8.5"]'`), checked against the versions the image ships; a version the image doesn't have fails the job rather than falling back.

### 2.2 No secrets on the rack (rule 3)

The rack lane is a **new reusable workflow** in nf-workflows (for example `rack-unit.yml`):
- **Permissions:** `permissions: {}` at the top level, and `permissions: { contents: read }` on the rack job, so it never gets `id-token` or any write scope, whatever the caller or the org default grants. Only the hosted `pick` job (hosted fallback) asks for `id-token: write`.
- **No secrets, enforced:** `rack-unit.yml` never references `secrets.*` and has no input meant for a credential (never add a PAT input). A caller could still pass `secrets: inherit`, so the hosted `pick` job, which the rack job `needs:`, fails the run unless the secrets context holds nothing but `github_token`. That check is built into [`pick-runner`](USING-THE-RACK.md#hosted-fallback) (`actions/pick-runner/check-secrets.sh`, a `jq` check). Composite actions can't read `secrets` themselves, so `rack-unit.yml`'s `pick` job passes its own context: `secrets-json: ${{ toJSON(secrets) }}`. In a called workflow that context holds whatever the caller passed (explicitly or with `secrets: inherit`) plus `github_token`, so the check sees exactly what the rack job could reference. The rack job depends on `pick` with a plain `needs:` (never `if: always()` or `!cancelled()`), so a failed check stops it. Running it on hosted is fine. No credentials in org or repo variables either, since `with:` can carry `vars.*`.
- **Events, enforced by GitHub before a runner is assigned:** the rack job's job-level `if:` allows only `pull_request` from the same repository (`github.event.pull_request.head.repo.full_name == github.repository`) and `push`. `pull_request_target`, `workflow_run`, forks and anything else run on hosted or not at all.
- **Checkout** with the job's own `GITHUB_TOKEN` and `persist-credentials: false`.
- **Composer** gets the job's `GITHUB_TOKEN` through `COMPOSER_AUTH` **on the `composer install` step only** (with `--prefer-dist`), never job-wide and never `composer config -g github-oauth…` (which writes it under `COMPOSER_HOME`). It is only there to avoid GitHub's anonymous API rate limit from a home IP. The token is valid until the job ends (24 h at most) and can read the repo only. A repo whose install needs any other token stays hosted.
- No Codecov upload, no private toolkit, no npm.pkg.github.com.

**nf-workflows becomes part of the rack's trusted base.** Whoever can push to its `main` decides what the rack job runs. So, before the first rack job: branch protection on nf-workflows `main`, CODEOWNERS on `rack-unit.yml` so that every change needs an engineer's review (Stuart or any other engineer, Nico 2026-11-19), with rack admins notified, and every `uses:` inside `rack-unit.yml` (the org's own actions included) pinned to a full commit SHA.

**Runner-group restriction.** The group is restricted to the one exact ref `Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@refs/heads/main` (never a wildcard), plus the exact refs of any other rack workflow already in use (nf-four's, or it loses the rack).

What GitHub documents (checked 2026-11-19, [Managing access to self-hosted runners using groups, "Changing which workflows can access a runner group"](https://docs.github.com/en/enterprise-cloud@latest/actions/how-tos/manage-runners/self-hosted-runners/manage-access#changing-which-workflows-can-access-a-runner-group)): "Use the full path, including the repository name and owner." "Pin non-reusable workflows to a branch." "Pin reusable workflows to a branch, tag, or full SHA." "Only jobs directly defined within the selected workflows will have access to the runner group." GitHub's announcement ([2022-03-23](https://github.blog/2022-03-23-github-actions-secure-self-hosted-runners-specific-workflows/)) describes this pattern: one reusable workflow selected on a group, so that "Other workflows in the organization can't access these runners unless they also use the reusable deployment workflow." So a reusable workflow from another repo is accepted, and it applies to callers: the jobs defined in `rack-unit.yml` get the group when a repo that has access to the group calls it; the caller's own jobs and nf-workflows' other workflows don't.
- ⚠️ **Plan availability.** That section is in the GitHub Enterprise Cloud and Server editions of the page. The Free/Pro/Team edition ([manage-access](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/manage-access)) has no workflows section, only a note that owners "can set a policy". Saturday-Drive is on the Team plan ([ADMIN-SETUP.md](ADMIN-SETUP.md#3-create-the-runner-group)). Whether the org's group offers workflow access at all must be checked on the real group (Settings → Actions → Runner groups → `sd-runner-rack`, or the group's `restricted_to_workflows` field). **If it doesn't, the rack can't be limited to `rack-unit.yml`**: every workflow in a repo that has the group could target it. The defences are then the rest of 2.2 (no secrets, events, permissions), the advisory-only lane, and keeping repos with deploy secrets off the rack, and the add-on rollout (step 6) waits for a security review of that gap.
- 🔶 The exact form GitHub stores in `selected_workflows` (`@refs/heads/main` or `@main`) is checked on the real group. The watchdog compares it exactly, so a different form pauses the rack (fail closed) until `config/runner-group.json` matches.
- **Config check, built:** `packages/shared/src/runner-group.ts` accepts a restricted workflow outside the group's `repositories` only when its repo is listed in a separate field, `workflow_repositories` (never also in `repositories`, in any case), and only at `@refs/heads/main` or a full commit SHA (no wildcard, other branch, tag or short SHA). Every listed repo must host one of the restricted workflows. The broker watchdog checks each one live on every run (`GET /repos/Saturday-Drive/<name>`, read-only): missing or invisible to the App, not private (public or internal), another owner, or answered under another name pauses minting. Tests: `packages/shared/test/runner-group.test.ts`, `broker/test/workflow-repos.test.ts`. The App's installation must include the workflow repo for that lookup ([ADMIN-SETUP.md](ADMIN-SETUP.md#3-create-the-runner-group)).

### 2.3 The image: a `php` flavor that already has every version

`shivammathur/setup-php` installs PHP with sudo, and jobs have no root, so the rack lane doesn't use it (hosted fallback runs keep using setup-php). The `php` flavor instead ships every version side by side and the workflow picks one by `PATH` (`PATH=/opt/php/8.0/bin:$PATH`). **Built** in `images/flavors.Dockerfile` (`php` target, on top of the `node` flavor) with `images/php-setup.sh`; tested by `images/test-php-setup.sh`, `packages/mirrors/test/php-flavor.test.ts` and `images/test-flavors-runtime.sh`. Built and run locally on a WSL dev box on 2026-11-19, not yet in CI or on s5.
- **PHP 8.0, 8.1, 8.2, 8.3, 8.4 and 8.5**, each at `/opt/php/<ver>/bin/php`; plain `php` is 8.3. The list is `PHP_VERSIONS` in the Dockerfile, also in `/opt/php/versions` and the image label `org.saturdaydrive.sdrr.php-versions`, which `rack-unit.yml` can check a requested version against. There's no `php-config` (it comes with the `-dev` packages, which nothing needs yet).
- Every version loads mbstring, xml, dom, curl, zip, gd, intl, sodium, mysqli, pdo_mysql, bcmath and sqlite3. **pcov and Xdebug are installed but not loaded.** Because they aren't loaded, `-d xdebug.mode=coverage` alone does nothing; coverage needs the extension loaded too: `php -d zend_extension=xdebug.so -d xdebug.mode=coverage …` or `php -d extension=pcov.so -d pcov.enabled=1 …`. The build disables both with `phpdismod -v ALL -s ALL xdebug pcov` under `set -e` (the old `|| true` is gone), then **fails** unless every version's `php -m` lists all the extensions above and neither pcov nor Xdebug, no `conf.d` entry for either is left, and each switch line above turns on exactly its extension. The runtime test checks the same in the built image, read-only and offline.
- Composer 2.11.2 (already pinned), **wp-cli 2.12.0** (the newest release on 2026-11-19). Its GitHub releases publish `.asc`, `.sha512`, `.sha256` and `.md5` for every `.phar`; `images/fetch-toolchains.sh wpcli` checks the signature against the pinned WP-CLI Releases key `63AF7AA15067C05616FDDD88A3A2E8F226F0BC06` (the key the [WP-CLI install guide](https://make.wordpress.org/cli/handbook/guides/installing/) points to, `wp-cli/builds` `wp-cli.pgp`), the published SHA-512, and our own SHA-256. Node 22 (`/opt/node22/bin`) and yarn 1.22.22 / pnpm through Corepack come from the `node` flavor underneath (Node 24 stays the default `node`, as in every flavor), plus git, jq, zip, unzip, rsync and svn.
- **PHP 8.3 comes from Ubuntu 24.04** (`8.3.6-0ubuntu0.24.04.x`). Everything else comes from **Ondřej Surý's PPA** (`ppa.launchpadcontent.net/ondrej/php/ubuntu`, suite `noble`), which has 8.0–8.5 for noble (checked 2026-11-19, the PPA's `Packages` index: 8.0.30, 8.1.34, 8.2.35, 8.3.36, 8.4.27, 8.5.12). Three things must come from the PPA even for 8.3: Xdebug and pcov (the PPA's per-version packages declare `Breaks:` on Ubuntu's `php-xdebug` and `php-pcov`, so they can't be mixed) and `php-common` (`php8.4-common` and `php8.5-common` need `php-common (>= 2:95~)`; Ubuntu has `2:93ubuntu2`).
- **The PPA key is pinned** in `images/keys/ondrej-php-ppa-key.asc` with `ondrej-php-ppa-key.fingerprint`: `B8DC7E53946656EFBCE4C1DD71DAEAAB4AD4CAB6`, the `signing_key_fingerprint` Launchpad's API gives for `~ondrej/+archive/ubuntu/php`, fetched from `keyserver.ubuntu.com`; on 2026-11-19 it made a valid signature on the noble `InRelease` (which also carries a second signature from the PPA's old 1024-bit key `14AA40EC0831756756D7F66C4F4EA0AAE5267A6C`, which we don't trust). The fetch stage refuses the key file unless it holds exactly one primary key with that fingerprint, not expired or revoked (`fetch-toolchains.sh aptkey`); only then does it become the source's `Signed-By` keyring.
- **apt preferences** (`images/apt/ondrej-php.pref`) let the PPA supply only an exact list of package names (per version: `-cli`, `-common`, `-readline`, `-opcache` up to 8.4, and the extension packages; for 8.3 only `-xdebug` and `-pcov`; and `php-common`), at priority 500, and pin everything else it carries to -1. They match on the release's `Origin: LP-PPA-ondrej-php`, not the host, since the runner image already ships another PPA from the same host. After installing, the build fails if any package with a PPA version isn't in that list, if `php8.3-cli` isn't Ubuntu's, or if another version's CLI isn't the PPA's. Exact versions are printed in the build log and kept in `/opt/php/packages.txt`.
- **No fallback.** `apt-get update --error-on=any` fails the build when the PPA can't be fetched or its signature doesn't verify, and the install fails without it. **Switching source (a different key) is a reviewed pin PR.** The PPA's own description (2026-11-19) says it "is in process of being merged into https://packages.sury.org/php/", that `packages.sury.org` is the canonical source for Ubuntu Resolute, and that "you can still use this repository for Ubuntu Jammy and Ubuntu Noble". `packages.sury.org/php` already serves a noble suite, signed by a different key (`15058500A0235D97F5D10063B188E2B695BD4743`), and was a point release ahead of the PPA for 8.2, 8.3, 8.4 and 8.5 that day. We stay on the Launchpad PPA (built on Launchpad from uploaded sources) until the maintainer's migration note for noble appears; ⚠️ if the PPA starts lagging on security releases, that switch becomes urgent. PHP 8.0 and 8.1 get no security fixes upstream: they're acceptable only as test targets inside the sandbox.
- The image is rebuilt weekly and takes new upstream releases after a 14-day soak, like every flavor.

### 2.4 Speed

1. **No coverage in the rack lane.** The survey and the measurement above point to Xdebug coverage as most of the 9–11 minutes; 🔶 until measured on s5. Coverage stays as today on hosted runners. Moving coverage to after merge only is an idea for later, not part of this plan (Nico, 2026-11-19).
2. **Split across processes.** The rack job runs the suite as N PHPUnit processes over a split of the test files (paratest, or a small split script in the workflow), N = the slot's CPUs. Brain Monkey tests share no database, so nothing has to be isolated per process.
3. **Warm Composer and yarn caches.** Restores use entries saved by the hosted `develop` lane with the same key and paths; the rack lane never saves. Cached paths are only `composer config cache-dir` and the yarn cache dir, the same on hosted and in the image, never `vendor/`, `node_modules` or `COMPOSER_HOME` (which can hold an `auth.json` with a token). The save `if:` limits uploads; isolation between PRs comes from GitHub's cache scoping (C1), not from the `if:`. Until the GitHub cache mirror ships (it's off behind a flag), restores come from GitHub over the host's internet, not from local disk. Composer zipballs from GitHub usually have no checksum in `composer.lock`, so unlike yarn (C9) a Composer cache entry is trusted on GitHub's scoping alone.
4. **Fewer jobs.** Drop the duplicate legacy `php.yml` in zoho-crm, scheduled-exports and trello.

Expected order for core per PR (🔶, to be measured): from 6 hosted jobs of ~12 min to one hosted job of a minute or two plus parallel rack jobs of about a minute each.

### 2.5 E2E and WordPress integration tests

**v1: E2E stays on hosted runners.** Not because of Docker alone: today's E2E needs the org App token (private toolkit and test data), licence keys and third-party API secrets, which rule 3 keeps off the rack. Quick wins on hosted meanwhile: fix the yarn cache key (it missed in every log read) and cache the Cypress binary.

**Later, a `wp` flavor** for E2E and for any plugin, theme or site using WordPress's own test suite (`WP_UnitTestCase`), with no Docker in the job:
- Everything above, plus MariaDB server run inside the job's container as the job user, socket only (`skip-networking`), data on the job's SSD scratch volume (never tmpfs), with settings for throwaway data (`innodb_flush_log_at_trx_commit=2`, `innodb_doublewrite=OFF`, no binlog). 🔶 that it runs well under gVisor, with native AIO on and off.
- WordPress core (latest, latest−1, the minimum the repos support) and the `wordpress-develop` test library pinned to a commit SHA, both baked in with our own SHA-256. 🔶 Whether wordpress.org signs release archives (its release page lists only MD5 and SHA-1; core updates have been signature-checked since 5.2) decides whether we can also verify a signature. `install-wp-tests.sh` is not run in jobs: it downloads with no checksum, and it skips the download when `WP_CORE_DIR` and `WP_TESTS_DIR` already exist.
- A pre-installed database for each baked WP version, copied into place at job start instead of running the installer.
- A web server for E2E (PHP's built-in server or nginx + php-fpm) bound to 127.0.0.1, and the Cypress binary and a browser pinned by our own SHA-256, or by a signing key where one exists (🔶 Chrome's apt repository).
- The E2E toolkit already supports an external WordPress (`--skip-wp-env`, `--external-url`, `--wp-cli-prefix`); core's `util-ninja-forms.js` hard-codes `npx wp-env run cli` and would need to call `wp` directly.

**The E2E toolkit and test data move into this repo** (Nico, 2026-11-19), so the rack's E2E jobs get them from the image, with no token. The original `nf-e2e-testing-toolkit` and `nf-e2e-test-data` repos stay on GitHub and keep working for hosted runs (wp-env), so both paths stay available. A scan on 2026-11-19 found no real credentials or personal data in either repo, history included: the test data uses made-up values (`example.test` addresses, fake Stripe tokens), and the toolkit's token mentions are documentation placeholders. Its committed `coverage/` reports and `.claude/` notes aren't imported.

**The originals stay the source of truth** (Nico, 2026-11-19): engineers keep working in `nf-e2e-testing-toolkit` and `nf-e2e-test-data` as today. This repo holds a **pinned snapshot** of each (exact source commit plus our own SHA-256 of the imported tree, recorded next to it). A sync script, run by a person, imports a chosen commit, re-runs the secrets and personal-data scan, and the result lands only as a reviewed PR here; nothing pulls the originals automatically. The `wp` flavor bakes the pinned snapshot in, so a rack E2E job uses exactly the reviewed copy and needs no token. The rack lags the originals until each sync PR is merged.

**Built:** `wp/e2e/sync.sh` (bash, run by a person at a terminal; it refuses without a TTY or inside CI, like `setup.sh`).
- `wp/e2e/sync.sh import <toolkit|data> <40-hex commit>` fetches the source's default branch into a temp bare repo with the person's own git credentials (no token is read, passed or stored; the temp dir is deleted) and refuses a commit that isn't on it (an unmerged branch or a PR head). Before writing anything it refuses symlinks, submodules, odd modes, `..`, `.` or `.git` components, control characters, files over 10 MiB and trees over 50 MiB. It writes each file's exact blob bytes (`git cat-file`, not `git archive`, which applies the source's export-ignore, export-subst and eol attributes).
- **Left out:** at the top level `.github/` (the original's CI), `.claude/` (agent notes), `coverage/` (generated reports), `__tests__/` and `jest.config.js` (the toolkit's own unit tests; jest isn't a runtime dependency), `.vscode/`, `.idea/`; at any depth `node_modules/`, `.gitignore`, `.gitattributes`, `.gitmodules` (they would change how this repo ignores, normalises or nests the copy) and `.DS_Store`. Files this repo's `.gitignore` would drop, and names it never tracks (`.env`, keys, databases), are refused.
- **Scan:** real credential formats (GitHub, Stripe live/test and webhook, AWS, private key blocks, Slack, Google, OpenAI/Anthropic, GitLab, npm, SendGrid, credentials in URLs), email addresses outside reserved test domains (`example.com`, `.test`, `.invalid`, …) and image metadata (EXIF, XMP GPS). A hit fails the import. It prints the file, line, kind and the match's SHA-256, never the match. A documentation placeholder is allowed only by an exact (SHA-256, file) entry with a reason in `wp/e2e/scan-allowlist.txt`.
- `wp/e2e/<name>.lock.json` records the source repo, commit, import date, counts, the exclusions and `tree_sha256`: the SHA-256 of one line `<100644|100755> <sha256> <path>` per file, sorted by path bytes. `wp/e2e/.gitattributes` marks the copies `-text`, so git never rewrites their bytes.
- **CI:** `wp/e2e/sync.sh verify` and `wp/e2e/snapshot.test.ts` (an independent TypeScript implementation of the hash) fail on a hand edit that doesn't also update the lock file, a stray file or a symlink, and re-run the scan. `wp/e2e/test-sync.sh` tests the script against fixture repos.
- **Provenance, by the reviewer:** CI can't tell where the files came from (a PR could edit files and rewrite the lock hash), and it has no access to the source repos. So every PR that touches `wp/e2e/` gets `wp/e2e/sync.sh check toolkit` / `check data` from its reviewer: it re-fetches `source_commit` (still on the default branch), rebuilds the snapshot with the same rules and fails unless the rebuild, the lock file and the committed files all match. Recommended, a repo setting for an admin: a CODEOWNERS entry on `wp/e2e/**` with branch protection, so such a PR always gets that review.
- **Before the `wp` flavor bakes it in:** the toolkit's `package.json` has a `postinstall` script, caret-range dependencies and no lockfile, `templates/github-workflow.yml` uses tag-pinned actions, and `bin/update.js` builds token URLs. The image build needs a committed lockfile and `npm ci --ignore-scripts`, and those templates must never be copied into a workflow here (SECURITY.md pinning).

**Imported 2026-11-19**, each at its default branch HEAD that day, and confirmed with `sync.sh check` on 2026-11-20:

| Snapshot | Source commit | Files | `tree_sha256` |
|---|---|---|---|
| `wp/e2e/toolkit` | `Saturday-Drive/nf-e2e-testing-toolkit@7144d7f30d7885d0952fa6cfc9f12e38513a9b05` | 63 | `4d4bca08d2612f179f6081587d1a11973408e531178beaa853d1faa09bb569e8` |
| `wp/e2e/data` | `Saturday-Drive/nf-e2e-test-data@e42b9b8f75bff6ffc2585fe47afc6980d916c1dd` | 117 | `c6d32718b3917e4f8d0d934639303173bbf48cac1d164cf3aff731332a575031` |

The scan found no credentials. Every hit was a placeholder, reviewed by hand and allowlisted: URL templates (`${PAT}`, `${env.GITHUB_TOKEN}`, the word `TOKEN`), `YOUR_TOKEN@github.com`, GitHub's fixed `x-oauth-basic` user, the product's public `support@ninjaforms.com`, and made-up form values (`test@test.com`, `your@email.com`, `Email1@field.content`). The one JPEG (in both repos) has no EXIF or XMP block. **Licence:** the toolkit's `package.json` and README say GPL-2.0-or-later. Its `LICENSE` file is the GPL v2 notice with a link to the full text, which is why GitHub shows "Other". Nothing in it or the README forbids copying, and the copy keeps `LICENSE`. The test data repo has no licence file. Both are Saturday-Drive's own private repos, copied into another private Saturday-Drive repo.

Still to decide before E2E moves: which specs can run without licence keys and SaaS secrets (those that can't stay hosted), and whether micro-VMs (if M2 picks them) change the Docker answer.

## 3. Measurements for M2 (s5)

- **W4** becomes core `tests/includes` at the pinned commit on PHP 8.0 and 8.5, three ways: no coverage, pcov, Xdebug; one process vs N processes.
- **W7 (new, after the `wp` flavor):** MariaDB start + restore of the pre-installed DB, and a small `WP_UnitTestCase` suite, under the chosen runtime, with native AIO on and off.
- Check that `composer install` from a warm cache with the job's `GITHUB_TOKEN` finishes without rate-limit errors.

## 4. Rollout

1. **Quick win on hosted, no rack needed** (PR to nf-workflows / the action repos): fix the E2E yarn cache and drop the duplicate legacy `php.yml` runs. Today's hosted minutes drop with no security change.
2. **This repo, built:** the multi-version `php` flavor, with tests (version list, every version's extensions, pcov/Xdebug off by default, pinned keys and checksums) (2.3).
3. **This repo, built:** the `pick-runner` action for [hosted fallback](USING-THE-RACK.md#hosted-fallback) (`actions/pick-runner/`), including the secrets check from 2.2. Before other repos can use it, this repo's Actions access setting must allow org repositories.
4. **This repo, built:** the reviewed `runner-group.ts` change for a restricted workflow in another org repo (`workflow_repositories`, 2.2), with negative tests. First check on the real group whether the Team plan offers workflow access at all (⚠️ in 2.2).
5. **nf-workflows:** branch protection and CODEOWNERS first, then `rack-unit.yml` (2.2), and the required hosted one-version job on PRs.
6. **Pilot on ninja-forms core** (already in the runner group). Then add-ons one by one: each goes through the [onboarding checklist](USING-THE-RACK.md#onboarding-checklist-required-before-a-repo-joins) and a reviewed `runner-group.json` PR. Site repos get extra care: that's where deploy secrets live.
7. **Later:** the `wp` flavor and E2E (2.5).

## 5. Decisions

Made (Nico, 2026-11-19):
1. **PHP versions:** the rack offers every version; each calling workflow decides which ones to test.
2. **Coverage:** stays as today on hosted runners. Coverage after merge only is kept as an idea for later.
3. **E2E toolkit and test data:** imported into this repo for the rack, originals kept on GitHub for hosted runs.
4. **Reviews in nf-workflows:** Stuart or any other engineer.
5. **Source of truth for the E2E toolkit and data:** the original repos; this repo keeps a pinned, reviewed snapshot (2.5).

Open:
1. Which E2E specs can run without licence keys and SaaS secrets.
