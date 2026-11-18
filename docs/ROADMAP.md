# Roadmap

## v0: design (now)
- [x] Docs: architecture, threat model, network isolation, install, admin setup, repo usage
- [ ] Review the docs with the team; settle the open decisions below

## v1: computers (Ubuntu, macOS, Windows)

| Milestone | Scope | Done when |
|-----------|-------|-----------|
| M1 CLI base | TS monorepo; `doctor`; `scan` (ported from deviceRack); unit tests | `doctor` and `scan` work on all 3 OSes |
| M2 Sandbox spikes | Linux: hardened container on `sdrr0` plus nftables, with gVisor evaluated. macOS: Virtualization.framework VM per job plus pf on vmnet (or user-space NAT). Windows: Hyper-V VM per job plus port ACLs. The discovery self-test (`isolate --test`) | The full discovery self-test in SANDBOX.md passes on each OS; ✅/🔶 markers updated |
| M3 GitHub App + broker | App created and installed; runner group; broker with enroll, JIT and revoke | One JIT runner on a test machine runs a job from a test repo |
| M4 Linux agent | Container per job, health checks, systemd unit | 50 jobs in a row on one machine with nothing left behind |
| M5 macOS agent | Golden image, APFS clone per job, config disk, LaunchDaemon | Same as M4 |
| M6 Windows agent | Golden VHDX (Linux guest first), differencing disk per job, SYSTEM service | Same as M4 |
| M7 Pilot | 2–3 teammates, 1–2 repos | Two weeks of use, then a security review |

## v2 ideas
- A Linux VM per job on Linux hosts (Firecracker or Incus), to support Docker jobs and remove the shared-kernel risk
- Windows guests on Windows hosts, once licensing is settled
- A VPN exit for egress, so jobs don't reveal teammates' home public IPs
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
6. **macOS golden image:** build our own (Xcode needs an Apple ID download) or use prebuilt third-party images (Cirrus Labs/Tart; check their licence and supply-chain trust)?
7. **Windows guest licensing:** which licence covers short-lived Windows VMs? Until that's settled, Windows hosts offer Linux jobs only.
8. **Linux sandbox:** hardened runc, or gVisor as the default?
