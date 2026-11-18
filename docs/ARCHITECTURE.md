# Architecture

> Design only. Names and APIs may change during implementation.

## Components

| Component | Runs where | Privilege | Job |
|-----------|-----------|-----------|-----|
| **`sdrr` CLI** | Any teammate machine | The person who runs it (enroll asks for elevation) | `doctor`, `scan`, `enroll`, `status`, `pause`, `resume`, `remove`, `isolate --test` |
| **`sdrr agent`** | Each enrolled machine | root (systemd / LaunchDaemon) or SYSTEM (Windows service) | Keeps the firewall rules in place, asks the broker for JIT configs, starts one runner in a fresh sandbox, wipes it, repeats |
| **Job sandbox** | Each enrolled machine | Container (Linux) or VM (macOS, Windows), with its own network stack, created fresh for each job | Runs the GitHub `actions/runner` with one JIT config. See [SANDBOX.md](SANDBOX.md) |
| **Broker** | Small hosted service (hosting is an open decision) | Holds the GitHub App private key | Enrolls and revokes machines, mints JIT runner configs |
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
2. It sets up the sandbox (the container runtime and `sdrr0` bridge on Linux; on macOS and Windows, the VM runtime and the golden image), installs the host-side network filtering, and runs `isolate --test` inside a real sandbox. **It stops here if the test fails.**
3. It generates an Ed25519 machine key; only root/SYSTEM can read the private half.
4. The owner approves with GitHub's device flow (a code to enter on github.com). The broker checks that the person belongs to the `Saturday-Drive` org (and, optionally, a `runner-rack` team), then records `{machine_id, public key, owner, hardware facts}`.
5. It installs and starts the agent service.

## Job lifecycle (per runner slot)

1. The agent checks the firewall rules and runs the quick self-test. If either fails, the machine is marked `unhealthy` and the agent stops.
2. The agent sends `POST /jit` to the broker, signed with the machine key.
3. The broker calls `POST /orgs/Saturday-Drive/actions/runners/generate-jitconfig` with `runner_group_id = <sd-runner-rack>`, the name `sdrr-<machine>-<slot>-<n>`, and labels derived from the hardware facts recorded at enrollment.
4. The agent starts a fresh sandbox (a new container, or a VM booted from a copy-on-write clone of the golden image). It passes in the JIT config on a read-only config disk or environment, never a shared folder, and runs `run.sh --jitconfig <cfg>` (`run.cmd` on Windows guests). The runner takes one job and exits.
5. The agent destroys the container, or the VM and its disk clone, then goes back to step 1.

The broker allows one open JIT config per machine slot, so a stolen machine key can't flood the org with runners.

## Labels

`self-hosted`, `sd-rack`, the OS (`linux` / `macos` / `windows`), the architecture (`x64` / `arm64`), `cpus-<n>`, and `ram-<n>gb` (the same rounding rule as deviceRack: floor(log2(GiB × 1.2)), as a power of two).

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
| POST | `/enroll/finish` | GitHub user token (org member) | Bind a machine's public key to its owner |
| POST | `/jit` | Machine signature | Get one JIT config |
| POST | `/machines/{id}/revoke` | Machine signature, owner, or admin | Remove a machine and delete its runners |
| GET | `/machines` | Org member | List machines, owners and last-seen times |

## State

- **Broker:** the machines table (id, public key, owner, facts, status, last seen) and an audit log.
- **Agent:** config, the machine key, the rules version and health. Nothing about jobs is kept after a job ends.
