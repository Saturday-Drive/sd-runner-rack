# Network isolation

**Goal:** a job running on the rack can reach GitHub and the public internet, and nothing on the network where the machine sits: not the router, not the printer, not the NAS, not other laptops, not the host's own services.

**Only `sdrr scan`, run by a person, ever looks at the local network.** Jobs cannot, because the firewall rules below block them, not because they've agreed not to.

## A real VLAN vs. what the engine can do

A VLAN (802.1Q) is set up on the **router and switch**, not on a computer. Most home routers can't do it, and `sdrr` has no business reconfiguring a teammate's router. So the isolation is built in two layers:

| Layer | Who sets it up | Required? |
|-------|----------------|-----------|
| **Host-enforced virtual network.** Each machine puts jobs in a sandbox whose traffic is filtered by the host firewall: LAN destinations are dropped, and internet traffic is allowed (later: GitHub only). | `sdrr enroll`, automatically | **Yes.** The agent won't run jobs without it. |
| **Router-level separation.** The machine joins a guest Wi-Fi or a real VLAN that is cut off from the rest of the home. | The machine's owner, following `sdrr doctor` guidance | Recommended, optional |

The first layer gives each job its own small virtual network with only an internet exit. That's the same effect as a VLAN dedicated to GitHub traffic, enforced on each host instead of on the router.

## The policy (`lan-deny`, the default)

These rules apply to traffic from the **job sandbox**: the container on Linux, or the VM on macOS and Windows (see [SANDBOX.md](SANDBOX.md)). The host's own traffic and the owner's own processes are not affected.

**Blocked destinations (IPv4):**

| Range | Why |
|-------|-----|
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | Private LANs (RFC 1918) |
| `100.64.0.0/10` | Carrier-grade NAT, and also Tailscale/VPN overlay addresses |
| `169.254.0.0/16` | Link-local, including cloud metadata `169.254.169.254` |
| `127.0.0.0/8` (container to host) | Services the host only exposes on loopback |
| `224.0.0.0/4`, `255.255.255.255/32` | Multicast (mDNS, SSDP) and broadcast, which are how devices get discovered |
| `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4` | Reserved or special-purpose ranges |

**Blocked destinations (IPv6):** `fc00::/7` (ULA), `fe80::/10` (link-local), `ff00::/8` (multicast), `::1`. If a host's IPv6 setup can't be filtered reliably, IPv6 is turned off for the sandbox entirely.

**Allowed:**
- DNS, but **only to pinned public resolvers** (`1.1.1.1`, `9.9.9.9`, and their IPv6 equivalents). Never to the router, which sits on the LAN.
- TCP and UDP to every other (public) address, so `npm ci`, `apt`, Docker Hub and similar keep working.

**Strict mode (`github-only`, planned for v2):** all sandbox traffic goes through a small egress proxy on the host. The proxy allows only the domains GitHub's `/meta` endpoint lists for Actions, plus a per-rack list of package registries. Filtering by IP alone isn't practical, because Actions storage uses wide Azure address ranges.

## Fail closed

- Before **every** job, the agent re-checks that the rules are in place and runs a quick self-test **as the sandbox identity**. If either fails, it doesn't ask for a job and it reports the machine as `unhealthy`.
- The self-test runs **inside a real sandbox** and checks both reachability and discovery: no LAN connections, no mDNS/SSDP replies, no private hops in `traceroute`, no host interfaces or processes visible, and GitHub reachable. The full list is in [SANDBOX.md](SANDBOX.md#the-discovery-self-test).
- `sdrr isolate --test` runs the full test by hand. `sdrr enroll` runs it before registering the machine.

## Per-OS implementation

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike before v1 · ⚠️ known gap.

Every job runs in a sandbox with **its own network stack**: a network-namespaced container on Linux, a VM on macOS and Windows. The job never shares the host's interfaces, ARP table, Wi-Fi or system discovery services, so it can't discover them. The full design is in [SANDBOX.md](SANDBOX.md). Filtering happens on the host side of the sandbox's virtual network:

| Host | Sandbox network | Where filtering happens | Confidence |
|------|-----------------|-------------------------|------------|
| Ubuntu | Bridge `sdrr0` | nftables / `DOCKER-USER` chain, plus INPUT rules for traffic to the host | ✅ |
| macOS | vmnet NAT bridge, or a user-space network stack in the agent | pf rules on the bridge interface, or the agent's own NAT refusing LAN destinations | 🔶 |
| Windows 11 Pro | Internal vSwitch `sdrr` + `New-NetNat` | Hyper-V port ACLs on the VM's adapter (`Add-VMNetworkAdapterExtendedAcl`) | 🔶 |

On top of the blocked destinations above, the host also:
- drops traffic from the sandbox to the host itself, and between sandboxes;
- drops traffic **from** LAN addresses **to** the sandbox, so ICMP errors from the home router can't reveal it through `traceroute`;
- turns IPv6 off inside the sandbox network.

- ⚠️ **Linux jobs that need Docker themselves** (service containers, `container:` jobs, `docker build`) are **not supported in v1**. They need a Linux VM per job, which is v2.
- The agent also checks that the host firewall or ACLs are in place and that no Group Policy or OS update has removed them. Failing that check fails closed, like everything else here.

## What isolation does *not* cover

- **Outbound internet abuse.** A malicious job could still mine crypto or attack public hosts for the length of its timeout. Mitigations: job timeouts, rule 2 (only trusted private repos) and, later, per-machine egress rate limits.
- **A compromised host OS.** If the machine itself is compromised, the firewall can be changed. That's one reason rack machines should be spare machines, not anyone's daily laptop.
- **Physical access, and the owner's other user accounts.**
- **Router-level attacks.** If the machine is on the main home network, a job still shares the uplink. A guest network or VLAN (layer 2 of the table above) is the fix.
