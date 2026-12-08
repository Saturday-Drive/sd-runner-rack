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
| `169.254.0.0/16` | Link-local, including cloud metadata `169.254.169.254` (for [VPS hosts](HARDWARE.md#vps-hosts-designed-not-built), each provider's metadata address and private ranges are checked against this list before the first approval) |
| `127.0.0.0/8`, plus the `sdrr0` gateway and host addresses | The host's own services |
| `224.0.0.0/4`, `255.255.255.255/32` | Multicast (mDNS, SSDP) and broadcast, which are how devices get discovered |
| `0.0.0.0/8`, `192.0.0.0/24`, `198.18.0.0/15`, `240.0.0.0/4` | Reserved or special-purpose ranges |

**Also dropped:**
- Container-to-container traffic: the `bridge sdrr` table drops frames between two ports of the same bridge, and the `inet sdrr` forward chain drops routed traffic between two jobs. The two rack bridges are created with Docker's `enable_icc=false` too, but it is **not** an enforcement layer here: the rack engine runs with `iptables: false`, so Docker installs no rules for it (and dockerd refuses a daemon-wide `icc: false` without iptables, so the engine doesn't set one).
- Traffic **from** LAN addresses **to** containers, so ICMP errors from the home router can't reveal it through `traceroute`.
- All IPv6 inside `sdrr0`.
- **Forwarding for anything that isn't rack traffic, when enroll turned forwarding on.** The rack's NAT needs `net.ipv4.ip_forward=1`. If it was `0` before, `sdrr enroll` turns it on and records the old value in the install manifest. The forward chain's first rule then drops every forwarded packet that neither enters nor leaves an sdrr bridge, so the host doesn't become a router for the LAN. Replies to job and mirror traffic still pass, because they leave through a bridge. If forwarding was **already on** (the owner's own Docker, VMs or a Tailscale subnet router), the rule is left out **only while another firewall still drops forwarded traffic by default**: some other nftables base chain on the IPv4 forward hook (family `ip` or `inet`, e.g. iptables-nft's `ip filter FORWARD`, which a running Docker sets to `policy drop`) read from `nft -j list chains`. This is re-decided at **every** agent preflight, by enroll's nft step and by `sdrr isolate --test`, with the same code (`packages/agent/src/forward.ts`). So if the owner uninstalls Docker after enroll, `/etc/sysctl.d/90-sdrr.conf` still turns forwarding on at boot, but the next preflight puts the drop back and the host doesn't become an open router. The verifier requires exactly what that decision says, both ways: a table without the rule when it should have it is refused, and so is a table with it when it shouldn't. An unreadable manifest, `nft -j list chains` failing or printing something unparseable, a recorded value other than `1`, or no other drop policy: the rule is in (fail closed). Two limits: the check looks at the other chain's **policy**, not its rules (rules there may still accept some forwarding: that is the owner's firewall as it was before enroll), and iptables-legacy chains are invisible to nft, so on such a host the rule is always in. Between boot and the agent's first preflight the boot-time rules are the ones the last preflight wrote. `sdrr remove` puts the old `ip_forward` value back. Tested with real packets in a namespace both ways (`lan_to_internet` blocked with the rule, open without it, every rack probe the same); 🔶 on s5.

**Allowed:**
- DNS, but **only to the rack DNS cache** on `sdrr-svc`. That cache forwards **only to pinned, malware-filtering public resolvers**: Quad9 (`9.9.9.9`) and Cloudflare's malware-blocking resolver (`1.1.1.2`). Never to the router, which sits on the LAN.
  - Filtering resolvers refuse known malware and mining domains, much like the `/etc/hosts` blocklist GitHub's hosted runners use against crypto-mining and malicious hosts.
  - The cache keeps answers between jobs, so fresh containers don't repeat every lookup (see [CACHING.md](CACHING.md#dns-cache-)). Jobs can only query it; it validates DNSSEC where available, and never serves local or LAN names.
  - "Only to the rack DNS cache" covers UDP and TCP port 53 and DNS-over-TLS (853). **DNS-over-HTTPS** to a public resolver is ordinary HTTPS on 443, so `lan-deny` can't block it; it can't reach LAN names either way. `github-only` mode closes it.
- Any protocol (TCP, UDP, ICMP, ...) to every other (public) address, so `npm ci`, `apt`, Docker Hub and similar keep working. The rules filter by destination, not by protocol, apart from the DNS ports above.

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

- An nftables table `inet sdrr`. Its `forward` chain (priority `filter - 10`, before any other filter) drops the ranges above for `sdrr0`, the mirror rules below for `sdrr-svc`, and, unless the owner already forwarded **and** another firewall still drops forwarding by default (decided at every preflight), every forwarded packet that touches neither bridge. Every filter rule is a `drop`; nothing in the chain is an `accept` that could skip the drops.
- **Address-only drops come before the port-based exceptions** (issue #40 S4). The exceptions (a listed mirror port, the DNS cache's port 53) read the L4 header (`th dport` / `th sport`). A packet too short to have one doesn't match such a rule at all and would fall through to the chain's `policy accept`; only a raw socket can send one, so realistically only root inside a micro-VM guest. So, in both directions on `sdrr0`, two rules that need no L4 header go first: any blocked address that isn't a service address (set `svc_ips`: the DNS cache and the active mirrors) is dropped, and a service address gets nothing but TCP and UDP. What's left for a short packet is a TCP or UDP packet to a listed service address, which that service's own kernel discards. The generated table loads and verifies in a real kernel (namespace test) and the packet probes are unchanged; a short-header packet itself isn't sent by any test (no raw-socket tool without Python or C), 🔶 for that part.
- Its `input` chain drops anything from `sdrr0` **or** `sdrr-svc` addressed to the host or VM itself.
- Its `postrouting` chain masquerades both bridges' egress. The rack engine runs with Docker's iptables management off (`iptables: false`, as Docker documents for a second daemon), so NAT is ours too.
- A second table, `bridge sdrr`, drops frames switched between two ports of the same bridge (job to job, mirror to mirror, ARP included), whatever `br_netfilter` does. It needs the kernel's nftables bridge family (`CONFIG_NF_TABLES_BRIDGE`): a module on Ubuntu's generic kernels, missing from WSL2's. Both tables load in one atomic transaction: without the bridge family neither loads, and the agent takes no jobs.
- The agent checks that the loaded tables are **exactly** the generated ones: every set's elements, every chain's statements in order, and no extra chain, set, map or table flag (an added `nat prerouting` chain with a `dnat` is refused).
- The rack's Docker Engine has its own bridge, so these rules never touch the owner's other containers or traffic.
- The agent re-applies and checks the rules before every job, and re-checks them every 15 seconds while jobs run. If they're gone or changed, it stops every job container at once and takes no job until they verify again.

## Cache mirrors (`sdrr-svc`)

The cache mirrors ([CACHING.md](CACHING.md)) sit on their own bridge, `sdrr-svc`:
- **Jobs → mirrors:** only the listed mirror ports, plus port 53 on the rack DNS cache.
- **Mirrors → jobs:** dropped.
- **Mirrors → internet:** any public address, with the full blocked-ranges list above still applied. "Only their fixed upstream hosts" is enforced by **each mirror's own config** (its upstreams are pinned there), not by nftables: upstream CDNs don't have stable IP addresses. Filtering by name needs the egress proxy (`github-only`).
- **Mirrors → other mirrors:** dropped, the DNS cache included. Mirrors resolve names through the pinned public resolvers directly.
- **Mirrors' own DNS:** every mirror except the DNS cache resolves through the pinned public resolvers (`--dns 9.9.9.9 --dns 1.1.1.2`), never Docker's default, which forwards to the host's resolvers (usually the LAN router). Plain DNS to them crosses the home router, but every mirror upstream is HTTPS with certificate checks, so a forged answer can only make a fetch fail, and a private answer is dropped by the blocked ranges. The DNS cache forwards to the same resolvers over TLS.

- **The GitHub cache mirror** (off by default; pinned 2026-12-08) adds its own layer in code: it listens only on its `sdrr-svc` address, answers only clients in the job subnet, and fetches only from GitHub's results host and storage domain over https, never following a redirect ([CACHING.md](CACHING.md#4-github-cache-mirror-authorization-stays-with-github-)).

- **Mirrors start only after the rules verify.** Mirror containers have no Docker restart policy (`--restart no`), so the rack engine never starts one at boot before the agent's first preflight has loaded and checked these rules. The agent's preflight starts them, after the rules and the engine check out. Their `docker run` arguments go through an allowlist (`mirrorArgsProblems` in `packages/mirrors/src/container.ts`) before every start (issue #40 S5).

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

- 🔶 **Hairpin NAT through the home router.** The home's own public IP is a public address, so `lan-deny` alone allows it. A router with NAT loopback could then pass a job's connection to that IP on to a port-forwarded LAN service or to its own admin page. The addresses in `network.wan4` (agent.json) are now dropped for both bridges, and the self-test probes each one (`tcp:wan4:<ip>`, with a host control through the router). Tested with real packets in a namespace; 🔶 until tested on s5.
  - ⚠️ Still a gap: `wan4` is filled **by hand**. Enroll doesn't record the public IP, and the agent doesn't follow a changed one, because finding it needs a lookup on a third-party service, which v1 doesn't do. An empty or stale `wan4` leaves the hole open.
- 🔶 **Docker's embedded DNS on `sdrr0`.** On a user-defined bridge, Docker's embedded DNS (`127.0.0.11`) answers container names, so a job might resolve its siblings' names and addresses (traffic to them is still dropped). The self-test now tries to resolve its own container name and every live job's (`dns_container_name:*`), and any answer fails the machine. Whether gVisor or Kata containers reach the embedded DNS at all is checked on s5 (manual checklist).
- 🔶 **The owner's own forwarding.** If `ip_forward` was already on before enroll **and** another firewall's forward chain still has `policy drop` (a running system Docker), the foreign-forward drop is left out, so an owner's system Docker containers, VMs (libvirt) or a Tailscale/WireGuard subnet router keep forwarding. Without such a policy (Docker uninstalled, firewalld off, iptables-legacy) the drop is in, and forwarding that isn't rack traffic is dropped. The rack rules for `sdrr0` and `sdrr-svc` are the same either way. ⚠️ If forwarding was **off** and the owner turns it on **after** enroll (installs Docker later, say), the drop is already in and their forwarding is dropped. Re-enrolling doesn't change that, because the manifest keeps the first value. To fix it: `sudo sdrr remove`, then enroll again. Rack machines are meant to be spare machines. Checked on s5 in [manual checklist step 9.3](MANUAL-CHECKLIST.md#93-the-rack-engine-beside-the-system-docker-and-the-forward-drop).
- ⚠️ **ICMP errors from private addresses never reach a job** (not new). "Fragmentation needed" from the home router (a LAN address) or from a mirror is dropped on the way back, like every packet from a blocked source. Behind a PPPoE router without MSS clamping this could be a path-MTU black hole (large transfers stall). Check on s5 if a job's downloads hang.
- ⚠️ **A host that already runs Docker gives jobs no egress** (issue #40 S3, design, before M6). A running system Docker sets iptables-nft's `ip filter FORWARD` chain to `policy drop` and accepts only its own bridges there. The rack's `inet sdrr` forward chain only ever drops, and in nftables an accept in one base chain doesn't stop another base chain on the same hook from dropping. So every job packet that leaves `sdrr0` for the internet is dropped by Docker's chain: `github_reachable` fails in the self-test, the agent takes no job, and the machine stays `unhealthy`. **It fails safe** (nothing leaks, and the owner's own setup is untouched), **but the machine is unusable** for the rack while that Docker runs. M6 must decide one of: (1) refuse such hosts in `sdrr doctor` and enroll with a clear message (rack machines are meant to be spare); (2) add a narrow accept for `sdrr0`/`sdrr-svc` egress to the owner's `DOCKER-USER` chain, which changes the owner's firewall and needs its own undo in `sdrr remove`; or (3) move the rack's bridges out of the host's forward path (their own network namespace or VM, as v1.1 does on macOS and Windows). Until then: [manual checklist step 9.3](MANUAL-CHECKLIST.md#93-the-rack-engine-beside-the-system-docker-and-the-forward-drop) records what s5 does.
- ⚠️ **Jobs that use Docker themselves** (`services:`, `container:`, `docker build`) are **not supported in v1**. Giving a job a Docker daemon safely needs a VM per job. If M2 picks the micro-VM runtime, this becomes possible in v1.1.

## What isolation does *not* cover

- **Outbound internet abuse.** A malicious job could still mine crypto or attack public hosts for the length of its timeout. Mitigations: job timeouts, rule 2 (only trusted private repos) and, later, per-machine egress rate limits.
- **A compromised host OS.** If the host itself is compromised, every rule can be changed. That's one reason rack machines should be spare machines whose OS still gets security updates (see [HARDWARE.md](HARDWARE.md)).
- **Physical access.**
- **Router-level attacks.** If the machine is on the main home network, it still shares the uplink. Layer 3 is the fix.
