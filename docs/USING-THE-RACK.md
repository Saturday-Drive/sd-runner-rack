# Using the rack from a repo

## 1. Ask for access

Open an issue in this repo with the repo name. An admin adds it to the `sd-runner-rack` runner group. **Only private repos are accepted.**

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

Available labels: `sd-rack`, `linux` / `macos` / `windows`, `x64` / `arm64`, `cpus-<n>`, `ram-<n>gb`.

## 3. What may run on the rack

✅ Lint, typecheck, unit and integration tests, builds whose output is only uploaded as a workflow artifact, and cache warming.

❌ **Never on the rack:**
- Any job that reads `secrets.*` other than `GITHUB_TOKEN`.
- `permissions: id-token: write` (cloud OIDC roles).
- Deploys, releases, publishing packages, and app-store or signing steps.
- `pull_request_target` and `workflow_run` triggers that check out PR code.
- Jobs that need Docker (`services:`, `container:`, `docker build`). These aren't supported in v1. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md).
- Jobs that need to reach a LAN resource. They can't, by design.

Keep those jobs on `ubuntu-latest` or Blacksmith. Splitting a workflow is fine: tests on the rack, the deploy job on hosted runners with `needs: test`.

## 4. Things to know

- Every job starts on a **clean machine**. Use `actions/cache` for dependencies; nothing on local disk survives between jobs.
- The rack is made of spare home hardware: expect slower machines and machines going offline. For must-pass checks on `main`, consider running them on hosted runners as well.
- If nobody's rack machine is free, jobs queue. GitHub doesn't fall back to hosted runners automatically.
