# Architecture

> Design only. Names and APIs may change during implementation.

## Components

| Component | Runs where | Privilege | Job |
|-----------|-----------|-----------|-----|
| **`sdrr` CLI** | Any teammate machine | The person who runs it (enroll asks for elevation) | `doctor`, `scan`, `enroll`, `status`, `pause`, `resume`, `remove`, `isolate --test` |
| **`sdrr agent`** | Each enrolled machine | root (systemd); on v1.1 hosts, a LaunchDaemon or SYSTEM service | Keeps the firewall rules in place, asks the broker for JIT configs, starts one runner in a fresh sandbox, wipes it, repeats |
| **Rack Docker Engine** | The Ubuntu host, or inside the rack VM | A separate instance with a root-only socket | Runs the job containers on bridge `sdrr0` |
| **Rack VM** (v1.1, macOS and Windows only) | Lima (macOS) or Hyper-V (Windows) | A Linux VM owned by the agent; no shared folders | Hosts the rack Docker Engine; rebuilt weekly |
| **Job container** | Rack Docker Engine, under gVisor or a micro-VM (never plain runc) | Hardened, non-root, its own namespaces, created fresh for each job | Runs the GitHub `actions/runner` with one JIT config. See [SANDBOX.md](SANDBOX.md) |
| **Cache mirrors** | Rack Docker Engine, bridge `sdrr-svc` | Hardened containers; jobs can only read | npm / Maven / PyPI / apt pull-through mirrors and the GitHub cache mirror. See [CACHING.md](CACHING.md) |
| **Broker** | Small hosted service (hosting is an open decision) | Holds the GitHub App private key | Enrolls (with admin approval) and revokes machines, mints JIT runner configs, and watches the runner group for changes |
| **GitHub App "SD Runner Rack"** | Owned by the Saturday-Drive org | Org permission: *Self-hosted runners: read & write*, nothing else | Lets the broker call the runner APIs |
| **Runner group `sd-runner-rack`** | GitHub org settings | — | Controls which repos can use the rack |

Language: TypeScript (Node 20+), so code can be reused from deviceRack's scanner. A single-binary build may come later, so teammates don't need Node installed.

## Trust boundaries

```
 [ job sandbox ]  ──x──  [ host LAN ]          firewall, enforced by the agent
       │
       │ (can't read agent state, can't change the firewall)
       ▼
 [ sdrr agent (root/SYSTEM) ] ── machine key ──► [ broker ] ── App key ──► [ GitHub API ]
       ▲
       │ only through the local CLI, with admin rights
 [ machine owner ]
```

- The job can't reach the agent's files (`/etc/sd-runner-rack`, `/Library/Application Support/sd-runner-rack`, `%ProgramData%\sd-runner-rack`), which are readable by root/SYSTEM only.
- The machine key can only do one thing: ask for a JIT config for **this** machine. It can't list repos, change groups or register other names.
- The broker decides the runner group, the name prefix and the labels. A machine can't ask for a different group.

## Enrollment flow

