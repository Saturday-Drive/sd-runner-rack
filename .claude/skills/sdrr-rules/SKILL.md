---
name: sdrr-rules
description: The sd-runner-rack hard constraints in one place — the six threat-model rules, caching rules C1–C9, broker hardening, fail-closed, opt-in-only, ephemeral jobs, SSD scratch, supply-chain pinning — plus a pre-change checklist and the things agents must hand to Nico instead of doing. Load before designing or changing anything in packages/ (agent, isolation, mirrors, shared, cli, scanner), broker/, images/, config/, setup.sh, bench/, workflows or the security docs, and whenever a speed idea might loosen a rule.
---

# sd-runner-rack: the rules that don't bend

The project only exists if these hold. Speed never buys an exception (Nico: faster only "while still being safe"). When a rule and an idea conflict, the rule wins and you say so plainly.

Where each rule is enforced in code, and the test that proves it: the `sdrr-code` skill. v1 is tested against fakes only; nothing has run on a real machine (`docs/MANUAL-CHECKLIST.md`).

## The six rules (docs/THREAT-MODEL.md)
1. **Ephemeral.** One JIT runner per job; the sandbox is destroyed or wiped after. No job sees what another left.
2. **Dedicated runner group, private repos only.** `sd-runner-rack`, `visibility: selected`, `allows_public_repositories: false`. The broker picks the group; a machine can't.
3. **No secrets on the rack.** No `secrets.*` beyond `GITHUB_TOKEN`, no `id-token: write`, no deploys/releases/signing. Environment secrets count too.
4. **Network isolation.** Job → no RFC 1918, CGNAT, link-local/metadata, loopback/host, multicast/broadcast, reserved; no IPv6; DNS only to the rack cache, which forwards only to `9.9.9.9` / `1.1.1.2`; nothing from private sources inbound. Own network stack (container or VM).
5. **No admin tokens handed out.** GitHub App key only in the broker. Machines: a per-machine Ed25519 key that can only request JIT configs for itself.
6. **Opt-in only.** Only a person scans (`sdrr scan`) or provisions, on the machine itself: at its terminal (`./setup.sh`), or in an attended Claude Code session there (`/join-rack` → `./setup.sh <cmd> --claude`) where Claude acts **only for the machine it runs on**, in Manual mode, each step approved at the permission prompt, and the person authenticates root (the system askpass window or their own terminal; Claude never sees the password, never NOPASSWD). Never headless/bypass/auto, CI, another host, LAN discovery by Claude, or scheduled provisioning. Admin approves every machine. The env and `/proc` checks (`setup.sh` `claude_problems`, `packages/agent/src/attended.ts`) are guardrails; the prompt and the person's password are the gates.

## Runtime and container (docs/SANDBOX.md)
- gVisor or micro-VM. **Never plain runc** for anything that ships (runc is a bench reference only, and fails W6 `kernel_identity` by design).
- Separate rack Docker Engine (`/run/sdrr/docker.sock`, root-only, no TCP; `packages/isolation/src/engine.ts`). Never the owner's Docker Desktop, never a user account, never Kubernetes as the sandbox.
- `--rm --cap-drop ALL --security-opt no-new-privileges`, non-root, `--read-only`, pids/memory/cpu limits, no host mounts, no docker socket, no `--privileged`, no devices, no host namespaces, hostname `sdrr-job`. `containerArgsProblems` in `packages/isolation/src/container.ts` refuses weaker args: change the args and the checker together.
- Scratch (`_work`, `/tmp`): a **fresh SSD volume per job**, deleted with it. **Never tmpfs** on v1 (RAM). Log uploads and image pulls run in the background.

## Caching (docs/CACHING.md) — C1 is the big one
C1 nothing a job writes is served to another job except via GitHub's cache authorization · C2 no shared writable dirs · C3 mirrors fetch only fixed public upstreams over TLS · C4 mirrors get lan-deny too · C5 private packages never cached · C6 jobs reach mirrors only on listed ports, mirrors never connect to jobs · C7 mirrors hardened like jobs · C8 mirrors never store/log tokens · C9 integrity checks stay on; `sdrr cache purge` wipes all.

## Broker (docs/ARCHITECTURE.md "Broker hardening")
Only GitHub writes: `generate-jitconfig` and deleting `sdrr-*` runners (the allowlist in `broker/src/github.ts`). **Never** a runner-group-changing endpoint. Watchdog every 5 min vs `config/runner-group.json`; on drift, stop minting (fail closed), alert, don't auto-fix. One open JIT per slot; rate limits; deploy only from `main`.

## Always
- **Privilege split.** Root `sdrr-agent` never talks to the broker or holds the machine key; `sdrr-agent-net` (locked user) never touches nft, Docker, scratch or a job. They meet only on the key-checked unix socket (`packages/agent/src/ipc.ts`); the JIT config crosses it in memory only. No authenticated net side: no job.
- **One rack configuration.** `config/rack.json` is the only source of rack settings; `agent.json` holds machine values only. No local overrides.
- **Fail closed.** Agent/bench don't ask for a job/run a cell unless rules are loaded and the self-test passes (`preflight` in `packages/agent/src/job.ts`). A fail-open path must be named in a comment and justified.
- **Supply chain.** Every download pinned (version + checksum/signature/digest), never `curl | sh`, actions pinned to 40-char SHAs, images by digest. Whatever `enroll` installs, `remove` undoes (an undo action per install step, `packages/agent/src/install/`); whatever `./setup.sh` adds, `./setup.sh remove` undoes.
- **Honest markers.** ✅ standard/tested · 🔶 believed, must be checked · ⚠️ known gap. Never upgrade to ✅ without a test on that OS (or a primary-source citation for a "standard mechanism").
- **Never claim code works unless you ran it.** Say what you ran.
- **Tests for all code.** Every change ships with tests (node:test `*.test.ts`, or `test-*.sh` for bash); a fix gets a test that fails without it; guards get negative cases. Run them and report the real output.

## Pre-change checklist
Before writing the change, answer in one line each (skip only with a reason):
1. Can a job now reach, see or write anything new (host, LAN, other job, mirror admin port, a credential)?
2. What happens on failure — does it stop, or carry on?
3. Does anything survive the job?
4. Does any new download have a pin, and does removal undo it?
5. Does any doc marker or claim change? Which docs (see `sdrr-docs` map)?
If any answer is uncomfortable, run the `rack-security-reviewer` agent on the diff before committing.

## Hand these to Nico (as exact commands, saying which machine: WSL or s5)
- Anything with `sudo` (s5's sudo needs a password; he runs root steps himself), and `./setup.sh` itself (it re-runs with sudo) on WSL or s5 from a WSL session. `/s5-setup` writes his command list. The one exception is `/join-rack` in a session running ON the machine being set up (rule 6): `./setup.sh <cmd> --claude`, approved step by step, the person typing the password.
- The manual checklist (`docs/MANUAL-CHECKLIST.md`): GitHub App, runner group, Cloudflare and the broker deploy, publishing `config/rack.json`, publishing images.
- Stopping/starting the live `actions.runner.*` services on s5; never touch its `devicerack-rc` tmux session.
- GitHub org/repo settings, App install, runner group edits (he's an org member, not owner; auto mode blocks these anyway).
- Getting private-repo credentials onto s5 — ask him how; never copy WSL tokens over.
- Any LAN scan.

The project hooks (`.claude/hooks/sdrr-guard.ts`) refuse the obvious violations, but they're a guardrail, not the boundary — follow the rules, don't test the hooks.
