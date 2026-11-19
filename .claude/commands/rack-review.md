---
description: Full pre-commit/PR review of the current sd-runner-rack change — security rules, isolation coverage, pins, docs drift — run as parallel read-only agents, then verified and merged into one ranked report. Usage /rack-review [PR number | branch | path]; default = uncommitted + unpushed work.
---

Review target: `$ARGUMENTS` (empty = working tree: `git status --porcelain`, `git diff`, `git diff --staged`, and `git diff @{u}..HEAD` if there's an upstream; include untracked files' contents).

1. Work out which files changed and pick the agents that apply:
   - always: `rack-security-reviewer`
   - firewall rules, container flags, runtimes, the rack engine, mirror containers or the self-test (`packages/isolation/`, `packages/mirrors/src/container.ts`, `packages/agent/src/job.ts`, `packages/agent/src/checks.ts`, `bench/isolation/`, `bench/lib/core.ts`, `bench/container/`), or NETWORK-ISOLATION / SANDBOX: `isolation-auditor`
   - any `*.md` changed: `docs-consistency`
   - any download, digest, checksum, key, version pin or `uses:` changed (`packages/agent/src/install/pins.ts`, `images/`, `config/rack.json`, `setup.sh`, `.github/workflows/`, `bench/setup/`): `supply-chain-auditor`
2. Launch the chosen agents **in one message** so they run in parallel. Give each the exact target (PR number, or the list of changed files) and tell it what the change is meant to do in one line — not your opinion of it.
3. When they return, **verify every Blocking/Should-fix finding yourself** before reporting it: open the cited lines, and reproduce it when cheap. Drop findings that don't hold up, and say you dropped them.
4. Also run the checks for what changed (the `sdrr-code` skill lists them per area) and report their real output:
   - always: `node --test .claude/tests/*.test.ts` and `node .claude/scripts/check-docs.ts`
   - any workspace code: `npm run typecheck` and `npm test` (or `npm test -w <workspace>` for a narrow change, plus `node --test test/e2e/*.test.ts` if the agent, CLI, broker or shared changed)
   - `setup.sh`: `bash test-setup.sh` · `images/`: `bash images/test-fetch-toolchains.sh`, `bash images/test-check-lib.sh`, `bash images/test-update-runner.sh`, `bash images/test-php-setup.sh` · `bench/`: `node --test bench/tests/*.test.ts`
5. Check the change shipped tests: new behaviour and every fix has a test (a fix's test fails without it), and every guard has a negative case.
6. Output one report: **Blocking** · **Should fix** · **Notes** · **Checks run** (with pass/fail). Each finding: `file:line`, failure scenario, rule, remedy. Don't fix anything unless Nico asks.
