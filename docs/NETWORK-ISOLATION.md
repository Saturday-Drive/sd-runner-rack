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

These rules apply to traffic from the **job sandbox identity**: the container on Linux, or the runner user on macOS and Windows. The host's own traffic and the owner's own processes are not affected.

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
- The self-test must see:
  - **These fail:** a TCP connection to the default gateway, a TCP connection to another LAN address it noted at enroll time, and `169.254.169.254:80`.
  - **This succeeds:** `https://api.github.com`.
- `sdrr isolate --test` runs the full test by hand. `sdrr enroll` runs it before registering the machine.

## Per-OS implementation

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike before v1 · ⚠️ known gap.

### Linux (Ubuntu)

- **Sandbox:** a fresh container for each job, built from the rack's runner image and destroyed afterwards. It has no `--privileged`, all capabilities dropped (`--cap-drop ALL`), `no-new-privileges`, a non-root user, CPU and memory limits, and no host mounts. **The Docker socket is never passed in.** ✅
- **Network:** the containers attach to a dedicated bridge, `sdrr0`. The rules are installed in the `DOCKER-USER` chain (Docker's documented hook for user filtering), match only the `sdrr0` interface, and drop the ranges above. A matching INPUT rule drops sandbox traffic addressed to the host itself. ✅
- **DNS:** containers start with `--dns 1.1.1.1 --dns 9.9.9.9`. ✅
- ⚠️ **Jobs that need Docker themselves** (service containers, `container:` jobs, `docker build`) are **not supported in v1**. Running them safely needs Docker-in-Docker with sysbox, or a VM per job, which is v2.

### macOS

- **Sandbox:** a hidden standard (non-admin) user, `_sdrr`, created by `sdrr enroll`. Jobs run natively, because that's the point of a Mac runner. Between jobs, the agent (a root LaunchDaemon) kills every `_sdrr` process and resets that user's home and temp directories from a clean template. ✅
- **Network:** a pf anchor, `com.saturdaydrive.sdrr`, is loaded at boot by a LaunchDaemon. Its rules use pf's `user` match, for example `block drop out quick proto { tcp udp } to <sdrr_lan> user _sdrr`. 🔶 The `user` match is a documented pf feature, but it must be tested on current macOS, including surviving OS updates. The agent re-checks before every job anyway.
- ⚠️ pf's `user` match only applies to TCP and UDP. Unprivileged ICMP (`ping`) to LAN hosts is **not** blocked by it, so a job could ping-sweep the LAN to learn which hosts exist, though it still can't connect to them.
- ⚠️ DNS and Bonjour lookups go through `mDNSResponder`, a system service, so a job can **see** the names Bonjour advertises on the LAN without sending packets itself. It still can't connect to them.
- **v2:** a VM per job on Apple Silicon (for example Tart or Apple's Virtualization.framework) closes both gaps.

### Windows

- **Sandbox:** a dedicated local standard user, `sdrr-runner`. The runner service runs as that user. Between jobs, the agent (a SYSTEM service) kills the user's processes and deletes its work directories and temp folders. ✅
- **Network:** outbound **block** rules in Windows Defender Firewall for the ranges above, scoped to that user's SID with `New-NetFirewallRule -Direction Outbound -Action Block -RemoteAddress <ranges> -LocalUser "D:(A;;CC;;;<SID>)"`. 🔶 Filtering by user is supported by the underlying Windows Filtering Platform, but it must be confirmed for outbound non-IPsec traffic in a spike. The fallback is a small WFP filter installed by the agent.
- The agent also checks that the firewall is **enabled on every profile**, and that no Group Policy setting disables local rules.
- **v2:** Hyper-V or Windows Sandbox per job, on Pro editions.

## What isolation does *not* cover

- **Outbound internet abuse.** A malicious job could still mine crypto or attack public hosts for the length of its timeout. Mitigations: job timeouts, rule 2 (only trusted private repos) and, later, per-machine egress rate limits.
- **A compromised host OS.** If the machine itself is compromised, the firewall can be changed. That's one reason rack machines should be spare machines, not anyone's daily laptop.
- **Physical access, and the owner's other user accounts.**
- **Router-level attacks.** If the machine is on the main home network, a job still shares the uplink. A guest network or VLAN (layer 2 of the table above) is the fix.
