# Network isolation

**Goal:** a job running on the rack can reach GitHub and the public internet, and nothing on the network where the machine sits: not the router, not the printer, not the NAS, not other laptops, not the host's own services.

**Only `sdrr scan`, run by a person, ever looks at the local network.** Jobs cannot, because the rules below block them, not because they've agreed not to.

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike (M2) · ⚠️ known gap.

## A real VLAN vs. what the engine can do

A VLAN (802.1Q) is set up on the **router and switch**, not on a computer. Most home routers can't do it, and `sdrr` has no business reconfiguring a teammate's router. Isolation is built in layers:

| Layer | Where | Who sets it up | Required? |
|-------|-------|----------------|-----------|
| **1. Rack network rules.** nftables on the `sdrr0` bridge of the rack's Docker Engine | The Ubuntu host, or inside the rack VM | `sdrr enroll` | **Yes.** The same code on every host. |
| **2. Host boundary.** Filtering on the rack VM's traffic as it leaves the host | macOS and Windows hosts only (v1.1) | `sdrr enroll` | **Yes** on macOS and Windows |
| **3. Router-level separation.** Guest Wi-Fi or a real VLAN | The home router | The machine's owner, following `sdrr doctor` guidance | Recommended |

Layer 1 gives each job a small virtual network whose only exit is the internet. That's the same effect as a VLAN dedicated to GitHub traffic, enforced on each machine instead of on the router. On macOS and Windows, layer 2 still holds if a container escape takes over the rack VM.

## The policy (`lan-deny`, the default)

**Blocked destinations (IPv4):**

| Range | Why |
|-------|-----|
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | Private LANs (RFC 1918) |
| `100.64.0.0/10` | Carrier-grade NAT, and also Tailscale/VPN overlay addresses |
| `169.254.0.0/16` | Link-local, including cloud metadata `169.254.169.254` |
| `127.0.0.0/8`, plus the `sdrr0` gateway and host addresses | The host's own services |
| `224.0.0.0/4`, `255.255.255.255/32` | Multicast (mDNS, SSDP) and broadcast, which are how devices get discovered |
| `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4` | Reserved or special-purpose ranges |

**Also dropped:**
- Container-to-container traffic (`icc: false`, plus an nftables rule).
- Traffic **from** LAN addresses **to** containers, so ICMP errors from the home router can't reveal it through `traceroute`.
- All IPv6 inside `sdrr0`.

**Allowed:**
- DNS, but **only to pinned public resolvers** (`1.1.1.1`, `9.9.9.9`). Never to the router, which sits on the LAN.
- TCP and UDP to every other (public) address, so `npm ci`, `apt`, Docker Hub and similar keep working.

**Strict mode (`github-only`, planned for v2):** all container traffic goes through an egress proxy in the same Docker environment. The proxy allows only the domains GitHub's `/meta` endpoint lists for Actions, plus a per-rack list of package registries.

## Layer 1: the rack network rules (Linux, the same on every host) ✅

- An nftables table `inet sdrr` with a `forward` chain matching `iifname "sdrr0"`, placed before Docker's own rules (or in `DOCKER-USER`), drops the ranges above.
- An `input` chain drops anything from `sdrr0` addressed to the host or VM itself.
- The rack's Docker Engine has its own bridge, so these rules never touch the owner's other containers or traffic.
- The agent re-applies and checks the rules before every job.

## Cache mirrors (`sdrr-svc`)

The cache mirrors ([CACHING.md](CACHING.md)) sit on their own bridge, `sdrr-svc`:
- **Jobs → mirrors:** only the listed mirror ports.
- **Mirrors → jobs:** dropped.
- **Mirrors → internet:** only their fixed upstream hosts, with the full blocked-ranges list above still applied.

So a mirror can't be used as a proxy into the LAN, even if a job finds a bug in it.

## Layer 2: the host boundary (v1.1: macOS and Windows hosts)

| Host | How rack VM traffic is filtered | Confidence |
|------|---------------------------------|------------|
| macOS | The rack VM runs as user `_sdrr` with Lima's user-mode networking, so the VM's traffic leaves as sockets owned by `_sdrr`. A pf anchor (`com.saturdaydrive.sdrr`) blocks the same ranges `user _sdrr`. The fallback is pf on the vmnet bridge interface. | 🔶 |
| Windows (Hyper-V) | **Hyper-V port ACLs** on the rack VM's adapter (`Add-VMNetworkAdapterExtendedAcl`), enforced by the host's vSwitch, on an internal switch `sdrr` + `New-NetNat` | 🔶 |
| Windows Home | Depends on the hypervisor chosen in M2 | 🔶 |

## Fail closed

- Before **every** job, the agent re-checks layers 1 and 2 and runs a quick discovery self-test **inside a real job container**. If anything fails, it doesn't ask for a job and it reports the machine as `unhealthy`. The full list of checks is in [SANDBOX.md](SANDBOX.md#the-discovery-self-test).
- `sdrr isolate --test` runs the full test by hand. `sdrr enroll` runs it before registering the machine.

## Known gaps

- ⚠️ **Jobs that use Docker themselves** (`services:`, `container:`, `docker build`) are **not supported in v1**. Giving a job a Docker daemon safely needs a VM per job. If M2 picks the micro-VM runtime, this becomes possible in v1.1.

## What isolation does *not* cover

- **Outbound internet abuse.** A malicious job could still mine crypto or attack public hosts for the length of its timeout. Mitigations: job timeouts, rule 2 (only trusted private repos) and, later, per-machine egress rate limits.
- **A compromised host OS.** If the host itself is compromised, every rule can be changed. That's one reason rack machines should be spare machines whose OS still gets security updates (see [HARDWARE.md](HARDWARE.md)).
- **Physical access.**
- **Router-level attacks.** If the machine is on the main home network, it still shares the uplink. Layer 3 is the fix.
