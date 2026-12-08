# Using the rack from a repo

## 1. Ask for access

Open an issue in this repo with the repo name and the checklist below filled in. A rack admin checks it, adds the repo to `config/runner-group.json` by PR, and adds it to the `sd-runner-rack` runner group. **Only private repos are accepted.**

### Onboarding checklist (required before a repo joins)

A repo's workflows decide what runs on teammates' machines, so the repo must follow GitHub's secure-use guidance:

- [ ] The repo is **private**, and fork pull-request workflows are off (or need approval).
- [ ] **CODEOWNERS covers `.github/workflows/`**, and branch protection on the default branch requires a CODEOWNERS review. Workflow changes then need a designated reviewer.
- [ ] The default **`GITHUB_TOKEN` permission is read-only**; jobs raise permissions individually, and only when needed.
- [ ] **"Allow GitHub Actions to create and approve pull requests" is off.**
- [ ] **Every third-party action is pinned to a full commit SHA** taken from the action's own repository, not a fork.
- [ ] **Dependabot keeps actions up to date** (the `github-actions` ecosystem in `dependabot.yml`), and dependency review runs on pull requests.
- [ ] **No script injection:** untrusted values (`github.event.*`, branch names, PR titles) never appear inline in `run:` steps. Put them in `env:` first and use the quoted shell variable instead:
  ```yaml
  - env:
      TITLE: ${{ github.event.pull_request.title }}
    run: echo "$TITLE"
  ```
- [ ] **No `pull_request_target` or `workflow_run` workflow checks out PR code** on any runner.
- [ ] The jobs meant for the rack follow section 3 below: no secrets, no `id-token: write`, no deploys.
- [ ] A WordPress repo that calls nf-workflows' `rack-unit.yml`, `rack-integration.yml` or `rack-e2e.yml` passes it no `secrets:` (never `secrets: inherit`), calls it at `@main`, and keeps a hosted-only job as its required check: `node wp/workflows/check-rack-workflow.ts --caller <its workflow>` checks these (a guardrail; the review is still needed) ([`wp/workflows/`](../wp/workflows/README.md)).
- [ ] Recommended: CodeQL (which includes Actions workflow checks) and OpenSSF Scorecard are enabled.

## 2. Target the rack

```yaml
jobs:
  test:
    runs-on: [self-hosted, sd-rack, linux, x64]
    permissions:
      contents: read          # always set the minimum
    timeout-minutes: 30       # always set a timeout
    steps:
      - uses: actions/checkout@<full-sha>   # pin actions to SHAs
      - run: npm ci && npm test
```

Available labels: `sd-rack` (or `sd-rack-small`, below), `linux`, `x64` / `arm64`, `cpus-<n>`, `ram-<n>gb`, `x64-v2` / `x64-v3`, `ssd`, image flavors `img-node` / `img-php` / `img-wp` / `img-wp-e2e` / `img-android`, and admin-assigned pools such as `pool-appnow`.

