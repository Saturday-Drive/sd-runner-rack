# CLAUDE.md

sd-runner-rack pools spare team computers (Ubuntu, macOS, Windows) into an org-level rack of ephemeral, self-hosted GitHub Actions runners for Saturday-Drive private repos.

**Status:** the v1 code (CLI, agent, broker, mirrors, images incl. the `wp` flavor, the cache-mirror and tool-cache images, the digest-pin bot, the `wp/workflows` rack-unit and rack-integration templates, the low-memory tier, `setup.sh` with the attended Claude Code path and `/join-rack`) is built across PRs #1–#24 and tested in CI against fakes. **Nothing has run on a real machine yet.** The manual steps are Nico's, in order, in `docs/MANUAL-CHECKLIST.md`: the GitHub App and runner group, the broker deploy, publishing `config/rack.json`, the images, then the s5 checks (`./setup.sh`, isolation, real jobs, remove). Until a step there is done, say "tested against fakes", never "works". The docs remain the design spec; `docs/ROADMAP.md` has the milestones.

## Code map
Details, trust boundaries, where each rule is enforced and the code change map: skill `sdrr-code`.

| Path | What |
|---|---|
| `packages/shared` | The contract: broker API types + validators, request signing, agent IPC, status file, rack config hash, constants. Runtime-neutral (Node and Worker) |
| `packages/cli` | The `sdrr` command a person runs (`bin/sdrr.mjs`: refuses a Node without TypeScript support in one line) |
| `packages/agent` | Root `sdrr-agent` (nft, engine, jobs), `sdrr-agent-net` (machine key, broker client), the socket between them, enroll/remove with an undo manifest |
| `packages/isolation` | nftables rules + verifier, hardened container args + checker, rack engine, runtimes (never runc), self-test gate and probe |
| `packages/mirrors` | Flavors contract, cache mirrors, sdrr-svc network, cache purge |
| `packages/scanner` | `sdrr scan` (ported from New0/deviceRack), person-only guards |
| `broker/` | Cloudflare Worker + D1 + R2: enrollment, approval, JIT, watchdog. The only place the App key exists |
| `images/` | Job image flavors, verified toolchain fetch, pinned release keys, mirror images, runner pin bumps, the digest-pins PR writer |
| `images/wp` | The `wp` flavor's parts: MariaDB on a socket baked at build, pinned WP core and test library, `wp-test-setup`, smoke suite (`images/test-wp-*.sh`) |
| `config/` | `rack.json` (the one rack configuration) and `runner-group.json` (what the watchdog enforces), with tests |
| `setup.sh` | Guided per-machine setup (bash; `--claude` for an attended Claude Code session, `node` for the guard's Node); tests in `test-setup.sh` |
| `wp/workflows` | Reusable rack workflow templates for nf-workflows (`rack-unit.yml`, `rack-integration.yml`), an example caller, and `check-rack-workflow.ts` (refuses a workflow breaking WP-TESTING 2.2) |
| `test/e2e` | CLI + both agent processes + the real broker, fake GitHub and machine |
| `bench/` | The M2 benchmark harness (skill `sdrr-bench`) |

**Tests by area:** all of CI: `npm ci --ignore-scripts && npm run typecheck && npm test` · one workspace: `npm test -w @sdrr/agent` (or `@sdrr/shared`, `cli`, `isolation`, `mirrors`, `scanner`, `broker`) · `bash test-setup.sh` · `bash images/test-fetch-toolchains.sh` (and the other `images/test-*.sh`) · `node --test bench/tests/*.test.ts` · kit: `node --test .claude/tests/*.test.ts` and `node .claude/scripts/check-docs.ts`.

## Read before changing anything
- `docs/THREAT-MODEL.md`: the six security rules. They are hard constraints, not preferences.
- `docs/NETWORK-ISOLATION.md`: how jobs are kept off the host's LAN, per OS, with confidence markers.
- `docs/ARCHITECTURE.md`: components, trust boundaries, broker API.
- `docs/SANDBOX.md`: v1 = Ubuntu hosts only. Every job is a fresh hardened Linux container on a rack-owned Docker Engine under gVisor or a micro-VM. **Never plain runc.** macOS and Windows hosts come in v1.1 via an engine-owned Linux VM. A user account, the owner's Docker Desktop or Kubernetes is never the sandbox.
- `docs/CACHING.md`: warm starts, mirrors, the DNS cache and the M2 speed test plan. Rules C1–C9 are hard constraints. Above all: nothing a job writes is ever served to another job, except through GitHub's own cache authorization.
- The broker never calls runner-group-changing endpoints. A watchdog stops JIT minting if the group drifts. Enrollment needs admin approval.
- `docs/HARDWARE.md`: host requirements. A host OS without security updates is refused; Ubuntu is the answer for old machines.
- `./setup.sh` (bash, on the machine itself; `--claude` from an attended Claude Code session there) installs a verified Node and runs `sdrr enroll`, which installs every dependency itself (pinned checksums, keys or digests); `sdrr remove` and `./setup.sh remove` must undo all of it.
- The agent is two processes: root `sdrr-agent` (nft, engine, containers; never talks to the broker) and `sdrr-agent-net` as the locked `sdrr-agent` user (machine key, broker client). `config/rack.json` is the only source of rack settings; `agent.json` holds only the machine's own values.

## Hard rules
- **Pull before anything** (Nico, 2026-11-21): at the start of every task, `git fetch --prune origin` and `git pull --ff-only` (on a feature branch, check how far it is behind `origin/main`) before running any command, and say what's new on `main`. PRs here are squash-merged fast; work on a stale clone conflicts or targets a deleted branch. The SessionStart hook fetches and reports this (it never changes the working tree).
- Jobs are ephemeral: one JIT runner per job, and the sandbox is destroyed or wiped afterwards.
- The agent fails closed: no job request unless the isolation rules are present and the self-test passes.
- Rule 6 (changed by Nico, 2026-11-20; `docs/THREAT-MODEL.md` "Rule 6: setup from an attended Claude Code session"): only a person scans (`sdrr scan`, never Claude) or provisions. A person sets a machine up from itself: `./setup.sh` in its terminal, or `claude` there and `/join-rack`, where Claude runs `./setup.sh <cmd> --claude` **only for the machine it is running on**, in an attended interactive session in Manual mode, each machine-changing step approved at the permission prompt. The person authenticates root (the system askpass window, or their own terminal on exit 5); Claude never sees, handles or stores the password and never adds NOPASSWD/sudoers entries. Never headless (`claude -p`), bypass/dontAsk/auto, CI, another host, LAN discovery, or scheduled/automatic provisioning. Broker approval and the runner group's repos stay rack-admin steps (hand commands). On Nico's dev box and s5 sessions driven from WSL, root steps stay his.
- The GitHub App key exists only in the broker. Machines hold only a per-machine key that can request JIT configs.
- Never claim an isolation mechanism works until it has been tested on that OS. Update the ✅/🔶/⚠️ markers in NETWORK-ISOLATION.md when you test one.
- Job scratch space (`_work`, `/tmp`) is a fresh volume on the SSD per job, never tmpfs (RAM). Log uploads and image pulls always happen in the background.
- **Every piece of code ships with proper tests** (Nico, 2026-11-18): new behaviour and every bug fix get a test, a fix gets a test that fails without it, security checks get negative cases (prove the guard refuses), and tests are run with their real output reported. TypeScript uses `node:test` (`*.test.ts`); bash uses a `test-*.sh` script. A Stop hook blocks once when code changed without any test change.
- Job containers never run as a uid that could be a host account: the image's job user is `61000:61000` (bench workloads run as it) and v1 job containers run the runner as `61001:61001` (`RUNNER_USER`, also the bench W5 runner), both above Ubuntu's UID_MAX 60000. `packages/shared/test/misc.test.ts`, `packages/mirrors/test/flavors-dockerfiles.test.ts` and `bench/tests/config.test.ts` enforce it.

## Stack
TypeScript (strict, ESM) on Node 22.18+, npm workspaces (see ARCHITECTURE "Implementation layout"); `packages/shared` is the contract and must stay runtime-neutral (Node and Workers). The broker is a Cloudflare Worker + D1. Scanner code is ported from New0/deviceRack (`packages/scanner`). Checks: `npm ci --ignore-scripts && npm run typecheck && npm test`.

**No Python in this project** (Nico, 2026-11-18): bash for host scripts, TypeScript for everything else. Don't add Python files, embedded Python or `python3` calls. The `.claude/` kit runs its `.ts` files directly on Node 22.18+ (type stripping, no build), so it uses erasable syntax only.

## Claude kit (`.claude/`)
- **Skills:** `sdrr-rules` (hard constraints + pre-change checklist; load before any change to isolation, agent, broker, caching, images, bench or workflows), `sdrr-code` (package map, trust boundaries, where each rule is enforced, per-area tests, the code change map; load before reading or changing code), `sdrr-bench` (M2 harness, s5 sessions), `sdrr-docs` (style, markers, the docs change map).
- **Agents (read-only):** `rack-security-reviewer`, `isolation-auditor`, `docs-consistency`, `bench-analyst`, `supply-chain-auditor`, `upstream-fact-checker`.
- **Commands:** `/join-rack` and `/leave-rack` (on a spare computer, in a clone there: join, check or remove THIS machine, step by step, rule 6), `/rack-review` (before commit/PR), `/threat-check <idea>` (before building), `/check-docs`, `/bench-status`, `/pin-check`, `/milestone`, `/s5-runbook` (M2 bench session on s5), `/s5-setup` (the s5 command list for `./setup.sh`, enroll, isolation checks and remove).
- **Hooks:** every guard hook runs `.claude/hooks/sdrr-guard.sh`, which starts `.claude/hooks/sdrr-guard.ts` with a Node 22.18+ that has TypeScript support, and without one (no Node, an old one, Ubuntu's `nodejs` package) fails closed as a bash fallback: it denies setup, sudo, ssh and scan commands and asks before everything else (`./setup.sh node`, run by the person, fixes it). `.claude/hooks/sdrr-guard.ts` refuses obvious rule breaks (LAN scans, runner-group writes, unsafe docker flags, piping downloads into a shell, reading the machine key or agent config, secrets, unpinned `uses:`) and Python files, and asks before sudo and before `./setup.sh` (it changes the machine; that `ask` is the per-step approval of rule 6, and it becomes a deny unless the session's `permission_mode` is Manual (default): acceptEdits, auto, dontAsk and bypass are denied). It also denies setup on another host (ssh/scp/rsync/ansible), headless `claude -p`/bypass runs of setup, `sudo -S`/`-A`/`SUDO_ASKPASS`, NOPASSWD and sudoers edits. **Machine-local no-confirm** (Nico, 2026-11-21, for his dev box): a person can create **.claude/sdrr-guard.local.json** (git-ignored, never in the repo, their own, mode 600) containing exactly `{"bash": "no-confirm"}`; then the Bash guard stops asking: every confirmation-only verdict (its `ask`s, and the "switch to Manual mode" refusals for setup and sudo) goes on with a context note instead. Hard refusals stay (secrets, force-push, LAN scans, the machine key, a dirty clone for a machine step), Claude Code's own permission checks still apply, and the guard refuses any agent write to that file. Never create it on s5 or a rack machine. `.claude/scripts/session-context.sh` (SessionStart) fetches origin (5 s, refs only), reports how far the branch is behind its upstream and `origin/main` or that its upstream was deleted, tells the person to pull when it's stale, and on a spare computer tells them about `/join-rack`. Kit tests also fail when a kit file names a repo path in backticks that doesn't exist. Markdown edits get a link/anchor check. It's a guardrail, not the boundary. Tests: `node --test .claude/tests/*.test.ts`.
- Root steps, s5's live runners and GitHub org/repo settings are Nico's: hand him exact commands, saying which machine (WSL or s5).
