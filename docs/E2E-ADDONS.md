# Ninja Forms add-ons: browser E2E on the rack

Which Ninja Forms add-ons can run their Cypress suites on the rack, with no secrets, through [`rack-e2e.yml`](../wp/workflows/README.md#rack-e2eyml-what-a-caller-must-know) on the `img-wp-e2e` flavor ([WP-TESTING 2.5](WP-TESTING.md#25-e2e-and-wordpress-integration-tests), rollout step 7). **The rack E2E lane is advisory and rack only; the hosted `cypress.yml` lane stays the required check for every add-on.** Nothing here has run on a rack runner or on GitHub: the lane is a template in this repo, the `wp-e2e` digest isn't pinned yet, and every per-repo verdict below comes **from reading the specs, not from a run** (read-only audit, 2026-11-21).

## What the lane gives an add-on

- **Ninja Forms core, pinned.** The image bakes `ninja-forms` 3.16.1 at `/opt/wp-e2e/plugins/ninja-forms` (read-only), from `downloads.wordpress.org/plugin/ninja-forms.3.16.1.zip`, checked at build time against **our own SHA-256** (`4e3e5ec5…3295`, `images/wp-e2e/plugins.txt`). The lane installs a copy into the job's site and activates it **before** the add-on (`wp-e2e-setup --plugin ninja-forms`). When the repo under test is ninja-forms core itself (`plugin-slug: ninja-forms`), the checkout is core and the baked copy is never installed: never both under the slug `ninja-forms` (the E2E step also refuses a second plugin of the same slug). Core's repo must be called with `plugin-slug: ninja-forms`; under another slug both copies would load.
- **MailPoet 5.17.2, opt-in** (`extra-plugins: mailpoet`): only the `mailpoet` add-on needs it (its `.wp-env.override.json` and its `Requires Plugins: ninja-forms, mailpoet` header). Installed after core, before the add-on, only when asked. The allowlist is `mailpoet` and nothing else (`E2E_EXTRA_PLUGINS` in `wp/workflows/check-rack-workflow.ts`, enforced by the pinned Check inputs step); a new one is a reviewed PR here that pins it and widens the list.
- **`exclude-spec`**: one glob Cypress skips (`excludeSpecPattern`), with the toolkit's own excludes (`cypress/**/util-*.js`, `cypress/**/*-config.js`, `cypress/support/**`) kept. `cypress/**/*verify-licenses*` covers the licence spec of every add-on below that has one (26 need it excluded; harmless on the rest).
- **`test-data`**: `auto` (the slug without `ninja-forms-`, else the `ninja-forms` collection) or a collection name from the baked snapshot.

**Why the licence spec can never pass on the rack**, key or not: activation is a `wp_remote_post` to `https://ninjaforms.com/update-check/` from the site's PHP (`includes/Integrations/EDD/class-extension-updater.php` in the 3.16.1 zip), and the rack's site sets `WP_HTTP_BLOCK_EXTERNAL`. No other spec depends on an active licence. The only secret any add-on spec reads is `licenseKey`, in that spec, plus `apiKey`/`apiUrl`/`clientId`/`clientSecret` in five API-settings specs (three fail without them, two skip).

**The add-ons' update check stays quiet** (inferred point 6 of the audit, now tested): every add-on registers core's `NF_Extension_Updater`, whose `EDD_SL_Plugin_Updater` asks `https://ninjaforms.com` from wp-admin and cron. Blocked, it gets a `WP_Error`, checks `is_wp_error()` and logs nothing. Tested in the built image with the baked core and a fixture add-on that registers the updater (`wp/workflows/fixtures/e2e-addon`): after the plugins, updates, Ninja Forms and dashboard pages, `wp cron event run --due-now --exclude=wp_nf_update_fields_cron` and `wp_update_plugins()`, the request to `ninjaforms.com` was made and refused (`http_request_not_executed`), and `debug.log` had no PHP warning and no line naming ninjaforms.com (`bash wp/workflows/test-rack-e2e-image.sh`, dev box, runc, offline, 2026-11-21).

**`wp cron event run --due-now` fails on a fresh Ninja Forms site, on any host** (found 2026-11-22): core queues an update-fields batch when it is activated (its loopback dispatch from wp-cli carries no logged-in nonce, so `admin-ajax.php` answers it 400), and while that batch is queued, core's background-process healthcheck event `wp_nf_update_fields_cron` processes it and ends in `wp_die()` (`includes/Libraries/BackgroundProcessing/classes/wp-background-process.php`, `handle()`). WP-CLI reports that as `Error:` with exit 1, before the remaining due events run; over HTTP (`wp-cron.php`) it only ends the request. Reproduced in the built image without a browser (WordPress 7.0.4, PHP 8.3, Ninja Forms 3.16.1; the same whether core was activated before or after the site's server started). The fixture spec's third test failed its first attempt on all 30 of 30 runs because of it, and the toolkit's retries (`retries.runMode: 2`) hid that: the retry passed because the event was no longer due. The spec now excludes that one hook, and `test-rack-e2e-image.sh` fails any case that needed a Cypress retry. After this and the Electron fix in [SANDBOX](SANDBOX.md): 30 of 30 runs passed with every test on its first attempt (dev box, runc, offline, 2026-11-22). **An add-on spec that runs every due cron event through wp-cli needs the same `--exclude`.**

