# Performance knowledge base

**Purpose:** keep what we learn about runner speed in one place, organized by hardware tier, so it survives the move from old home machines to powerful servers.

**The safety rules are the same on every tier.** Isolation, ephemeral runners and caching rules C1–C9 never get loosened for speed. Only tunables change.

Every claim in this doc is either **measured** (with a link to raw results in `bench/results/`) or marked **expected** (a hypothesis to measure). The method is in [TEST-PLAN-M2.md](TEST-PLAN-M2.md) and is reused unchanged on every new kind of machine.

## Hardware tiers

| Tier | Typical machine | CPU | RAM | Disk | Network | Where |
|------|-----------------|-----|-----|------|---------|-------|
| **T1** old machine | Spare laptop or desktop, 2012–2019 | 2–4 threads | 4–8 GB (3–4 GiB: a [low-memory machine](HARDWARE.md#low-memory-machines), `sd-rack-small` only) | SATA SSD (HDD discouraged) | Wi-Fi or 1 GbE, home uplink | Teammates' homes |
| **T2** strong desktop | Recent desktop or workstation | 8–16 threads | 16–64 GB | NVMe | 1 GbE, home or office uplink | Homes or office |
| **T3** server | Rack or tower server, bare-metal rental | 32+ threads | 64 GB+ | NVMe (RAID) | 1–10 GbE, datacenter or office uplink | Office closet or datacenter |

## Tunables by tier

Everything not marked "measured" is an expectation to verify.

| Tunable | T1 | T2 | T3 | Why it changes |
|---------|----|----|----|----------------|
| Job slots per machine | 1 | 2–4 | `min(threads ÷ 4, (RAM − 8 GB) ÷ peak job RAM)` | RAM and cores; leave room for mirrors and the OS |
| Runtime | M2 decides | Same as T1 unless measured otherwise | **Expected: micro-VM** (VT-x everywhere, spare RAM, enables Docker jobs) | VM overhead matters less with more RAM |
| Job scratch | SSD volume | SSD/NVMe volume | NVMe volume, or **tmpfs if RAM ≥ 4× peak job size** | tmpfs is just as safe (fresh each job); it's only a RAM question |
| CPU/memory limit per job | Machine minus ~1.5 GB (OS + mirrors) | Machine ÷ slots, minus a reserve | Same, with fixed job sizes (for example 4 CPU / 16 GB) | Predictable job times |
| Package mirrors | One per machine | One per machine | One per server, shared by its slots | Fewer cold misses |
| GitHub cache mirror | One per machine | One per machine | One per server; per site, if the site's network belongs to the rack (see below) | Hit rate |
| DNS cache | One per machine | One per machine | One per server | — |
| Image flavors pre-pulled | All in use | All | All | Disk space only |
| Warm runners | 1 per slot (broker option A) | 1 per slot | A pool driven by queued jobs: **broker option B (scale set)** fits best at this size | Demand awareness matters with many slots |
| Cache uploads | `main` only | `main` only | `main` only (a fast uplink makes uploads cheaper, but poisoning rules don't change) | Upload speed |
| Network | Wi-Fi tolerated, wired recommended | Wired | Wired, 1–10 GbE | Flaky Wi-Fi drops runners |
| Machine sleep and wake | Always on | Always on, or Wake-on-LAN | Always on | — |

## What changes when runners move to servers

The move should only change tunables, not rules. Points to review at that time:

- **A real VLAN becomes possible.** In an office or datacenter, the rack can get its own network segment, unlike teammates' homes. Host-side LAN blocking stays (defense in depth); the VLAN becomes layer 3 for real.
- **Shared mirrors across servers.** Rule C4 says mirrors and jobs can't reach the LAN, because in a home the LAN belongs to someone else. On a network that belongs **only** to the rack, one shared mirror per site would raise cache hit rates. That's a **design change that needs a security review**, not a tunable: the mirror host becomes reachable from jobs, so it has to be hardened like the broker.
- **Kubernetes/ARC** becomes reasonable on a cluster of servers on one controlled network ([ARCHITECTURE.md](ARCHITECTURE.md#why-not-kubernetes)). Re-evaluate it against the agent + broker model then.
- **Physical trust.** Servers in a datacenter aren't in anyone's home. Machine approval stays; host-owner trust becomes datacenter trust.
- **Re-run the M2 test plan on the new hardware** before switching, and compare against the T1 baseline from the committed results.

## Principles that don't depend on hardware

1. Measure before tuning; every tuning change cites results.
2. Every runtime or tunable change passes the full discovery self-test (W6).
3. Compare runtimes on warm cache states. Cold runs mostly measure the internet connection.
4. Record throttling and network speed with every result, so slow runs can be explained.
5. Keep the raw results. Old-machine numbers are the baseline every future machine is compared with.

## Findings log

| Date | Profile (tier) | Question | Result | Raw data |
|------|----------------|----------|--------|----------|
| 2026-10-26 | s5 (T1), bare-metal runner (not sandboxed, before this project) | appNow "Lint, Test & Typecheck" vs hosted | 302–474 s on s5 vs ≈ 393 s hosted | appNow Actions history (Oct 2026), not in `bench/` |
| 2026-10-26 | s5 (T1), bare-metal runner | Gradle cache seed, warm vs cold | ≈ 17–18 min warm vs ≈ 40 min cold | appNow Actions history |
| — | — | M2 runtime decision | *pending* | `bench/results/…` |
