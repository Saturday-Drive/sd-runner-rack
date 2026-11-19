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

Available labels: `sd-rack`, `linux`, `x64` / `arm64`, `cpus-<n>`, `ram-<n>gb`, `x64-v2` / `x64-v3`, `ssd`, image flavors `img-node` / `img-php` / `img-android`, and admin-assigned pools such as `pool-appnow`.

- **v1 runs Linux jobs only**, in a container on Ubuntu hosts. There's no `macos` or `windows` label.
- **Always state the architecture** (`x64` or `arm64`). Arm64 hosts may join later.
- **Pick an image flavor** so your toolchain is already installed. The default `base` image has git, Node LTS, Python and build-essential. Ask for anything widely needed to be added to a flavor.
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

A tiny first job on a hosted runner asks the broker whether a matching rack runner is idle, then picks where the real job runs. It costs a few seconds of hosted time.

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
        uses: Saturday-Drive/sd-runner-rack/actions/pick-runner@<full-sha>   # planned
        with:
          labels: '["self-hosted","sd-rack","linux","x64","img-node"]'
          fallback: '"ubuntu-latest"'
          # The action asks GitHub for an OIDC token with audience "sdrr-broker"
          # (core.getIDToken('sdrr-broker')). The broker accepts no other audience,
          # so a token minted for a cloud role can't be replayed against it.

  test:
    needs: pick
    runs-on: ${{ fromJSON(needs.pick.outputs.runner) }}
    permissions:
      contents: read
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@<full-sha>
      - run: npm ci && npm test
```

There's a small race: a runner that was idle can be taken just before your job queues. The job then waits for the next free rack runner. Make sure the job also works on `ubuntu-latest`.

**GitHub's queue limits** (from the self-hosted runner reference):
- A job that waits in the queue for **more than 24 hours fails**.
- If the runner a job was given doesn't pick it up within **60 seconds**, the job goes back in the queue. A rack machine dropping out costs about a minute, not a failure.

Without the fallback, a paused rack (for example during a watchdog alert) turns into failed jobs after a day.