**One real add-on, run (2026-11-21):** `ninja-forms-zapier` (`develop` at `2ef9d5d080b2`, a read-only clone on the dev box) through `rack-e2e.yml`'s own steps in the built image, as a rack job (runc, read-only root, no capabilities, uid 61000, **no network**), WordPress 7.0.4 on PHP 8.3, Electron, `composer: true`, `install-js: false`, `exclude-spec: cypress/**/*verify-licenses*`, `test-data: auto` (the `ninja-forms` collection): **2 spec files (`000-verify-ninja-forms-installation`, `100-verify-zapier-action`), 5 tests, all passed** in 41 s of Cypress time, one of them on its second attempt; `debug.log` empty. That retry would count as a failure now (a first attempt that fails is a finding, not a pass); its cause wasn't recorded, and the run predates `rack-e2e.yml`'s Electron view-transition switch ([SANDBOX](SANDBOX.md)), so 🔶 it needs a re-run. Not run on GitHub or a rack runner. Every other add-on is still from reading the specs.

## Counts (49 repos with an E2E workflow or `cypress/`, `develop` unless noted)

| Verdict (with the pinned core in the lane) | Count |
|---|---|
| Rack-ready without secrets (no spec needs a secret; the licence spec is missing, skips itself, is `it.skip`, or does nothing without a key) | **15** |
| Rack-ready minus 1 spec (the licence spec; `exclude-spec`) | **24** (mailpoet needs `extra-plugins: mailpoet`) |
| Rack-ready minus 2 specs (the licence spec and an API-credentials settings spec) | **2** |
| Stays hosted | **5** |
| No specs to run | **3** (remote-submit has `e2e.yml` but no `cypress/`; twilio and webhooks have only `central-e2e.yml`) |

So **41 of the 44 add-ons with runnable golden-style suites** can run on the rack (inferred: only zapier has run, above). The 44 are the 46 with specs minus the two legacy Cypress 9 repos (amo-crm, form-to-table); the other three that stay hosted are among the 44.

**The 5 that stay hosted, and why:**

| Add-on | Why |
|---|---|
| civicrm | Spec 000 runs `wp plugin install https://download.civicrm.org/civicrm-5.74.4-wordpress.zip` and clicks "Install CiviCRM"; 001, 030, 51 and 128 depend on it. The site downloads nothing on the rack. Only if the image baked CiviCRM 5.74.4. |
| amo-crm | Legacy (last commit 2022): Cypress ^9.5, `cypress/integration`, its own `cypress.yml`, and `installAddon` fetches a release from api.github.com with `GITHUB_TOKEN`. |
| form-to-table (`explore`) | Same legacy shape (Cypress ^9.5, `installAddon` with a token); no workflow runs it anywhere today. |
| capsule-crm | Cypress ^13.3.1: the lane runs only the image's Cypress 14.5.4 and refuses a repo whose own `cypress` differs. Hosted runs have all failed since 2026-03. Rack-ready once it moves to Cypress 14. |
| json-filter | Cypress ^9.5.0 and `@wordpress/env` ^4, no lockfile. Its `e2e.yml` passes five HubSpot secrets that no spec reads. Rack-ready once it moves to Cypress 14. |

## Caller notes, per add-on

A caller is a repo's `.github/workflows/e2e.yml` job next to its hosted lane, as in [`wp/workflows/example-caller-e2e-addon.yml`](../wp/workflows/example-caller-e2e-addon.yml) (zapier). Every add-on passes `plugin-slug` (the repo name) and the golden matrix rows; the rest:

