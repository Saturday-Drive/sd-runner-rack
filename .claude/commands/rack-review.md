---
description: Full pre-commit/PR review of the current sd-runner-rack change — security rules, isolation coverage, docs drift — run as parallel read-only agents, then verified and merged into one ranked report. Usage /rack-review [PR number | branch | path]; default = uncommitted + unpushed work.
---

Review target: `$ARGUMENTS` (empty = working tree: `git status --porcelain`, `git diff`, `git diff --staged`, and `git diff @{u}..HEAD` if there's an upstream; include untracked files' contents).

1. Work out which files changed and pick the agents that apply:
   - always: `rack-security-reviewer`
   - firewall rules, container flags, `selftest.py`, NETWORK-ISOLATION or SANDBOX changed: `isolation-auditor`
   - any `*.md` changed: `docs-consistency`
   - any download, digest, checksum, version pin or `uses:` changed: `supply-chain-auditor`
2. Launch the chosen agents **in one message** so they run in parallel. Give each the exact target (PR number, or the list of changed files) and tell it what the change is meant to do in one line — not your opinion of it.
3. When they return, **verify every Blocking/Should-fix finding yourself** before reporting it: open the cited lines, and reproduce it when cheap. Drop findings that don't hold up, and say you dropped them.
4. Also run: `node --test .claude/tests/*.test.ts`, `python3 -I -m unittest discover -s bench/tests` (if bench/ changed) and `node .claude/scripts/check-docs.ts`. Report their real output.
5. Output one report: **Blocking** · **Should fix** · **Notes** · **Checks run** (with pass/fail). Each finding: `file:line`, failure scenario, rule, remedy. Don't fix anything unless Nico asks.