- **v1 runs Linux jobs only**, in a container on Ubuntu hosts. There's no `macos` or `windows` label.
- **Light jobs can use the low-memory machines:** ask for `sd-rack-small` **instead of** `sd-rack` (`runs-on: [self-hosted, sd-rack-small, linux, x64]`). Those machines have about 1.5 GiB per job (a hard cap, no swap), a single slot, often a spinning disk, and no package mirrors, so installs come cold from the public registries. They suit lint, small unit tests and scripts. A job that goes over the cap is killed. A job that asks for `sd-rack` never lands there. See [HARDWARE](HARDWARE.md#low-memory-machines).
- **VPS hosts (designed, not built yet) take only jobs that opt in:** they will carry `sd-rack-vps` (or `sd-rack-vps-small`) instead of `sd-rack`, so `sd-rack` jobs never land on rented cloud servers. See [HARDWARE](HARDWARE.md#vps-hosts-designed-not-built).
- **Always state the architecture** (`x64` or `arm64`). Arm64 hosts may join later.
- **Pick an image flavor** so your toolchain is already installed. The default `base` image has git, Node 24 LTS, Python, build-essential and the GitHub CLI (`gh`, which works with the job's own `GH_TOKEN: ${{ github.token }}`; telemetry and update checks are off). `img-node` adds Node 22 and Corepack's pnpm 10.34.9 / 9.15.0 and yarn 1.22.22. Ask for anything widely needed to be added to a flavor.
- **Flavors stack.** Each flavor is built on the one before it: `base` → `img-node` → `img-php` → `img-wp` → `img-wp-e2e`. A machine carries a label for every flavor it has ready, and the runner uses the richest of them, so your `img-php` job may run in the `wp` or `wp-e2e` image. That image has everything the php image has, with the same values for every variable the php image sets (CI checks the Dockerfile for that). What differs: extra tools on disk (MariaDB, Chrome, Cypress) and extra variables only the higher flavors set (`SDRR_WP_DIR`; in `wp-e2e` also `CYPRESS_CACHE_FOLDER=/opt/cypress-cache`, `CYPRESS_INSTALL_BINARY=0`, `CYPRESS_CRASH_REPORTS=0`, `CYPRESS_COMMERCIAL_RECOMMENDATIONS=0`, `SDRR_WP_E2E_TOOLKIT`, `SDRR_WP_E2E_DATA`). **If a non-E2E job installs Cypress from its own `package.json`, set `CYPRESS_INSTALL_BINARY` and `CYPRESS_CACHE_FOLDER` yourself** in that job (for example back to the defaults), or its Cypress may look for the binary in the image's read-only cache. Ask for the flavor your job needs, not a higher one: a higher flavor narrows the machines that can take it. `img-android`, when it comes, isn't built on this chain, so it will need its own runners.
- **Node and pnpm without downloads** (*built and tested against the built image on a dev box; not yet on a rack runner*). `actions/setup-node` with `node-version: 22` or `24` (or an `.nvmrc` with `22`) finds the baked Node in the image's read-only tool cache and downloads nothing. Use a plain major or an exact `x.y.z`; `lts/*`, `latest` and `check-latest: true` go to the network first. A version that isn't baked (Node 20 included) **fails** the step (it downloads into the job's scratch, then can't add it to the read-only cache): use a baked version, or keep that job hosted. `pnpm/action-setup` always downloads pnpm, so a rack job leaves it out (on hosted keep it) and uses the baked pnpm from your `packageManager` field:
  ```yaml
  - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1  # v7.1.0
    with:
      node-version-file: .nvmrc      # 22: found in the image's tool cache
      cache: pnpm                    # runs `pnpm store path`: Corepack's baked pnpm answers
  - run: pnpm install --frozen-lockfile   # pnpm@9.15.0 from package.json's packageManager
  ```
  Details: [CACHING.md](CACHING.md#2-toolchains-baked-into-images-).
- **WordPress integration tests (`WP_UnitTestCase`) use `img-wp`**, with no Docker and no download in the job. *Built, tested in CI against the built image; its digest is pinned (2026-12-08), so `img-wp` jobs run once the broker is redeployed with `rack_config_version` 3 and the machine has run `./setup.sh update`; not yet run on a real machine.* One step sets up a baked WordPress (`latest` or `current`, `previous`, `minimum`, or an exact baked version as `x.y.z` or `WordPress/WordPress#x.y.z`; `wp-test-setup versions` lists them, today 7.1.5, 7.0.9, 6.9.12 and the golden E2E matrix's 7.0.4 and 6.9.7) with its test library and a running, pre-installed database, and writes `WP_TESTS_DIR`, `WP_CORE_DIR` and the rest to `$GITHUB_ENV`; your plugin's own `composer install` brings PHPUnit and the PHPUnit Polyfills, as on hosted:
  ```yaml
  - run: wp-test-setup latest            # fails the step if anything is wrong
  - run: echo /opt/php/8.3/bin >> "$GITHUB_PATH"
  - run: composer install --prefer-dist
  - run: vendor/bin/phpunit             # your bootstrap reads getenv('WP_TESTS_DIR')
  ```
  In one shell instead: `eval "$(wp-test-setup latest)"`. Add `--multisite` for a multisite run. Never run `install-wp-tests.sh` on the rack. Details: [WP-TESTING.md](WP-TESTING.md#25-e2e-and-wordpress-integration-tests).

  **A WordPress repo in the org calls the reusable workflow instead** of writing these steps: nf-workflows' `rack-integration.yml` (template [`wp/workflows/rack-integration.yml`](../wp/workflows/rack-integration.yml), *tested against fakes, not yet copied to nf-workflows*), at `@main`, with no `secrets:`, granting `contents: read` and `id-token: write`:
  ```yaml
  rack-integration:
    uses: Saturday-Drive/nf-workflows/.github/workflows/rack-integration.yml@main
    permissions:
      contents: read
      id-token: write
    with:
      php-versions: '["8.1","8.4"]'
      wp-versions: '["latest","minimum"]'   # or an exact baked version; an unbaked one fails
      multisite: "[false,true]"
  ```
  It runs only on the rack: with no idle `img-wp` runner (and always until the wp flavor's digest is pinned) its jobs are skipped, so keep your hosted integration job as the required check. Details: [`wp/workflows/README.md`](../wp/workflows/README.md#rack-integrationyml-what-a-caller-must-know).
- **Browser E2E (Cypress) uses `img-wp-e2e`**, with no Docker, no `wp-env` and no download in the job. **Only machines in the 8 GB RAM class or above carry it** (low-memory and 4 GB class machines never do: [HARDWARE](HARDWARE.md#browser-e2e-needs-the-8-gb-class)), so ask for `sd-rack`, never `sd-rack-small`, and no `ram-1gb`/`ram-2gb`/`ram-4gb` with it: `pick-runner` refuses that set, and its `/capacity` answer counts only machines that meet the floor. *Built, tested in CI against the built image (real Cypress runs in Chrome for Testing and Electron against a baked WordPress, offline); its digest isn't pinned yet, so the rack refuses `img-wp-e2e` jobs until the first pin PR, and no real workflow uses it yet.* One step serves a baked WordPress on `127.0.0.1` with PHP's built-in server (any PHP from 8.0 to 8.5), logs in as `admin` / `password`, and writes the URL, the plugins directory and the rest to `$GITHUB_ENV` (and the PHP to `$GITHUB_PATH`); the image has Cypress 14.5.4 and the E2E toolkit and test data snapshots (`$SDRR_WP_E2E_TOOLKIT`, `$SDRR_WP_E2E_DATA`):
  ```yaml
  - run: wp-e2e-setup latest 8.3 --theme twentytwentyfive   # http://127.0.0.1:8888
  - run: |
      cp -R . "$SDRR_WP_PLUGINS_DIR/my-plugin"    # your plugin's built files
      wp plugin activate my-plugin                  # wp-cli finds the site (WP_CLI_CONFIG_PATH)
  - run: npx cypress run --browser electron   # your cypress config's baseUrl: $SDRR_WP_E2E_URL
  ```
  **A golden E2E matrix row passes unchanged:** with `WP: ${{ matrix.wpVersion }}`, `PHPV: ${{ matrix.php }}` and `THEME: ${{ matrix.theme }}` in the step's `env:`, `wp-e2e-setup "$WP" "$PHPV" --theme "$THEME"` takes `current` and `WordPress/WordPress#7.0.4` as they are in nf-workflows' `templates/golden/e2e-matrix.json`. Every version the matrix pins is baked; when its bot moves one, the rack follows by a reviewed pin PR here, and until then a row asking for the new version fails at setup rather than downloading it.

  Cypress lists the baked browser as `chrome-for-testing`, not `chrome`; it is Chrome 157, held there because Chrome 158 stops Cypress 14 at the second spec file of a run ([WP-TESTING 2.5](WP-TESTING.md#25-e2e-and-wordpress-integration-tests)). A job's own `npm install` of `cypress` downloads nothing (`CYPRESS_INSTALL_BINARY=0`); it must be 14.5.4 to use the baked binary. The toolkit takes `--skip-wp-env --external-url "$SDRR_WP_E2E_URL" --wp-cli-prefix "$SDRR_WP_CLI_PREFIX" --plugins-path "$SDRR_WP_PLUGINS_DIR"` (`wp-e2e-setup` prints the whole line, run under `env -u GITHUB_TOKEN -u CYPRESS_GITHUB_TOKEN`): the toolkit's `setup` writes `GITHUB_TOKEN` into `cypress.config.js` and passes it on a command line, so never give that step the token (a later artifact upload of the workspace would carry it out). Specs that call `npx wp-env run cli` need changing first, and specs that need licence keys or SaaS secrets stay hosted (rule 3). Details: [WP-TESTING.md](WP-TESTING.md#25-e2e-and-wordpress-integration-tests).

  **A WordPress repo in the org calls the reusable workflow instead** of writing these steps: nf-workflows' `rack-e2e.yml` (template [`wp/workflows/rack-e2e.yml`](../wp/workflows/rack-e2e.yml), *tested against fakes and its steps in the built image, not yet copied to nf-workflows*), at `@main`, with no `secrets:`, granting `contents: read` and `id-token: write`, with the golden matrix rows as a literal and the plugin's slug:
  ```yaml
  rack-e2e:
    uses: Saturday-Drive/nf-workflows/.github/workflows/rack-e2e.yml@main
    permissions: { contents: read, id-token: write }
    with:
      matrix: '[{"wpVersion":"WordPress/WordPress#6.9.7","php":"8.2","theme":"twentytwentythree"}]'
      plugin-slug: my-plugin
      composer: true
      build-command: yarn build:all
  ```
  It installs your JS dependencies from your lockfile (public npm registry only, `--frozen-lockfile`, no install scripts), links your checkout in as the plugin, generates the baked test data, runs the toolkit's setup for the job's site with every credential-named variable unset, runs Cypress (Electron by default) and uploads the screenshots and the site's logs. It runs only on the rack: with no idle `img-wp-e2e` runner (and always until the wp-e2e flavor's digest is pinned) its jobs are skipped, so keep your hosted E2E lane as the required check. Details, and what ninja-forms core still needs: [`wp/workflows/README.md`](../wp/workflows/README.md#rack-e2eyml-what-a-caller-must-know).

  **A Ninja Forms add-on** passes its own slug: the lane installs and activates the image's pinned Ninja Forms core (3.16.1) first, so nothing is downloaded. Add `exclude-spec: "cypress/**/*verify-licenses*"` (the licence spec needs a key and ninjaforms.com, so it stays hosted), `install-js: false` if the repo has no lockfile, and `extra-plugins: mailpoet` for the mailpoet add-on. 41 of the 44 add-ons with runnable suites qualify, from reading their specs; which ones, and each one's inputs: [E2E-ADDONS.md](E2E-ADDONS.md) (example: [`wp/workflows/example-caller-e2e-addon.yml`](../wp/workflows/example-caller-e2e-addon.yml)). With the bare steps above, `wp-e2e-setup … --plugin ninja-forms` does the same.
- **Caching works with no extra setup:** npm, Maven/Gradle, PyPI and apt use local mirrors automatically. `actions/cache`, `setup-node` and `setup-gradle` caches are served from local disk when GitHub authorizes them. Use **lockfile-based cache keys**, and **save caches only from `main`** (pattern below), so uploads over home internet stay rare. Details: [CACHING.md](CACHING.md).

### Cache pattern: restore everywhere, save only on main

```yaml
    steps:
      - uses: actions/checkout@<full-sha>
      - uses: actions/cache/restore@<full-sha>          # every run: restore only
        id: deps
        with:
          path: ~/.npm
          key: npm-${{ hashFiles('package-lock.json') }}
          restore-keys: npm-
      - run: npm ci && npm test
      - uses: actions/cache/save@<full-sha>             # upload only from main,
        if: github.ref == 'refs/heads/main' && steps.deps.outputs.cache-hit != 'true'
        with:                                           # and only when the key is new
          path: ~/.npm
          key: npm-${{ hashFiles('package-lock.json') }}
```

`gradle/actions/setup-gradle` already behaves this way by default: its cache is read-only on branches other than the default branch (`cache-read-only`). Keep that default.

## 3. What may run on the rack

✅ Lint, typecheck, unit and integration tests, builds whose output is only uploaded as a workflow artifact, and cache warming.

❌ **Never on the rack:**
- Any job that reads `secrets.*` other than `GITHUB_TOKEN`. **This includes environment secrets protected by required reviewers:** GitHub notes that on self-hosted runners these "are not run in an isolated environment".
- `permissions: id-token: write` (cloud OIDC roles).
- Deploys, releases, publishing packages, and app-store or signing steps.
- `pull_request_target` and `workflow_run` triggers that check out PR code.
- Jobs that need Docker (`services:`, `container:`, `docker build`). These aren't supported in v1. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).
- Installing **private packages** (GitHub Packages, private npm scopes). They're never cached locally (rule C5), so they'd need credentials, and credentials are secrets.
- Jobs that need to reach a LAN resource. They can't, by design.

Keep those jobs on `ubuntu-latest` or Blacksmith. Splitting a workflow is fine: tests on the rack, the deploy job on hosted runners with `needs: test`.

## 4. Things to know

- Every job starts in a **clean sandbox**. Only the mirrors and GitHub-authorized caches make it warm; nothing your job writes to disk survives.
- The rack is made of spare home hardware: expect slower machines and machines going offline.
- **A rack check must never be the only required check protecting `main`.** A rack host could, in theory, fake a result. Keep at least one required check on hosted runners (for example, a fast lint/typecheck), or run the main-branch suite on hosted runners too.
- If nobody's rack machine is free, jobs queue. GitHub doesn't fall back to hosted runners on its own; use the pattern below.

## Hosted fallback

A tiny first job on a hosted runner asks the broker whether a matching rack runner is idle, then picks where the real job runs. It costs a few seconds of hosted time. The action is [`actions/pick-runner`](../actions/pick-runner/action.yml) in this repo: a composite action running two bash scripts (curl and jq, both on GitHub's Ubuntu images), so there's no build step and nothing to download.

**Use it in a workflow that sees no secrets**: a reusable workflow such as `rack-unit.yml` ([WP-TESTING.md](WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)), whose template is [`wp/workflows/rack-unit.yml`](../wp/workflows/rack-unit.yml), called without `secrets:`, or a repo with no secrets at all. Its secrets guard fails the run on purpose anywhere else, because in a plain workflow `toJSON(secrets)` holds every repo and org secret the repo can see. The example below is the job pair inside such a workflow:

```yaml
jobs:
  pick:
    runs-on: ubuntu-latest           # hosted: id-token is fine here, never on the rack
    permissions:
      id-token: write                # to prove to the broker this is an org repo
    outputs:
      runner: ${{ steps.pick.outputs.runner }}
    steps:
      - id: pick
        uses: Saturday-Drive/sd-runner-rack/actions/pick-runner@<full-sha>
        with:
          labels: '["self-hosted","sd-rack","linux","x64","img-node"]'
          fallback: '"ubuntu-latest"'
          secrets-json: ${{ toJSON(secrets) }}      # always exactly this: the secrets guard below

  test:
    needs: pick                      # never with if: always() / !cancelled(): a failed guard must stop it
    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}
    permissions:
      contents: read
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@<full-sha>
      - run: npm ci && npm test
```

What the action does, in order:
1. **Secrets guard (fails the run).** It refuses unless `secrets-json` is a JSON object whose only key is `github_token`. GitHub always puts that one in the secrets context ("`GITHUB_TOKEN` ... is always included in the `secrets` context", [contexts reference](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts)), so any other key means a caller passed secrets (for example `secrets: inherit`), and the run stops before the rack job, which `needs: pick`. An empty, malformed or non-object value fails too. Composite actions can't read the `secrets` context themselves (same reference: "The `secrets` context is not available for composite actions"), which is why the workflow passes `${{ toJSON(secrets) }}` as an input. Only key names are printed, never values (GitHub also masks secret values in the log). The rack job must depend on `pick` with a plain `needs:`, never `if: always()` or `!cancelled()`, or a failed guard wouldn't stop it. In a reusable workflow (such as `rack-unit.yml` in [WP-TESTING.md](WP-TESTING.md#22-no-secrets-on-the-rack-rule-3)) the `pick` job's `secrets` context holds what the caller passed, so the check sees exactly what the rack job could have referenced.
2. **Inputs (fail the run).** `labels` must be a JSON array of 1–32 unique lowercase labels that includes `self-hosted` and exactly one of `sd-rack` or `sd-rack-small` (no machine has both); `fallback` a JSON string or array of GitHub-hosted labels only (`ubuntu-*`, `windows-*`, `macos-*`, e.g. `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-latest-m`), none of them one of the rack labels. GitHub matches `runs-on` labels against self-hosted runners even without `self-hosted`, so a fallback like `linux` could land on a team machine: refused. A wrong value is a workflow bug to fix, so the step fails rather than guessing.
3. **The pick (falls back on any failure).** The broker URL is not an input: it is `broker_url` from [`config/rack.json`](../config/rack.json) in the action's own checkout (this repo at the SHA the caller pinned), so no caller, repo variable or job `env:` can send the token to another host. While the rack config is unpublished (version 0, no `broker_url`) the action picks the fallback without asking for a token. It asks GitHub for an OIDC token with audience `sdrr-broker` (the broker accepts no other audience, so a token minted for a cloud role can't be replayed against it), masks it, and calls `GET /capacity?labels=…` with it as a bearer. Only an HTTP 200 of exactly `{"labels": <the labels asked for>, "idle": <integer ≥ 0>}` with `idle > 0` picks the rack (`runner` = the labels JSON, `source` = `rack`). No token (no `id-token: write`), a network error, a timeout (`timeout-seconds`, default 10 per call), a redirect (never followed), any other status, an answer over 64 KiB, or a malformed or mismatched answer picks the fallback with a warning (`source` = `hosted`). That fail-open path is availability only: it never sends a job to the rack. The token goes to curl on stdin, never on a command line, and every answer stays in memory, never on disk.

Tests: `bash actions/pick-runner/test-pick-runner.sh` (a fake broker over HTTPS on 127.0.0.1); `.claude/tests/repo-policy.test.ts` checks the action is composite, pins every `uses:` to a full SHA and never puts an expression inside a `run:` body. Because this repo is private, other org repos can use the action only after an admin sets **this repo's Settings → Actions → General → Access** to "Accessible from repositories in the Saturday-Drive organization" (a repo setting for this repo's admins, done by a person; see [ADMIN-SETUP.md](ADMIN-SETUP.md#4-org-actions-settings-owner-check-these)).

There's a small race: a runner that was idle can be taken just before your job queues. The job then waits for the next free rack runner. Make sure the job also works on `ubuntu-latest`.

**GitHub's queue limits** (from the self-hosted runner reference):
- A job that waits in the queue for **more than 24 hours fails**.
- If the runner a job was given doesn't pick it up within **60 seconds**, the job goes back in the queue. A rack machine dropping out costs about a minute, not a failure.

Without the fallback, a paused rack (for example during a watchdog alert) turns into failed jobs after a day.
