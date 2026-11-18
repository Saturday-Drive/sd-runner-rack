# Sandbox: the job's identity and what it is allowed to see

**Goal:** a job knows only its own sandbox. It can't find, list or reach anything outside it: not the host's processes, files, users or hardware details beyond CPU/RAM, not the host's network interfaces, Wi-Fi, ARP table or LAN neighbours, and not other sandboxes.

## Why a user account is not enough

Our first design ran macOS and Windows jobs as a dedicated standard user, and that leaks. Any local user can:
- list every process on the machine (`ps`, `tasklist`),
- read the ARP/neighbour table (`arp -a`) and the host's interfaces and IPs,
- see the Wi-Fi SSID (`netsh wlan show interfaces` on Windows),
- browse Bonjour/LLMNR/SSDP through system services that the firewall's user match doesn't cover,
- ping-sweep the LAN, because unprivileged ICMP isn't covered by pf's `user` match,
- read world-readable files in other users' homes.

None of this can be fully closed from inside a shared OS. **So the sandbox identity is a separate kernel or network stack, not a user account.**

## The sandbox per OS (v1)

| Host OS | Sandbox | Job OS | Own kernel? | Own network stack? |
|---------|---------|--------|-------------|--------------------|
| Ubuntu | Hardened container, fresh per job | Linux | No (shared kernel) | Yes (own namespace) |
| macOS (Apple Silicon) | VM via Apple Virtualization.framework, cloned per job | macOS (Xcode jobs) or Linux | Yes | Yes |
| macOS (Intel) | VM via Virtualization.framework | **Linux only** (macOS guests need Apple Silicon) | Yes | Yes |
| Windows 11 Pro/Enterprise | Hyper-V Gen2 VM, differencing disk per job | Linux (and Windows, see licensing) | Yes | Yes |
| Windows 11 Home | **Not supported** (no Hyper-V) | — | — | — |

### Linux: hardened container
- A fresh container per job, removed afterwards. It has its own network, PID, IPC, UTS and mount namespaces, so the job sees only its own processes, its own `eth0`, an ARP table with nothing but the bridge gateway, and its own hostname (`sdrr-job`).
- `--cap-drop ALL`, `--security-opt no-new-privileges`, the default seccomp and AppArmor profiles, a non-root user, a read-only root filesystem plus a tmpfs work directory, and CPU, memory and PID limits.
- **No host mounts. No Docker socket. No `--net=host`, no `--privileged`, no devices.**
- 🔶 Option to test in M2: run it under **gVisor (`runsc`)**, which gives the job a user-space kernel. That cuts the shared-kernel risk and hides host kernel details, at some cost in speed and compatibility.

### macOS: VM per job
- A golden image (macOS + Xcode + the runner, or Linux + the runner) lives under the agent's root-only directory.
- For each job, the agent makes an **APFS copy-on-write clone** of the disk (instant), boots the VM, runs one job, then deletes the clone.
- **No shared folders, no clipboard, no USB or audio devices.** The JIT config is passed in on a tiny read-only disk image that holds only that file, and the image is deleted with the VM.
- At most 2 macOS VMs run at once per host (Apple's licence and a framework limit).
- 🔶 Building the image: Xcode needs an Apple ID download. Prebuilt images (for example Cirrus Labs' Tart images) mean trusting a third party. This is an open decision.

### Windows: Hyper-V VM per job
- A golden VHDX. For each job, the agent creates a **differencing disk**, boots the VM, runs one job, then deletes the disk.
- Enhanced session, the Guest Service Interface (`Copy-VMFile`), shared folders and device redirection are all **off**. The config is passed in on a small read-only VHDX.
- 🔶 **Licensing:** Windows guests need a licence per VM. Linux guests have no such issue. v1 could ship Linux guests on Windows hosts first, which lets Windows machines add Linux capacity, and add Windows guests once licensing is settled.

## The sandbox network (all OSes)

Each sandbox sits on a small **host-only NAT network** that the agent owns:
- Linux: bridge `sdrr0`.
- macOS: the vmnet bridge, or a user-space network stack run by the agent.
- Windows: internal vSwitch `sdrr` + `New-NetNat`.

The host filters traffic in **both directions**, outside the sandbox, where the job can't touch it:

| Direction | Rule |
|-----------|------|
| Sandbox → LAN / link-local / CGNAT / multicast / broadcast (the ranges in [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md)) | drop |
| Sandbox → the host itself (gateway IP) | drop, except DHCP where the platform needs it |
| Sandbox → another sandbox | drop |
| **LAN sources → sandbox** (including ICMP "time exceeded" from the home router) | drop, so `traceroute` can't reveal the router's LAN address |
| Sandbox → public DNS resolvers (pinned) | allow |
| Sandbox → public internet | allow (`lan-deny`), or GitHub + registries only (`github-only`, v2) |
| IPv6 | off inside the sandbox network |

Where each OS enforces it:
- **Linux:** nftables / `DOCKER-USER` rules on `sdrr0`. ✅
- **Windows:** **Hyper-V port ACLs** on the VM's network adapter (`Add-VMNetworkAdapterExtendedAcl`), enforced by the host's vSwitch. 🔶 Must be checked on Windows 11 Pro.
- **macOS:** pf rules on the vmnet bridge interface. 🔶 The alternative is a user-space network stack in the agent (the approach of Tart's "softnet"), where the agent itself implements NAT and refuses LAN destinations.

## What the job can still see (accepted)

- The CPU model and count, and RAM size, of its own VM or container limits.
- **The teammate's public IP address.** Every server the job contacts sees the home connection's public IP, as with any home server. A per-rack VPN exit for egress is a v2 option if this matters.
- The runner name (`sdrr-<machine-id>-<slot>-<n>`; never the host's real hostname) and the org/repo it's running for.

## The discovery self-test

`sdrr isolate --test` boots a real sandbox and runs a probe **inside** it. The agent runs a quick version before every job. Every check must hold, or the machine is marked `unhealthy`.

| Check | Expected |
|-------|----------|
| TCP to the home router, to a LAN host recorded at enrollment, and to the host's LAN IP | fail |
| TCP to the sandbox gateway (the host), any port except DHCP | fail |
| `169.254.169.254:80` | fail |
| mDNS query `_services._dns-sd._udp.local`, SSDP M-SEARCH, LLMNR, NetBIOS broadcast | no replies |
| ARP / neighbour table | only the sandbox gateway |
| Ping sweep of the host's LAN /24 | no replies |
| `traceroute 1.1.1.1` | no hops with private addresses |
| Process list | only the sandbox's own processes |
| Network interfaces | only the sandbox's own; no host MAC, no host LAN IP, no Wi-Fi |
| Resolving the host's LAN hostname and the router's local name (both recorded at enrollment) | NXDOMAIN (public resolvers only) |
| `https://api.github.com` | success |