1. `sdrr enroll` (run locally with admin rights) runs `doctor`. It checks: a supported OS, enough disk and RAM, the container runtime (Linux), whether the machine sleeps, and whether auto-updates are on.
2. It shows what it will install and asks for confirmation. Then it installs it: on Ubuntu, the rack Docker Engine + nftables; on macOS and Windows, the VM runtime, the rack VM (Ubuntu cloud image + cloud-init) and the host-boundary rules. See [INSTALL.md](INSTALL.md#what-sdrr-enroll-installs). Then it runs `isolate --test` inside a real job container. **It stops here if the test fails.**
3. It generates an Ed25519 machine key; only root/SYSTEM can read the private half.
4. The owner signs in with GitHub's device flow (a code to enter on github.com). The broker checks that the person belongs to the `Saturday-Drive` org, then records `{machine_id, public key, owner, hardware facts}` with status **`pending`**.
5. **A rack admin approves the machine** (`POST /machines/{id}/approve`). The approval is recorded in the audit log, and the broker mints no JIT configs for a machine until then. Enrolling means the owner's hardware will receive the code of every rack repo, so it's a trust decision, not a formality.
6. It installs and starts the agent service, which waits for approval.

## Job lifecycle (per runner slot)

1. The agent checks the firewall rules and runs the quick self-test. If either fails, the machine is marked `unhealthy` and the agent stops.
2. The agent sends `POST /jit` to the broker, signed with the machine key.
3. The broker calls `POST /orgs/Saturday-Drive/actions/runners/generate-jitconfig` with `runner_group_id = <sd-runner-rack>`, the name `sdrr-<machine>-<slot>-<n>`, and labels derived from the hardware facts recorded at enrollment.
4. The agent starts a fresh job container on the rack Docker Engine (directly on Ubuntu; through the rack VM's control channel on v1.1 hosts). It passes the JIT config as an environment variable and runs `run.sh --jitconfig`. The runner registers and waits idle: this is the **warm runner**. When GitHub assigns a job, the runner runs it and exits. The machine key never leaves the host.
5. The container is removed (`--rm`), and the agent goes straight back to step 1, so the next warm runner is ready within seconds. On v1.1 hosts, the rack VM itself is rebuilt from the clean image weekly, after updates, and whenever a health check fails.

The broker allows one open JIT config per machine slot, so a stolen machine key can't flood the org with runners.

## Labels

`self-hosted`, `sd-rack`, `linux` (every v1 job is Linux), the architecture (`x64` / `arm64`), `cpus-<n>`, `ram-<n>gb` (the same rounding rule as deviceRack: floor(log2(GiB × 1.2)), as a power of two), `x64-v2` / `x64-v3`, and `ssd`. See [HARDWARE.md](HARDWARE.md#labels-that-help-repos-pick-the-right-machine).

## Why not Kubernetes

GitHub's official Kubernetes option, **Actions Runner Controller (ARC)**, gives ephemeral runner pods, autoscaling and NetworkPolicy egress rules. It doesn't fit a rack spread across teammates' homes:

- **The App key would spread.** ARC's controller needs the GitHub App private key, or an admin token, inside the cluster. With one cluster per home, the key ends up on every home machine, which breaks rule 5. This design keeps it only in the broker.
- **One shared cluster across homes** needs a VPN overlay and a reachable control plane, and a compromised node becomes a foothold in the shared cluster. This design is outbound-only, with no inbound path anywhere.
- **Overhead:** Kubernetes, even k3s, takes a large share of an 8 GB spare machine. Plain Docker doesn't.
- **Docker jobs:** ARC's Docker-in-Docker mode needs privileged pods, which this design forbids.

The agent + broker + JIT design gives ARC's ephemeral, one-job-per-runner model without those costs. ARC is worth revisiting if the rack ever becomes machines on one controlled network, such as an office.

## Scanning

`sdrr scan` reuses deviceRack's approach: read the ARP/neighbor table, optionally ping-sweep, check for SSH, RDP and SMB ports, and look up names (reverse DNS and mDNS). It shows a candidate table and **never** connects with credentials or changes anything.

It refuses to run if:
- stdin isn't a TTY,
- `CI` or `GITHUB_ACTIONS` is set, or
- it's running as a sandbox identity.

These guards are a courtesy to people using the CLI. The firewall is what actually stops a job from scanning the network.

## Broker API (draft)

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/enroll/start` | none (starts the device flow) | Begin enrolling a machine |
| POST | `/enroll/finish` | GitHub user token (org member) | Bind a machine's public key to its owner (status `pending`) |
| POST | `/machines/{id}/approve` | Rack admin (GitHub team `runner-rack-admins`) | Allow the machine to receive JIT configs |
| POST | `/jit` | Machine signature (approved machines only) | Get one JIT config |
| POST | `/machines/{id}/revoke` | Machine signature, owner, or admin | Remove a machine and delete its runners |
| GET | `/machines` | Org member | List machines, owners and last-seen times |
| GET | `/capacity?labels=…` | GitHub Actions OIDC token from a **hosted** job in an org repo | Number of idle rack runners matching the labels, for the hosted fallback pattern ([USING-THE-RACK.md](USING-THE-RACK.md#hosted-fallback)) |

## Broker hardening

The App's *Self-hosted runners: write* permission can't be narrowed. Besides creating JIT runners, it could also edit the runner group, for example to allow public repos. So the broker is the most valuable target in the system.

- **Smallest possible code.** The only GitHub write calls are `generate-jitconfig` and deleting runners whose names start with `sdrr-`. It **never** calls any endpoint that changes a runner group. Group membership is managed by an admin in the GitHub UI.
- **Watchdog for group changes.** A scheduled check (every 5 min) compares the runner group with `config/runner-group.json` in this repo: `visibility: selected`, `allows_public_repositories: false`, the expected repo list, and every repo private. If anything has changed, the broker **stops minting JIT configs** (fail closed) and alerts the admins. It doesn't auto-fix; a person investigates.
- **Secrets:** the App key lives only in the platform's secret store, is never logged, and is rotated on any suspicion.
- **Audit log** of every enroll, approve, JIT, revoke and watchdog event, kept outside the broker's writable store where possible.
- **Rate limits:** one open JIT config per machine slot, a per-machine request rate, and a global ceiling on rack runners.
- **Deployment only from `main`** of this repo, which is protected and covered by CODEOWNERS.

## State

- **Broker:** the machines table (id, public key, owner, facts, status `pending`/`approved`/`revoked`, last seen) and the audit log.
- **Agent:** config, the machine key, the rules version and health. Nothing about jobs is kept after a job ends.
