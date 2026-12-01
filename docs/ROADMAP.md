# Roadmap

## v0: design (now)
- [x] Docs: architecture, threat model, sandbox, network isolation, caching, hardware, install, admin setup, repo usage
- [ ] Review the docs with the team; settle the open decisions below

## v1: Ubuntu hosts, Linux jobs, hardened runtime, warm caches

**Status (2026-11-19):** M1, M3, M4 and M5 are built and tested in CI (unit tests, the Worker in workerd, real nftables packets in namespaces, the image and mirror containers under Docker on a dev box). The M2 harness exists, with dev-box results only. **Nothing has run on s5 or against the real GitHub org yet:** every "done when" below still waits on the [manual checklist](MANUAL-CHECKLIST.md), and no 🔶 has become ✅ on s5.

| Milestone | Scope | Done when | Status |
|-----------|-------|-----------|--------|
| M1 CLI base | TS monorepo; `doctor` (hardware, OS support status, VT-x, wired vs Wi-Fi, benchmark); `scan` (ported from deviceRack); unit tests | `doctor` and `scan` work on Ubuntu (and read-only on macOS/Windows, to recommend Ubuntu) | Built, tested in CI. Manual: [checklist](MANUAL-CHECKLIST.md#step-7-prepare-s5) 7.2–7.5 |
| M2 Sandbox spike | A separate rack Docker Engine; gVisor vs micro-VM (Kata/Firecracker) on s5; SSD scratch volumes and disk limits; nftables for `sdrr0` and `sdrr-svc`; the rack DNS cache; the discovery self-test; the [M2 test plan](TEST-PLAN-M2.md) | The self-test passes under the chosen runtime; the runtime is chosen by the plan's decision rule; results committed in `bench/results/` and summarized in [PERFORMANCE.md](PERFORMANCE.md); ✅/🔶 markers updated | Harness built; WSL dev results only, no s5 session yet ([TEST-PLAN-M2](TEST-PLAN-M2.md)) |
| M3 GitHub App + broker | App created and installed; runner group; prototype **option B (Runner Scale Set Client)** next to option A and pick one; broker: enroll (admin-approved), JIT, revoke, `/capacity`, `/logs`; group-drift watchdog; runner end-of-life alerts | One JIT runner on s5 runs a job from a test repo; its `_diag` logs reach the broker; changing the group triggers the alert and pauses JIT minting | Broker built, tested in CI. Manual: App, group, Cloudflare and real-GitHub checks, [checklist](MANUAL-CHECKLIST.md) steps 1–5, 12 |
| M4 Ubuntu agent | Enroll installer, warm runner, container per job, `remove`; `./setup.sh`, the locked `sdrr-agent` user and the two-process agent, one rack configuration (`update`, `outdated`) | 50 jobs in a row with nothing left behind; `remove` leaves a clean machine | Built, tested in CI (no root). Manual: setup, isolation, update, remove on s5, [checklist](MANUAL-CHECKLIST.md) steps 7–9, 12–13 |
| M5 Caching | Image flavors built and signed in CI, with automatic rebuild PRs on each `actions/runner` release; package mirrors; GitHub cache mirror spike, then build | Second-run times measured on a pilot repo; the caching rules C1–C9 checked by tests | Built, tested in CI; images not yet published, the GitHub cache mirror is off behind a flag. Manual: [checklist](MANUAL-CHECKLIST.md) steps 6, 10–11 |
| M6 Pilot | 2–3 teammates, 1–2 repos, hosted fallback pattern | Two weeks of use, then a security review | Not started: [checklist](MANUAL-CHECKLIST.md#127-pilot-repos-nf-four-and-ninja-forms) 12.7 first |

**Next workload: WordPress tests (design; the `php`, `wp` and `wp-e2e` flavors, `pick-runner` and the `rack-unit.yml` template are built, tested against fakes and in CI).** Ninja Forms core and add-ons first, built to fit any WP plugin, theme or site: a secret-free PR lane on the rack (no coverage, split PHPUnit, a multi-version `php` flavor) and the full matrix with coverage on hosted runners. Design and rollout: [WP-TESTING.md](WP-TESTING.md); which add-ons can run browser E2E on the rack, and how: [E2E-ADDONS.md](E2E-ADDONS.md).

## v1.x
- **VPS hosts** (rented cloud servers, Ubuntu, gVisor): opt-in jobs only (`sd-rack-vps`), any provider, the host kind from evidence and confirmed at approval. Design in [HARDWARE](HARDWARE.md#vps-hosts-designed-not-built); not built.

## v1.1
- **macOS and Windows hosts** through the rack VM (Lima / Hyper-V), still running Linux jobs
- **Jobs that use Docker**, if M2 picked micro-VMs

## Later
- **Move to stronger hardware (T2/T3 servers):** re-run the M2 test plan on the new machines and apply the tier tunables in [PERFORMANCE.md](PERFORMANCE.md). Shared per-site mirrors and Kubernetes/ARC need a design review first.
- Native macOS jobs (Xcode) in a macOS VM on Apple Silicon; native Windows jobs once guest licensing is settled
- `github-only` strict egress (the mirrors already handle most registry traffic)
- A VPN exit for egress, so jobs don't reveal teammates' home public IPs
- Autoscaling and machine wake-up driven by `workflow_job` webhooks
- A single-binary CLI and a bootstrap script (no Node needed)
- A dashboard: machines, health, jobs per repo, hours saved compared to Blacksmith

## Decided
- **v1 = Ubuntu hosts only.** All jobs are Linux, so macOS/Windows hosts add little capacity for their cost.
- **No plain runc:** gVisor or a micro-VM, chosen in M2.
- **Enrollment needs admin approval**, not just org membership.
- **Caching follows rules C1–C9** ([CACHING.md](CACHING.md)).
- **Broker: option A, our own JIT broker, on Cloudflare Workers + D1** (2026-11-19). D1 holds the machines table, nonces and audit log; R2 holds the 14-day runner logs; a cron trigger runs the 5-minute watchdog. Option B is out because it's built on GitHub's Go module, and the project is TypeScript and bash only. See [ARCHITECTURE.md](ARCHITECTURE.md#broker-implementation-two-options).
- **TypeScript on Node 22.18+, bash for host scripts, no Python.** Node runs the `.ts` files directly (type stripping), so there's no build step; `tsc` only type-checks. Node 20 reached end of life in April 2026.
- **The runtime is a setting, not a fork in the code.** The agent supports gVisor and Kata; M2 picks the default.
- **First image flavors: `base`, `node`, `php`.** They cover the M2 workloads. `wp` (WordPress integration tests) is built, its digest not yet pinned; `android` comes later.
- **Pilot repo: `Saturday-Drive/nf-four` only for now** (Nico, 2026-11-30), listed in `config/runner-group.json` (group id 10). `Saturday-Drive/ninja-forms` joins later by a reviewed `runner-group.json` PR.

## Open decisions
1. **Default egress policy:** `lan-deny` (internet allowed) for v1, or `github-only` from day one?
2. **The runtime:** gVisor or a micro-VM. Measured in M2. Most VPS plans have no nested virtualization, so the planned [VPS hosts](HARDWARE.md#vps-hosts-designed-not-built) need gVisor to stay supported.
3. **Electricity:** do teammates hosting machines get reimbursed?
4. **Node 20 for the ninja-forms JS unit lane (Nico):** nf-workflows' `unit.yml` defaults to `nodeJS: '20'`, and the images ship only Node 22 and 24 (Node 20 reached end of life in April 2026). Either nf-workflows moves that default to 22, which the images already have, or Node 20 is baked as a test-only target, like PHP 8.0 and 8.1. Not built either way. It unblocks nothing alone: the JS lane also needs the private toolkit without the App token (WP-TESTING 2.5).
5. **VPS cost:** is a rented server's monthly fee worth it against GitHub-hosted minutes for the same jobs? Decide before renting the first one ([HARDWARE](HARDWARE.md#vps-hosts-designed-not-built)).
