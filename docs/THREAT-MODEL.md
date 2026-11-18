# Threat model

## What we protect

| Asset | Where it lives |
|-------|----------------|
| Teammates' home networks and devices | Same LAN as rack machines |
| Rack machines themselves (OS, owner data) | Each teammate's spare hardware |
| Saturday Drive source code | Private repos that opt in |
| Org credentials: GitHub App private key, deploy secrets | Broker; hosted runners only |
| Integrity of CI results | GitHub Actions |

## Who we defend against

1. **Malicious or careless workflow code.** Someone with write access to an opted-in repo, or a compromised dependency installed during `npm ci` / `composer install`. **This is the main threat.** Whatever a job runs is effectively arbitrary code.
2. **A compromised job trying to persist.** It wants to tamper with the runner, the next job, or another repo's checkout.
3. **Stolen or leaked credentials.** A machine's broker key, a teammate's GitHub session, or the App key.
4. **An outsider sending code to the rack.** Through a public repo, a fork PR, or `pull_request_target`.

Out of scope: a compromised GitHub, an attacker with physical access, or a teammate deliberately sabotaging their own machine.

## The six rules and what they stop

| # | Rule | Stops | How it's enforced |
|---|------|-------|-------------------|
| 1 | Ephemeral runners | Persistence between jobs, cross-repo tampering (threat 2) | JIT runner configs are valid for one job only. The sandbox is destroyed or wiped by the root/SYSTEM agent, which the job can't touch. |
| 2 | Dedicated runner group, private repos only | Outsider code (threat 4) | Runner group `sd-runner-rack`: `visibility: selected`, `allows_public_repositories: false`. The broker always passes this group's id, and the machine can't choose another. |
| 3 | No secrets on the rack | Secret theft by threat 1 | Policy in [USING-THE-RACK.md](USING-THE-RACK.md). The runner group can be limited to specific workflow files (`restricted_to_workflows`). Repos without secrets are preferred. |
| 4 | Network isolation | Pivoting into home LANs (threat 1) | Host firewall scoped to the sandbox identity, checked before every job. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md). |
| 5 | No admin tokens handed out | Credential sprawl (threat 3) | Only the broker holds the App key. Machines hold a per-machine Ed25519 key that can only ask for JIT configs and can be revoked. |
| 6 | Opt-in only | Accidental or automatic takeover of devices | `scan` only reports. `enroll` runs locally, needs admin rights on the machine plus the owner's GitHub approval, and refuses to run inside CI. |

## Remaining risks we accept for v1

- **Shared-kernel containers on Linux.** A container escape through a kernel bug would give root on the host. Mitigations: hardened container flags, unattended-upgrades, and spare machines only. v2: a VM per job.
- **User-level sandboxes on macOS and Windows are weaker than VMs.** Jobs run as a standard user on the real OS. A local privilege-escalation bug would defeat it.
- **On macOS, ICMP and Bonjour browsing reach the LAN**, as described in NETWORK-ISOLATION.md.
- **Internet egress is open in `lan-deny` mode.** A job can send data from the checkout to any public host. This is the same exposure as hosted runners, and it's why rule 3 matters.
- **`GITHUB_TOKEN`** is available to every job. Workflows should set `permissions: contents: read`.
- **The broker is a single point of failure for new jobs.** If it's down, the rack goes idle and GitHub queues the jobs. That fails safe.

## Things to check regularly

- The org's Actions settings: fork-PR workflows stay disabled for private repos.
- The runner group's repository list.
- The broker's list of enrolled machines: remove stale ones.
- `sdrr status` on each machine reports `isolation: ok`.
