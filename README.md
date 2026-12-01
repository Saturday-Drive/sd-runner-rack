# sd-runner-rack

Pool spare computers across the Saturday Drive team into one rack of **self-hosted GitHub Actions runners**. Any Saturday Drive private repo that opts in can send jobs to the rack.

> **Status: v1 (M1–M5) is built and tested in CI, but has not run on a real rack host yet.** The steps that need a person (the GitHub App, the runner group, the Cloudflare deploy, root on s5, the pilot repos) are in [docs/MANUAL-CHECKLIST.md](docs/MANUAL-CHECKLIST.md), and none of them is done. Each doc marks what is decided, what is still open, and what still needs testing; nothing is ✅ on s5 yet.

## How it works

1. **Find machines (only when a person asks).** On your own network, you run `sdrr scan`. It lists the computers it finds and which ones could become runners. It only reports and never changes anything. Nothing else in the system scans the network.
2. **Set up a machine (also only when a person asks).** On the spare machine itself, you clone this repo and run `./setup.sh`, which installs a verified Node and runs `sdrr enroll` for you. It sets up a sandbox for jobs, a firewall that keeps that sandbox off your home network, and a background agent. You approve the enrollment with your GitHub login.
3. **Run one job, then start fresh.** The agent asks the rack broker for a one-time GitHub runner config, runs **exactly one job** in a fresh sandbox, wipes the sandbox, and then asks again.
4. **Repos opt in.** Workflows target `runs-on: [self-hosted, sd-rack, linux, x64]`. An admin must have added the repo to the `sd-runner-rack` runner group.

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
6. **Opt-in only.** Scanning and enrollment happen only when a person runs the command on hardware they own, on that machine, and an admin approves every new machine. A person may let Claude Code drive setup there (`claude`, then `/join-rack`): only for that machine, in an attended session, approving each step and typing the sudo password themselves. Nothing is provisioned automatically, headless or from another computer.

## Platforms (v1)

**v1 hosts are Ubuntu 24.04 / 26.04 LTS machines. Every job is a fresh Linux container** on the rack's own Docker Engine, under **gVisor or a micro-VM** (never plain runc). Jobs start warm: a runner is already waiting, toolchains are baked into images, and dependencies and build caches come from local mirrors. Mirrors follow strict caching rules ([docs/CACHING.md](docs/CACHING.md)). `sdrr enroll` installs everything needed.

A job only ever sees its own container: no host processes, files, Wi-Fi, ARP table or LAN neighbours. See [docs/SANDBOX.md](docs/SANDBOX.md).

- **Old computers:** most 64-bit machines work once they run Ubuntu. Ubuntu is required for v1, and in any case when the machine's own OS no longer gets security updates. See [docs/HARDWARE.md](docs/HARDWARE.md).
- **Cheap cloud servers (VPS):** designed, not built. They will take only jobs that opt in. See [docs/HARDWARE.md](docs/HARDWARE.md#vps-hosts-designed-not-built).
- **v1.1:** macOS and Windows hosts, running the same Linux jobs inside an engine-owned VM.
- **Later:** native macOS jobs (Xcode), native Windows jobs, phones.

## Documentation

| Doc | For | Contents |
|-----|-----|----------|
| [docs/INSTALL.md](docs/INSTALL.md) | Teammates adding a machine | Clone, `./setup.sh`, status, update, pause, remove |
| [docs/USING-THE-RACK.md](docs/USING-THE-RACK.md) | Repo maintainers | Opting in, `runs-on`, what must not run on the rack |
| [docs/ADMIN-SETUP.md](docs/ADMIN-SETUP.md) | Org admin / app manager | GitHub App, runner group, broker, org settings |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Contributors | Components, trust boundaries, job lifecycle |
| [docs/HARDWARE.md](docs/HARDWARE.md) | Teammates adding a machine | Which computers qualify, old machines, when to install Ubuntu |
| [docs/SANDBOX.md](docs/SANDBOX.md) | Everyone | Docker job containers, the rack VM, what a job can and can't see, the discovery self-test |
| [docs/NETWORK-ISOLATION.md](docs/NETWORK-ISOLATION.md) | Everyone | How the sandbox is kept off your LAN |
| [docs/CACHING.md](docs/CACHING.md) | Everyone | Warm starts, image flavors, package mirrors, the GitHub cache mirror, and the caching safety rules C1–C9 |
| [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) | Everyone | Threats, the six rules, remaining risks |
| [docs/TEST-PLAN-M2.md](docs/TEST-PLAN-M2.md) | Contributors | How the job runtime is chosen: workloads, cache states, method, decision rule |
| [docs/PERFORMANCE.md](docs/PERFORMANCE.md) | Contributors | Speed knowledge by hardware tier (old machines → servers), tunables, findings log |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Contributors | Milestones and open decisions |
| [docs/MANUAL-CHECKLIST.md](docs/MANUAL-CHECKLIST.md) | Admins, Nico | Every step that needs a person, root on s5, the GitHub org or Cloudflare, in order |
| [SECURITY.md](SECURITY.md) | Everyone | How to report a security problem |

## Quickstart (not yet run on a rack host)

On the spare Ubuntu 24.04/26.04 machine itself, in a terminal:

```bash
git clone https://github.com/Saturday-Drive/sd-runner-rack.git && cd sd-runner-rack && claude
```

Then type `/join-rack`. Claude checks the machine (read-only), explains each step, and runs `./setup.sh --claude` once you approve it at the prompt; you type the sudo password into the system askpass window (or, with no desktop, run that one step in your terminal), never into the chat. Without Claude Code, run `./setup.sh` instead of `claude`. See [docs/INSTALL.md](docs/INSTALL.md).

`./setup.sh` checks the machine, installs a signature-verified Node 22 if needed, runs `sdrr doctor`, then guides you through `sdrr enroll` (one confirmation, a GitHub sign-in). A rack admin then approves the machine. Afterwards:

```bash
./setup.sh status     # health, approval, versions (no sudo)
./setup.sh update     # when it says OUTDATED: fast-forward to main, refresh, self-test, restart
./setup.sh remove     # asks for sudo itself; runs the installed root-owned copy, not this clone
```

For development (tests, `sdrr scan` from your own computer): `npm ci --ignore-scripts`, then `npm test` and `npx sdrr <command>`. See [docs/INSTALL.md](docs/INSTALL.md).

## Origins

This project grew out of [New0/deviceRack](https://github.com/New0/deviceRack). That project's scanner and SSH provisioning code ran a self-hosted runner on a spare Ubuntu laptop in October 2026. Its lessons, especially the persistent-runner and shared-user problems, are what led to rules 1, 3 and 4.
