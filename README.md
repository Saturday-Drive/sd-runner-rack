# sd-runner-rack

Pool spare computers across the Saturday Drive team into one rack of **self-hosted GitHub Actions runners**. Any Saturday Drive private repo that opts in can send jobs to the rack.

> **Status: design phase, docs only.** No code exists yet, and nothing described here has been run. Commands shown below are the *planned* interface. Each doc marks what is decided, what is still open, and what still needs testing.

## How it works

1. **Find machines (only when a person asks).** On your own network, you run `sdrr scan`. It lists the computers it finds and which ones could become runners. It only reports and never changes anything. Nothing else in the system scans the network.
2. **Enroll a machine (also only when a person asks).** On the spare machine itself, you run `sdrr enroll`. It sets up a sandbox for jobs, a firewall that keeps that sandbox off your home network, and a background agent. You approve the enrollment with your GitHub login.
3. **Run one job, then start fresh.** The agent asks the rack broker for a one-time GitHub runner config, runs **exactly one job** in a fresh sandbox, wipes the sandbox, and then asks again.
4. **Repos opt in.** Workflows target `runs-on: [self-hosted, sd-rack, linux]` (or `macos` / `windows`). An admin must have added the repo to the `sd-runner-rack` runner group.

```
 teammate's home network                                   GitHub
┌───────────────────────────────────────────┐
│ spare PC                                  │  HTTPS out   ┌─────────────────────┐
│  ┌──────────────┐  firewall: no LAN,      ├─────────────►│ Actions (org runner │
│  │ job sandbox  │  no link-local,         │              │ group sd-runner-rack)│
│  │ (1 job, then │  no metadata            │              └─────────────────────┘
│  │  wiped)      │                         │  HTTPS out   ┌─────────────────────┐
│  └──────────────┘                         ├─────────────►│ rack broker         │
│  sdrr agent (root / SYSTEM)               │              │ (holds GitHub App   │
└───────────────────────────────────────────┘              │  key, mints JIT     │
     ▲  `sdrr scan` / `sdrr enroll`: run by a person only  │  runner configs)    │
                                                           └─────────────────────┘
```

No inbound ports are opened anywhere. Runners and agents only make outbound HTTPS connections, so it doesn't matter which teammate's home a machine sits in.

## The six security rules

The project exists only if these rules hold. Details are in [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md).

1. **Ephemeral runners.** A runner takes one job, then its sandbox is destroyed. No job sees what another job left behind.
2. **A dedicated runner group.** Only selected **private** repos can use the `sd-runner-rack` runner group. Public repos are never allowed.
3. **No secrets on the rack.** Deploy, release, signing and cloud-OIDC jobs stay on GitHub-hosted or Blacksmith runners.
4. **Network isolation.** A job cannot reach the host's local network, link-local addresses or metadata endpoints. See [docs/NETWORK-ISOLATION.md](docs/NETWORK-ISOLATION.md).
5. **No admin tokens are handed out.** A GitHub App, used only by the broker, issues short-lived just-in-time runner configs.
6. **Opt-in only.** Scanning and enrollment happen only when a person runs the command on hardware they own. Nothing is provisioned automatically.

## Platforms (v1)

| Host OS | Job sandbox (fresh per job) | Network filtering, on the host |
|---------|-----------------------------|--------------------------------|
| Ubuntu 24.04 / 26.04 LTS | Hardened container with its own network namespace | nftables on bridge `sdrr0` |
| macOS 14+ | Virtualization.framework VM (macOS guests on Apple Silicon only; Linux guests on any Mac) | pf on the vmnet bridge, or the agent's own NAT |
| Windows 11 Pro / Enterprise | Hyper-V VM | Hyper-V port ACLs |

A job only ever sees its own sandbox: no host processes, files, Wi-Fi, ARP table or LAN neighbours. See [docs/SANDBOX.md](docs/SANDBOX.md). Windows Home (no Hyper-V), Android, iOS and other devices are out of scope for v1.

## Documentation

| Doc | For | Contents |
|-----|-----|----------|
| [docs/INSTALL.md](docs/INSTALL.md) | Teammates adding a machine | Clone, scan, enroll, pause, remove |
| [docs/USING-THE-RACK.md](docs/USING-THE-RACK.md) | Repo maintainers | Opting in, `runs-on`, what must not run on the rack |
| [docs/ADMIN-SETUP.md](docs/ADMIN-SETUP.md) | Org admin / app manager | GitHub App, runner group, broker, org settings |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Contributors | Components, trust boundaries, job lifecycle |
| [docs/SANDBOX.md](docs/SANDBOX.md) | Everyone | The job's sandbox per OS, what it can and can't see, the discovery self-test |
| [docs/NETWORK-ISOLATION.md](docs/NETWORK-ISOLATION.md) | Everyone | How the sandbox is kept off your LAN, per OS |
| [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) | Everyone | Threats, the six rules, remaining risks |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Contributors | Milestones and open decisions |
| [SECURITY.md](SECURITY.md) | Everyone | How to report a security problem |

## Quickstart (planned interface, not yet implemented)

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git
cd sd-runner-rack
npm ci && npm run build

npx sdrr doctor          # checks this machine can host a runner
npx sdrr scan            # optional: list candidate computers on your network
sudo npx sdrr enroll     # on the spare machine itself (Windows: admin PowerShell)
npx sdrr status
```

## Origins

This project grew out of [New0/deviceRack](https://github.com/New0/deviceRack). That project's scanner and SSH provisioning code ran a self-hosted runner on a spare Ubuntu laptop in October 2026. Its lessons, especially the persistent-runner and shared-user problems, are what led to rules 1, 3 and 4.
