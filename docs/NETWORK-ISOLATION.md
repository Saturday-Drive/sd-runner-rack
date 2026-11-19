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
- DNS, but **only to the rack DNS cache** on `sdrr-svc`. That cache forwards **only to pinned, malware-filtering public resolvers**: Quad9 (`9.9.9.9`) and Cloudflare's malware-blocking resolver (`1.1.1.2`). Never to the router, which sits on the LAN.
  - Filtering resolvers refuse known malware and mining domains, much like the `/etc/hosts` blocklist GitHub's hosted runners use against crypto-mining and malicious hosts.
  - The cache keeps answers between jobs, so fresh containers don't repeat every lookup (see [CACHING.md](CACHING.md#dns-cache-)). Jobs can only query it; it validates DNSSEC where available, and never serves local or LAN names.
  - "Only to the rack DNS cache" covers UDP and TCP port 53 and DNS-over-TLS (853). **DNS-over-HTTPS** to a public resolver is ordinary HTTPS on 443, so `lan-deny` can't block it; it can't reach LAN names either way. `github-only` mode closes it.
- TCP and UDP to every other (public) address, so `npm ci`, `apt`, Docker Hub and similar keep working.

**Strict mode (`github-only`, planned for v2):** all container traffic goes through an egress proxy in the same Docker environment, which allows only the domains below plus the cache mirrors' upstreams. GitHub's self-hosted runner reference requires **outbound HTTPS on port 443** and at least **70 kbps** up and down. It lists these domains:

| Needed for | Domains |
|------------|---------|
| **Always** | `github.com`, `api.github.com`, `*.actions.githubusercontent.com` |
| Downloading actions | `codeload.github.com` |
| Logs, job summaries, artifacts, **caches** | `results-receiver.actions.githubusercontent.com`, `*.blob.core.windows.net` |
| Runner updates (not needed on the rack: images carry the runner) | `objects.githubusercontent.com`, `objects-origin.githubusercontent.com`, `github-releases.githubusercontent.com`, `github-registry-files.githubusercontent.com` |
| GitHub Packages / ghcr (only if a repo pulls public images or packages) | `*.pkg.github.com`, `pkg-containers.githubusercontent.com`, `ghcr.io` |
| Git LFS | `github-cloud.githubusercontent.com`, `github-cloud.s3.amazonaws.com` |
| Release assets | `release-assets.githubusercontent.com` |

GitHub notes that only these names are stable, and that the `CNAME` records behind them change over time. So the proxy must filter **by name** (TLS SNI or HTTP CONNECT host), never by resolved IP. Re-check this table against GitHub's reference at every runner image rebuild.

## Layer 1: the rack network rules (Linux, the same on every host) ✅

- An nftables table `inet sdrr` with a `forward` chain matching `iifname "sdrr0"`, placed before Docker's own rules (or in `DOCKER-USER`), drops the ranges above.
- An `input` chain drops anything from `sdrr0` addressed to the host or VM itself.
- The rack's Docker Engine has its own bridge, so these rules never touch the owner's other containers or traffic.
- The agent re-applies and checks the rules before every job.

## Cache mirrors (`sdrr-svc`)

The cache mirrors ([CACHING.md](CACHING.md)) sit on their own bridge, `sdrr-svc`:
- **Jobs → mirrors:** only the listed mirror ports, plus port 53 on the rack DNS cache.
- **Mirrors → jobs:** dropped.
- **Mirrors → internet:** only their fixed upstream hosts, with the full blocked-ranges list above still applied.
- **Mirrors' own DNS:** every mirror resolves through the rack DNS cache (`--dns`), never Docker's default, which forwards to the host's resolvers (usually the LAN router). The DNS cache itself forwards to fixed IPs over TLS and resolves nothing else.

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

- ⚠️ **Hairpin NAT through the home router.** The home's own public IP is a public address, so `lan-deny` allows it. A router with NAT loopback could then pass a job's connection to that IP on to a port-forwarded LAN service or to its own admin page. Not yet blocked or tested. Planned fix: record the public IP at enrollment (and when it changes), block it for `sdrr0`, and add a self-test probe.
- ⚠️ **Jobs that use Docker themselves** (`services:`, `container:`, `docker build`) are **not supported in v1**. Giving a job a Docker daemon safely needs a VM per job. If M2 picks the micro-VM runtime, this becomes possible in v1.1.

## What isolation does *not* cover

- **Outbound internet abuse.** A malicious job could still mine crypto or attack public hosts for the length of its timeout. Mitigations: job timeouts, rule 2 (only trusted private repos) and, later, per-machine egress rate limits.
- **A compromised host OS.** If the host itself is compromised, every rule can be changed. That's one reason rack machines should be spare machines whose OS still gets security updates (see [HARDWARE.md](HARDWARE.md)).
- **Physical access.**
- **Router-level attacks.** If the machine is on the main home network, it still shares the uplink. Layer 3 is the fix.
