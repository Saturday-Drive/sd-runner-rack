# Roadmap

## v0: design (now)
- [x] Docs: architecture, threat model, sandbox, network isolation, hardware, install, admin setup, repo usage
- [ ] Review the docs with the team; settle the open decisions below

## v1: Linux jobs in Docker, on Ubuntu, macOS and Windows hosts

| Milestone | Scope | Done when |
|-----------|-------|-----------|
| M1 CLI base | TS monorepo; `doctor` (hardware, OS support status, benchmark); `scan` (ported from deviceRack); unit tests | `doctor` and `scan` work on all 3 OSes |
| M2 Sandbox spikes | A separate rack Docker Engine next to an existing Docker install; nftables layer 1; gVisor trial. macOS: Lima rack VM as `_sdrr` + pf `user` rules. Windows: Hyper-V rack VM + port ACLs; a hypervisor for Home | The full discovery self-test in SANDBOX.md passes on each OS; ✅/🔶 markers updated |
| M3 GitHub App + broker | App created and installed; runner group; broker with enroll, JIT and revoke | One JIT runner on a test machine runs a job from a test repo |
| M4 Ubuntu host | The enroll installer, agent (systemd), container per job, `remove` | 50 jobs in a row with nothing left behind; `remove` leaves a clean machine |
| M5 Rack VM hosts | macOS (Lima/VZ) and Windows (Hyper-V) installers; rack VM image from cloud-init; weekly VM rebuild | Same as M4 on both OSes |
| M6 Pilot | 2–3 teammates, 1–2 repos | Two weeks of use, then a security review |

## v1.1+
- **Native macOS jobs** (Xcode): a macOS VM per job on Apple Silicon hosts
- **Native Windows jobs**: once guest licensing is settled
- **Jobs that use Docker** (`services:`, `docker build`): a Linux VM per job (Firecracker or Incus)

## v2 ideas
- `github-only` strict egress through a proxy
- A VPN exit for egress, so jobs don't reveal teammates' home public IPs
- Autoscaling and machine wake-up driven by `workflow_job` webhooks
- A single-binary CLI and a bootstrap script (no Node needed)
- A dashboard: machines, health, jobs per repo, hours saved compared to Blacksmith

## Open decisions
1. **Broker hosting:** Cloudflare Worker + D1, a small VM, or an existing Saturday Drive service?
2. **Default egress policy:** `lan-deny` (internet allowed) for v1, or `github-only` from day one?
3. **Enrollment approval:** is org membership plus a `runner-rack` team enough, or should an admin approve each machine?
4. **Linux sandbox:** hardened runc, or gVisor as the default?
5. **Windows Home:** support it in v1 (VirtualBox or QEMU+WHPX), or require Pro or Ubuntu?
6. **Rack runner image contents:** which tools do the pilot repos need preinstalled?
7. **Which repos go first** in the pilot? Note that Apple Silicon hosts offer `arm64` Linux jobs.