- **`exclude-spec: cypress/**/*verify-licenses*`** for the 24 "minus 1" add-ons (licence spec `050-`, `0145-` or `003-verify-licenses`). It does no harm on the 15 whose licence spec skips; emailoctopus's 050 calls `Cypress.runner.stop()` without a key, so exclude it there too.
- **Minus 2:** campaign-monitor `cypress/**/{003-verify-licenses,004-*}.test.js`; trello `cypress/**/{050-verify-licenses,100-*}.test.js` (its 100 "Set Trello Keys" only stores keys, so dummy values would do as a repo change). mailchimp's licence spec is `it.skip`, but its 100 needs `apiKey`: `cypress/**/100-*.test.js`. Check the spec names on the branch before copying a glob.
- **`install-js: false`** for the repos with no JS lockfile ("lock none" below: 3d-layout, clicksend, emma, helpscout, layout-styles, mailpoet, pipeline-deals-crm, scheduled-exports, and json-filter, which stays hosted). The toolkit is their only JS dependency, and the lane links the image's copy. With `install-js` on, the lane refuses an install without a lockfile.
- **google-sheets:** its specs are `*.js`, not `*.test.js`: `spec: cypress/e2e/**/*.js` (the toolkit's excludes keep its `util-*.js` helpers out).
- **layout-styles:** its build (`cd layouts && yarn && yarn build:all`) is an unlocked nested yarn install; it needs a committed `layouts/yarn.lock` before `build-command` can run on the rack. Minus 1 otherwise.
- **paypal:** its collection is `paypal-express`, which `test-data: auto` never picks (on hosted runs either): `test-data: paypal-express`.
- **mailpoet:** `extra-plugins: mailpoet`, `install-js: false`, `exclude-spec` for 050.
- **Frozen lockfiles:** the lane runs `yarn install --frozen-lockfile`. Whether each add-on's `yarn.lock` is in step with its `package.json` was **not checked**; core's wasn't, so expect some to need a `yarn install` commit first.
- Browser-side third-party scripts an add-on enqueues (Stripe.js, the PayPal SDK) were not checked; rack job egress is open, so they load as on hosted.

## Bumping a baked plugin

Hosted runs install whatever "latest" Ninja Forms core is (the toolkit's wp-env path, unpinned). **The rack follows by reviewed PR, never by itself:**

1. A person runs `bash images/wp-e2e/plugin-pins.sh suggest images/wp-e2e/plugins.txt` (asks api.wordpress.org for each plugin's newest release and prints the pin command). MailPoet follows the mailpoet add-on's `.wp-env.override.json`, not wordpress.org's newest (5.45.2 on 2026-11-21).
2. `bash images/wp-e2e/plugin-pins.sh pin images/wp-e2e/plugins.txt ninja-forms <version>` downloads the zip, computes its SHA-256, refuses any member that isn't a plain file or directory under `ninja-forms/` (links, `..`, absolute paths, backslashes, control characters, duplicates, set-id modes, non-Unix entries), unpacks it, checks the `Version:` header, and **cross-checks every unpacked file against wordpress.org's per-file checksums** (`downloads.wordpress.org/plugin-checksums/ninja-forms/<version>.json`: the same set of files, each with the SHA-256 listed there) before it rewrites the row. A refusal changes nothing.
3. Update the date note at the top of `plugins.txt`, open a PR; the reviewer runs `bash images/wp-e2e/plugin-pins.sh verify images/wp-e2e/plugins.txt` (re-downloads and re-checks everything). CI's wp-e2e build then checks the zip against the new SHA-256 and runs the add-on fixture through the lane. After merge, the image's next digest pin carries it ([MANUAL-CHECKLIST 6.3](MANUAL-CHECKLIST.md#63-verify-a-signature-then-pin)).

wordpress.org publishes no signature and no checksum for a plugin zip itself, so our SHA-256 is the control; the per-file checksums come from the same origin and guard the pin against a corrupt or partial download, not against wordpress.org. Pinned 2026-11-21: ninja-forms 3.16.1 (1086 files cross-checked), mailpoet 5.17.2 (4791 files); both zip hashes matched the audit's.

## Per add-on (audit, 2026-11-21, from reading the specs, not a run)

Read-only. Sources: `gh repo list Saturday-Drive --no-archived` (106 `ninja-forms-*` repos), the git tree of every default branch, sparse shallow clones of the 49 repos with a `cypress/` dir or an E2E workflow, `nf-e2e-testing-toolkit@main` 7144d7f, nf-workflows' `cypress.yml`, `action-cypress-tests@main`, `nf-e2e-test-data@main`, and recent hosted run outcomes. E2E runs on `pull_request: ready_for_review` against the default branch (`develop` for 46 of the 49; 3d-layout `main`, remote-submit `master`, form-to-table `explore`); `master` has a different `cypress/` from `develop` in 25 repos, so these are `develop`'s numbers.

Licence spec without a key (the rack unsets credential-like variables, so `Cypress.env('licenseKey')` is `undefined`): **fails** `expect(...).not.be.empty`; **fails (type)** `.type(undefined)` throws (inferred Cypress behaviour); **skips** `this.skip()`; **it.skip** always skipped; **no-op** guarded `if (licenseKey)`. "Lock none": no JS lockfile, so `install-js: false`.

| Repo (default branch) | Specs | Secrets read → by which spec | Internet from specs | Needs besides core | Verdict |
|---|---|---|---|---|---|
| 3d-layout (main) | 2 | none | none | lock none | **rack-ready without secrets** |
| active-campaign | 4 | licenseKey → 050 (fails); apiUrl, apiKey → 100 (2 `it`s skip without them) | 050 → ninjaforms.com | — | minus 1 (050) |
| advanced-datepicker | 5 | licenseKey → 050 (fails) | 050 | — | minus 1 |
| amo-crm | 3 (`cypress/integration`, 2022) | GITHUB_TOKEN → `installAddon("Failure-Reproduction-Plugin")` via api.github.com releases | api.github.com | Cypress ^9.5, legacy own `cypress.yml` (PHP 7.4, `yarn env:install`) | **stays hosted** (legacy, last commit 2022) |
| authorize-net | 11 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| aweber | 11 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| campaign-monitor | 4 | licenseKey → 003 (fails, type); apiKey, clientId → 004 (fails, type; its e2e.yml doesn't pass them, no hosted run recorded) | 003 | — | minus 2 (003, 004) |
| capsule-crm | 3 (old layout) | none | none | **Cypress ^13.3.1**: the lane wants the repo's own `cypress` to be 14.5.4 | **stays hosted** until it bumps Cypress (hosted runs have all failed since 2026-03) |
| civicrm | 6 | licenseKey → 050 (fails) | **000 runs `wp plugin install https://download.civicrm.org/civicrm-5.74.4-wordpress.zip` and clicks "Install CiviCRM"**; 001/030/51/128 depend on it | CiviCRM 5.74.4 and its DB install | **stays hosted** (unless the image bakes CiviCRM) |
| cleverreach | 5 | licenseKey → 050 (skips) | none | — | **rack-ready without secrets** |
| clicksend | 4 | licenseKey → 050 (fails) | 050 | lock none | minus 1 |
| conditional-logic | 3 | none | none | — | **rack-ready without secrets** |
| constant-contact | 9 | licenseKey → 0145 (skips) | none | — | **rack-ready without secrets** |
| conversational-forms | 3 | none | none | — | **rack-ready without secrets** |
| convertkit | 4 | licenseKey → 050 (it.skip); apiKey → 100 (skips) | none | — | **rack-ready without secrets** |
| cs-field-support | 6 | none | none | — | **rack-ready without secrets** |
| elavon-payment-gateway | 10 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| emailoctopus | 4 | licenseKey → 050 (calls `Cypress.runner.stop()` without a key) | none | — | **rack-ready without secrets**; exclude 050 to be safe (inferred: `runner.stop()` stops that spec file; not checked that the run goes on) |
| emma | 4 | licenseKey → 050 (skips) | none | lock none | **rack-ready without secrets** |
| excel-export | 4 | licenseKey → 050 (skips) | none | — | **rack-ready without secrets** (hosted failing since 2026-06) |
| form-to-table (`explore`) | 3 (2022) | GITHUB_TOKEN → `installAddon` | api.github.com | Cypress ^9.5, no workflow | **stays hosted** (runs nowhere today) |
| google-sheets | 2 (named `*.js`, not `*.test.js`) | none | none | the caller passes `spec: cypress/e2e/**/*.js` (the default pattern finds nothing) | **rack-ready without secrets** |
| helpscout | 4 | licenseKey → 050 (fails) | 050 | lock none | minus 1 (hosted failing since 2026-09) |
| hubspot | 4 | licenseKey → 050 (fails, type) | 050 | — | minus 1 |
| insightly-crm | 5 | licenseKey → 050 (skips) | inferred: 200 "advanced commands when unauthorized" may make the add-on's PHP call Insightly (blocked) | — | **rack-ready without secrets** (inferred) |
| json-filter | 1 | none (e2e.yml passes HubSpot apiKey, clientId, clientSecret, refreshToken, licenseKey; nothing reads them) | none | **Cypress ^9.5.0**, `@wordpress/env` ^4, lock none | **stays hosted** until it bumps Cypress |
| layout-styles | 16 | licenseKey → 050 (fails) | 050; 214 only compares ninjaforms.com doc-link hrefs (inferred) | lock none; build `cd layouts && yarn && yarn build:all` is an **unlocked nested yarn install** (no `layouts/yarn.lock`) | minus 1, but the build needs a lockfile first |
| mailchimp | 4 | LicenseKey → 050 (it.skip); apiKey → 100 (fails, type; its e2e.yml doesn't pass apiKey either) | none | — | minus 1 (100) |
| mailpoet | 4 | licenseKey → 050 (fails) | 050 | **MailPoet 5.17.2** (`.wp-env.override.json`; `Requires Plugins: ninja-forms, mailpoet`), lock none | minus 1, with `extra-plugins: mailpoet` |
| multi-part | 14 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| onepage-crm | 5 | licenseKey → 050 (fails) | 050 | — | minus 1 |
| paypal | 12 | licenseKey → 0145 (fails) | 0145; 0230 says "No PayPal account is needed" | — | minus 1 |
| pdf-submissions | 12 | licenseKey → 0145 (skips) | none | — | **rack-ready without secrets** |
| pipeline-deals-crm | 4 | licenseKey → 050 (fails) | 050 | lock none | minus 1 |
| post-creation | 3 | licenseKey → 050 (fails, type) | 050 | — | minus 1 |
| recurly | 4 | licenseKey → 050 (fails, type) | 050 | — | minus 1 |
| remote-submit (master) | 0 | — | — | e2e.yml with no `cypress/` (no hosted run recorded) | no specs |
| salesforce-crm | 3 | none | none | — | **rack-ready without secrets** |
| save-progress | 18 | licenseKey → 050 (fails) | 050; reCAPTCHA is stubbed (`cy.intercept`) | — | minus 1 |
| scheduled-exports | 4 | licenseKey → 050 (fails) | 050 | lock none | minus 1 |
| stripe | 8 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| trello | 4 | licenseKey → 050 (fails); apiKey, clientSecret → 100 "Set Trello Keys" (fails, type; the next `it` depends on it) | 050 | — | minus 2 (050, 100); inferred: 100 only stores the keys, so dummy values would do |
| twilio, webhooks | 0 | — | — | `central-e2e.yml` only | no specs |
| uploads | 20 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| user-analytics | 4 | licenseKey → 050 (fails) | 050; 300 reads the IP server-side (inferred: no lookup service) | — | minus 1 |
| user-management | 13 | licenseKey → 0145 (fails) | 0145 | — | minus 1 |
| zapier | 3 | licenseKey → 050 (no-op) | none (100 only saves a webhook URL; no submission) | — | **rack-ready without secrets** |
| zoho-crm | 5 | licenseKey → 050 (fails, type) | 050 | — | minus 1 |

Not secrets, but read by specs: `pluginSlug`, `precli`, `wp_site`, `absolutePath`, `debugLogPath`, `UPDATE_SNAPSHOTS` (pdf-submissions); the toolkit's setup writes all of them. A hard-coded `wp-env run cli` appears only as a `Cypress.env('precli') || 'wp-env run cli '` fallback (civicrm 128, layout-styles 216/321/323, save-progress 5xx and its `util-debug-log.js`), so no add-on needs a change like core's.

**Not checked by the audit:** add-on PHP and JS outside `cypress/` (PHP-side third-party calls during "action" specs, external browser scripts); `--frozen-lockfile` per repo and Composer installs; whether each suite passes at all today (many hosted runs are red or months old: capsule-crm, excel-export and helpscout fail continuously; 3d-layout, campaign-monitor, elavon, google-sheets and json-filter have no recorded `e2e.yml` run).
