# Sandbox: where jobs run and what they can see

**Goal:** a job knows only its own sandbox. It can't find, list or reach anything outside it: not the host's processes, files, users or hardware details beyond CPU/RAM, not the host's network interfaces, Wi-Fi, ARP table or LAN neighbours, and not other jobs.

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike (M2) · ⚠️ known gap.

## v1 in one sentence

**Every job is a fresh, hardened Docker container running Linux.** On Ubuntu hosts, the container runs directly on a Docker Engine that the rack owns. On macOS and Windows hosts, it runs inside a small Linux VM (the **rack VM**) that the engine creates and owns.

| Host OS | Where the job's container runs | Jobs offered |
|---------|--------------------------------|--------------|
| Ubuntu 24.04 / 26.04 LTS | Dedicated Docker Engine instance on the host | `linux` (`x64` or `arm64`, matching the CPU) |
| macOS 14+ (Intel or Apple Silicon) | Rack VM: Ubuntu Server under Lima with Apple Virtualization.framework, running Docker Engine | `linux` (`arm64` on Apple Silicon, `x64` on Intel) |
| Windows 11 Pro / Enterprise | Rack VM: Ubuntu Server under Hyper-V, running Docker Engine | `linux` (`x64`) |
| Windows 11 Home | 🔶 Rack VM under a hypervisor that doesn't need Hyper-V (VirtualBox or QEMU+WHPX); decided in M2 | `linux` |

Native macOS jobs (Xcode) and native Windows jobs are **not in v1**. See [ROADMAP.md](ROADMAP.md).

## Why not a user account, Docker Desktop or Kubernetes

- **A user account** on the real OS can still list host processes, read the ARP table and interfaces, see the Wi-Fi name, browse Bonjour and ping-sweep the LAN. It isn't a sandbox.
- **Docker Desktop** (the owner's own install) shares its VM with the owner's containers. It exposes `host.docker.internal`, which reaches the host's own services, and its traffic leaves through a host process that host firewalls can't single out. Its network-restriction features are paid tiers, and companies over 250 staff or $10M revenue need a paid licence. The rack never uses Docker Desktop and never touches it if it's installed.
- **Kubernetes** is covered in [ARCHITECTURE.md](ARCHITECTURE.md#why-not-kubernetes).

## The rack's Docker Engine

Whether it runs on an Ubuntu host or in the rack VM, it's configured the same way:

- **A separate engine instance, not the host's default Docker.** It has its own socket (`/run/sdrr/docker.sock`, readable by root only), its own data directory (`/var/lib/sdrr/docker`) and its own systemd unit. The owner's own Docker, if any, is left alone. 🔶 Running this beside an existing Docker install needs testing on Ubuntu hosts; in the rack VM it's the only engine.
- Daemon settings:
  - `userns-remap`: root inside a container is an unprivileged user on the host.
  - `icc: false`: containers can't talk to each other.
  - `no-new-privileges`, and `live-restore: false`.
  - Default ulimits.
  - Its own bridge, `sdrr0`, with `ip6tables` handling and IPv6 disabled.
- No TCP listener. Only the agent can reach the socket.

## Each job's container

- Created from the **rack runner image**: GitHub's official `ghcr.io/actions/actions-runner` plus common build tools (git, Node LTS, Python, build-essential, jq). The image is **pinned by digest**, and later built and signed in this repo's CI.
- `--rm`, `--cap-drop ALL`, `--security-opt no-new-privileges`, the default seccomp and AppArmor profiles, a non-root user, a read-only root filesystem with a tmpfs `_work`, and `--pids-limit`, `--memory` and `--cpus` limits.
- **No host mounts, no Docker socket, no `--privileged`, no devices, no `--net=host`.** It gets its own network, PID, IPC and UTS namespaces, and the hostname `sdrr-job`.
- The one-time runner config is passed as an environment variable at `docker run`. It's never written to a shared folder.
- 🔶 Option to test in M2: the **gVisor (`runsc`)** runtime, which gives the job a user-space kernel.

## The rack VM (macOS and Windows hosts)

- Built from the **official Ubuntu Server cloud image** (checksum verified against `SHA256SUMS`, and the GPG signature checked) plus a cloud-init seed. The seed installs the rack's Docker Engine, the nftables rules and a small helper, and nothing else.
- **No shared folders, no clipboard, no port forwards except the control channel**, and no mounting of the host's home directory. Lima mounts the user's home by default; the rack config turns that off. 🔶
- **Control channel:** an SSH link over the host-only network, with a key that only the host agent holds. It's used to drive the VM's Docker socket. 🔶 Lima's own socket forwarding over SSH may cover this on macOS.
- **The machine key never enters the VM.** The host agent asks the broker for the JIT config and passes only that single-use config in. A compromised VM can't impersonate the machine.
- **The VM stays up, but nothing persists inside it.** Each job's container is destroyed afterwards. The VM is rebuilt from the clean image **weekly**, after every image or rule update, and whenever a health check fails.
- On macOS, the VM runs as a dedicated hidden user, `_sdrr`, through a LaunchDaemon. On Windows, a SYSTEM service runs it.

## What the job can still see (accepted)

- The CPU model and count, and its memory limit.
- **The teammate's public IP address.** Any server the job contacts sees the home connection's public IP. A VPN exit for egress is a v2 option.
- The runner name (`sdrr-<machine-id>-<slot>-<n>`, never the host's real hostname) and the org/repo it's running for.

## The discovery self-test

`sdrr isolate --test` starts a real job container and runs a probe **inside** it. The agent runs a quick version before every job. Every check must hold, or the machine is marked `unhealthy`.

| Check | Expected |
|-------|----------|
| TCP to the home router, to a LAN host recorded at enrollment, and to the host's LAN IP | fail |
| TCP to the `sdrr0` gateway, the rack VM, or the host | fail |
| `169.254.169.254:80` | fail |
| mDNS `_services._dns-sd._udp.local`, SSDP M-SEARCH, LLMNR, NetBIOS broadcast | no replies |
| ARP / neighbour table | only the `sdrr0` gateway |
| Ping sweep of the host's LAN /24 | no replies |
| `traceroute 1.1.1.1` | no hops with private addresses |
| Process list | only the container's own processes |
| Network interfaces | only the container's `eth0` + `lo`; no host MAC, no host LAN IP, no Wi-Fi |
| Resolving the host's LAN hostname and the router's local name (both recorded at enrollment) | NXDOMAIN (public resolvers only) |
| `https://api.github.com` | success |
