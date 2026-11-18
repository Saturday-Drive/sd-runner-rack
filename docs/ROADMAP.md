# Roadmap

## v0: design (now)
- [x] Docs: architecture, threat model, network isolation, install, admin setup, repo usage
- [ ] Review the docs with the team; settle the open decisions below

## v1: computers (Ubuntu, macOS, Windows)

| Milestone | Scope | Done when |
|-----------|-------|-----------|
| M1 CLI base | TS monorepo; `doctor`; `scan` (ported from deviceRack); unit tests | `doctor` and `scan` work on all 3 OSes |
| M2 Isolation spikes | Linux DOCKER-USER rules; macOS pf `user` match; Windows `-LocalUser` firewall rules; `isolate --test` | The self-test proves LAN access is blocked and GitHub is reachable on each OS; findings are written into NETWORK-ISOLATION.md |
| M3 GitHub App + broker | App created and installed; runner group; broker with enroll, JIT and revoke | One JIT runner on a test machine runs a job from a test repo |
| M4 Linux agent | Container sandbox, one job per container, health checks, systemd unit | 50 jobs in a row on one machine with nothing left behind |
| M5 macOS agent | `_sdrr` user, wipe between jobs, LaunchDaemon, pf anchor | Same as M4 |
| M6 Windows agent | `sdrr-runner` user, wipe, service, firewall rules | Same as M4 |
| M7 Pilot | 2–3 teammates, 1–2 repos | Two weeks of use, then a security review |

## v2 ideas
- A VM per job (Linux: Firecracker or Incus; macOS: Virtualization.framework; Windows: Hyper-V) to support Docker jobs and remove the shared-kernel risk
- `github-only` strict egress through a host proxy
- Autoscaling and machine wake-up driven by `workflow_job` webhooks (Wake-on-LAN, run by the agent on that machine's own behalf)
- A single-binary CLI
- A dashboard: machines, health, jobs per repo, hours saved compared to Blacksmith

## Open decisions
1. **Broker hosting:** Cloudflare Worker + D1, a small VM, or an existing Saturday Drive service?
2. **Default egress policy:** `lan-deny` (internet allowed) for v1, or `github-only` from day one, at the cost of maintaining a registry allowlist?
3. **Enrollment approval:** is org membership plus a `runner-rack` team enough, or should an admin approve each machine?
4. **Linux container runtime:** Docker Engine (familiar, documented `DOCKER-USER` hook) or rootless Podman?
5. **Which repos go first** in the pilot?
