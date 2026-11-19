# CLAUDE.md

sd-runner-rack pools spare team computers (Ubuntu, macOS, Windows) into an org-level rack of ephemeral, self-hosted GitHub Actions runners for Saturday-Drive private repos. Status: design phase. The docs are the spec; the only code is the M2 benchmark harness in `bench/` (TypeScript + bash) and the `.claude/` kit. See `docs/ROADMAP.md`.

## Read before changing anything
- `docs/THREAT-MODEL.md`: the six security rules. They are hard constraints, not preferences.
- `docs/NETWORK-ISOLATION.md`: how jobs are kept off the host's LAN, per OS, with confidence markers.
- `docs/ARCHITECTURE.md`: components, trust boundaries, broker API.
- `docs/SANDBOX.md`: v1 = Ubuntu hosts only. Every job is a fresh hardened Linux container on a rack-owned Docker Engine under gVisor or a micro-VM. **Never plain runc.** macOS and Windows hosts come in v1.1 via an engine-owned Linux VM. A user account, the owner's Docker Desktop or Kubernetes is never the sandbox.
- `docs/CACHING.md`: warm starts, mirrors, the DNS cache and the M2 speed test plan. Rules C1–C9 are hard constraints. Above all: nothing a job writes is ever served to another job, except through GitHub's own cache authorization.
- The broker never calls runner-group-changing endpoints. A watchdog stops JIT minting if the group drifts. Enrollment needs admin approval.
- `docs/HARDWARE.md`: host requirements. A host OS without security updates is refused; Ubuntu is the answer for old machines.
- `./setup.sh` (bash, on the machine itself) installs a verified Node and runs `sdrr enroll`, which installs every dependency itself (pinned checksums, keys or digests); `sdrr remove` and `./setup.sh remove` must undo all of it.
- The agent is two processes: root `sdrr-agent` (nft, engine, containers; never talks to the broker) and `sdrr-agent-net` as the locked `sdrr-agent` user (machine key, broker client). `config/rack.json` is the only source of rack settings; `agent.json` holds only the machine's own values.

## Hard rules
- Jobs are ephemeral: one JIT runner per job, and the sandbox is destroyed or wiped afterwards.
- The agent fails closed: no job request unless the isolation rules are present and the self-test passes.
- Only a person running `sdrr scan` / `sdrr enroll` in a terminal may scan or provision anything. Never add automatic discovery or provisioning.
- The GitHub App key exists only in the broker. Machines hold only a per-machine key that can request JIT configs.
- Never claim an isolation mechanism works until it has been tested on that OS. Update the ✅/🔶/⚠️ markers in NETWORK-ISOLATION.md when you test one.
- Job scratch space (`_work`, `/tmp`) is a fresh volume on the SSD per job, never tmpfs (RAM). Log uploads and image pulls always happen in the background.
- **Every piece of code ships with proper tests** (Nico, 2026-11-18): new behaviour and every bug fix get a test, a fix gets a test that fails without it, security checks get negative cases (prove the guard refuses), and tests are run with their real output reported. TypeScript uses `node:test` (`*.test.ts`); bash uses a `test-*.sh` script. A Stop hook blocks once when code changed without any test change.
- Job containers never run as a uid that could be a host account: jobs are `61000:61000`, the W5 runner `61001:61001` (above Ubuntu's UID_MAX 60000). `bench/tests/config.test.ts` enforces it.

## Stack
TypeScript (strict, ESM) on Node 22.18+, npm workspaces (see ARCHITECTURE "Implementation layout"); `packages/shared` is the contract and must stay runtime-neutral (Node and Workers). The broker is a Cloudflare Worker + D1. Scanner code is ported from New0/deviceRack (`packages/scanner`). Checks: `npm ci --ignore-scripts && npm run typecheck && npm test`.

**No Python in this project** (Nico, 2026-11-18): bash for host scripts, TypeScript for everything else. Don't add Python files, embedded Python or `python3` calls. The `.claude/` kit runs its `.ts` files directly on Node 22.18+ (type stripping, no build), so it uses erasable syntax only.

## Claude kit (`.claude/`)
- **Skills:** `sdrr-rules` (hard constraints + pre-change checklist; load before any change to isolation, agent, broker, caching, bench or workflows), `sdrr-bench` (M2 harness, s5 sessions), `sdrr-docs` (style, markers, the "change X → update Y" map).
- **Agents (read-only):** `rack-security-reviewer`, `isolation-auditor`, `docs-consistency`, `bench-analyst`, `supply-chain-auditor`, `upstream-fact-checker`.
- **Commands:** `/rack-review` (before commit/PR), `/threat-check <idea>` (before building), `/check-docs`, `/bench-status`, `/pin-check`, `/milestone`, `/s5-runbook`.
- **Hooks:** `.claude/hooks/sdrr-guard.ts` refuses obvious rule breaks (LAN scans, runner-group writes, unsafe docker flags, piping downloads into a shell, secrets, unpinned `uses:`) and Python files, and asks before sudo. Markdown edits get a link/anchor check. It's a guardrail, not the boundary. Tests: `node --test .claude/tests/*.test.ts`.
- Root steps, s5's live runners and GitHub org/repo settings are Nico's: hand him exact commands, saying which machine (WSL or s5).
