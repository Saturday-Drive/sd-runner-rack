# Roadmap

## v0: design (now)
- [x] Docs: architecture, threat model, sandbox, network isolation, caching, hardware, install, admin setup, repo usage
- [ ] Review the docs with the team; settle the open decisions below

## v1: Ubuntu hosts, Linux jobs, hardened runtime, warm caches

| Milestone | Scope | Done when |
|-----------|-------|-----------|
| M1 CLI base | TS monorepo; `doctor` (hardware, OS support status, VT-x, wired vs Wi-Fi, benchmark); `scan` (ported from deviceRack); unit tests | `doctor` and `scan` work on Ubuntu (and read-only on macOS/Windows, to recommend Ubuntu) |
| M2 Sandbox spike | A separate rack Docker Engine; gVisor vs micro-VM (Kata/Firecracker) on s5; SSD scratch volumes and disk limits; nftables for `sdrr0` and `sdrr-svc`; the rack DNS cache; the discovery self-test; the [M2 test plan](TEST-PLAN-M2.md) | The self-test passes under the chosen runtime; the runtime is chosen by the plan's decision rule; results committed in `bench/results/` and summarized in [PERFORMANCE.md](PERFORMANCE.md); ✅/🔶 markers updated |
| M3 GitHub App + broker | App created and installed; runner group; prototype **option B (Runner Scale Set Client)** next to option A and pick one; broker: enroll (admin-approved), JIT, revoke, `/capacity`, `/logs`; group-drift watchdog; runner end-of-life alerts | One JIT runner on s5 runs a job from a test repo; its `_diag` logs reach the broker; changing the group triggers the alert and pauses JIT minting |
| M4 Ubuntu agent | Enroll installer, warm runner, container per job, `remove` | 50 jobs in a row with nothing left behind; `remove` leaves a clean machine |
| M5 Caching | Image flavors built and signed in CI, with automatic rebuild PRs on each `actions/runner` release; package mirrors; GitHub cache mirror spike, then build | Second-run times measured on a pilot repo; the caching rules C1–C9 checked by tests |
| M6 Pilot | 2–3 teammates, 1–2 repos, hosted fallback pattern | Two weeks of use, then a security review |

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

## Open decisions
1. **Broker implementation and hosting:** A, our own JIT broker (fits a Cloudflare Worker + D1, whose cron triggers also run the watchdog); or B, built on GitHub's Runner Scale Set Client (GitHub's supported path, aware of queued jobs, but needs a small always-on VM and Go). See [ARCHITECTURE.md](ARCHITECTURE.md#broker-implementation-two-options). Prototyped in M3.
2. **Default egress policy:** `lan-deny` (internet allowed) for v1, or `github-only` from day one?
3. **The runtime:** gVisor or a micro-VM. Measured in M2.
4. **Image flavors:** which tools do the pilot repos need preinstalled?
5. **Which repos go first** in the pilot?
6. **Electricity:** do teammates hosting machines get reimbursed?
