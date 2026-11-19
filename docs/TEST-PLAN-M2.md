# M2 test plan: sandbox runtime and speed

> Status: **plan**. Nothing here has been run yet. Results go into [PERFORMANCE.md](PERFORMANCE.md) and the raw data into `bench/results/`.

## Goals

1. **Choose the job runtime:** gVisor or a micro-VM (Kata Containers). Plain runc is measured **as a reference only** and is never shipped.
2. **Prove isolation is the same under each runtime.** The full discovery self-test ([SANDBOX.md](SANDBOX.md#the-discovery-self-test)) must pass under every runtime we'd ship.
3. **Measure what each cache layer gains**: cold, mirrors warm, fully warm.
4. **Build a benchmark method that runs unchanged on any hardware.** We start on old machines, and we expect to move runners to powerful servers later. The same harness, workloads and result format must work on both, so the results can be compared and the lessons carry over.

Not in M2: the broker, JIT registration through GitHub, scale-set latency (that's M3), and macOS/Windows hosts.

## Machines

| Machine | Role | Notes |
|---------|------|-------|
| **s5**: Acer Swift SF514-51, i7-7500U (2 cores / 4 threads), 7.1 GiB RAM, Ubuntu 26.04, **Wi-Fi only** | Main old-machine (T1) test box | It currently runs live runners for appNow and deviceRack (as `ghrunner`, possibly moving to one user per repo). **Stop every `actions.runner.*` service during benchmark runs and restart them afterwards** (Nico runs the `sudo` steps on s5). Wi-Fi adds noise to anything network-bound; see Method. |
| A second T1 machine (ubun-v3, fm-00, or FM after its Ubuntu reinstall) | Checks results hold on different old hardware | Optional, but useful: preferably a desktop with Ethernet and a different CPU generation |
| A T2/T3 machine (any desktop with 16 GB+ and NVMe, or a rented bare-metal server for a day) | First data point for the server future | Optional in M2; **required before any move to servers** |

Hardware tiers are defined in [PERFORMANCE.md](PERFORMANCE.md#hardware-tiers).

## Step 0: record the machine's profile (every run)

Every result is tied to a **hardware profile** captured just before the run (`node bench/bench.ts profile`, which later becomes `sdrr doctor --profile`):

- **CPU:** model, cores/threads, x86-64 level (v2/v3), base/max clock, VT-x/AMD-V.
- **Memory and disk:** RAM, swap; disk model and type (NVMe / SATA SSD / HDD), file system, and a short `fio` baseline on the host (4k random read/write and sequential read/write, 30 s each).
- **Network:** link type (Wi-Fi / Ethernet) and speed, plus throughput to GitHub (download of a pinned `codeload.github.com` archive; upload test to be chosen).
- **Software:** kernel, Ubuntu version, Docker version, gVisor version, Kata version.
- **Power and heat:** on AC power, CPU governor, and temperature + throttling counters **during** the run. Old laptops throttle, and that must show in the data, not hide in it.

The profile gets a short id (a hash of the hardware fields), so results from the same machine group together across dates.

## The matrix

**Runtimes:**

| Id | Runtime | Notes |
|----|---------|-------|
| `runc` | Docker default (hardened flags) | **Reference only** |
| `gvisor` | `runsc`, default platform (systrap) and default file-system settings | |
| `gvisor-tuned` | `runsc` with its file-system speed options. Candidates: overlay backed by a host file instead of memory, `directfs` confirmed on | Exact flags chosen from gVisor's docs at test time 🔶 |
| `kata-qemu` | Kata Containers, QEMU hypervisor | Needs VT-x. Docker integration through the containerd shim 🔶 |
| `kata-clh` | Kata Containers, Cloud Hypervisor | Lighter VM, usually faster to start |
| `kata-fc` | Kata with Firecracker | **Optional.** Needs the devmapper snapshotter, more setup |

**Cache states:**

| Id | Description |
|----|-------------|
| `C0` cold | Mirrors empty, no build cache, DNS cache flushed, **host page cache dropped**. Runner images are always pre-pulled (that's the design), so image pull time is never part of a job. |
| `C1` mirrors warm | Package mirrors and DNS cache filled by an earlier run; no build cache |
| `C2` fully warm | C1 + build caches restored from local disk. The GitHub cache mirror doesn't exist yet, so C2 **simulates** it by restoring the same cache archive from a local file. Only the restore mechanism differs, and the result is labelled `C2-sim`. |

**Scratch space:** an SSD volume (the design) everywhere. On T2/T3 machines, also `tmpfs` as an extra variant, to know when RAM scratch is worth allowing ([PERFORMANCE.md](PERFORMANCE.md#tunables-by-tier)).

## Workloads

Each workload is a script run **inside** the job container exactly as a job would run it, with GitHub's runner and queue taken out, so we measure the sandbox and not GitHub. Each phase is timed separately.

| Id | Workload | Phases timed | Why |
|----|----------|--------------|-----|
| **W1** | nf-four `verify (linux)` job from its `.github/workflows/ci.yml` (pinned commit, same commands) | checkout (local clone of a bare mirror), `pnpm install --frozen-lockfile`, format + lint, typecheck, dashboard build, the `check:*` scripts, tests | The real pnpm/Turbo monorepo job. Hosted baseline: 523–758 s, median 687 s (5 `develop` runs on `ubuntu-latest`, 2026-11-18) |
| **W2** | ninja-forms JS build (`yarn build:all`) + Jest unit tests, as in its `action-nf-js-test` job (pinned commit) | install, build, tests | Webpack build and many small files. Hosted baseline: 198–241 s, median 202 s (5 `develop` runs on `ubuntu-latest-m`, 2026-11-18) |
| **W3** | Disk micro-benchmarks | local `git clone` of the ninja-forms mirror at its pinned commit, extracting W1's `node_modules` as a tarball, `fio` 4k random and 1 MB sequential **inside** the sandbox, deleting the tree | Isolates small-file disk overhead, gVisor's known weak spot |
| **W4** | ninja-forms PHP: `composer install`, `composer validate`, lint, PHPUnit with coverage, as in its `action-nf-php-test` job, **one PHP version (8.2)** | install, lint, tests | Saturday Drive is PHP-heavy. Hosted baseline for PHP 8.2: 505–652 s, median 614 s (5 `develop` runs on `ubuntu-latest-m`, 2026-11-18) |
| **W5** | Start-up | `docker run` → shell ready; → runner process idle (with a dummy config, no registration); stop → container and scratch removed | The warm-runner turnover time between jobs |
| **W6** | **Isolation self-test** | Pass/fail for every check | Must pass under every runtime we'd ship. Not a speed test |

Repo access: W1, W2 and W4 use private Saturday Drive repos (nf-four, ninja-forms) at the commits pinned in `bench/config.example.json`. They are cloned once into a local bare mirror on the test machine, which is Nico's own, so the code doesn't go anywhere new; jobs clone from that mirror read-only and never see credentials. The pinned commits are recorded in every result.

The hosted baselines above are whole-job wall times (including GitHub's setup steps) at `develop` HEAD, not at the pinned commits, so they're a rough yardstick, not a like-for-like comparison. The October 2026 s5 numbers in [PERFORMANCE.md](PERFORMANCE.md#findings-log) are appNow jobs and don't apply to these workloads.

## What to measure

For every run:
- **Wall-clock time** per phase and in total.
- CPU user/system time, from the container's cgroup.
- **Peak memory** of the sandbox, including runtime overhead (cgroup `memory.peak`, plus the VM's memory for Kata).
- Bytes read and written to disk (cgroup `io.stat`), and bytes downloaded (network).
- Idle RAM overhead of the runtime: one idle warm runner with nothing running.
- CPU temperature, throttle events, and link throughput during the run.
- Exit status and failures; failures are counted, never hidden.

## Method

- **Repeats:** 3 runs per (machine, runtime, cache state, workload). If the spread is over 10% of the median, run 5. Report the **median**, plus min and max.
- **Order:** randomized across runtimes, so time-of-day and heat effects don't line up with one runtime.
- **A quiet machine:** live runner services stopped, no desktop session if possible, on AC power, the same CPU governor every time.
- **Cold means cold:** for C0, mirrors and the DNS cache are wiped and the host page cache dropped. For C1/C2, the page cache is left alone, because a warm machine really is warm between jobs.
- **Wi-Fi noise (s5):** measure link throughput before each run, and keep network-bound phases (C0 downloads) separate from CPU and disk phases. Compare runtimes mainly on C1/C2, where the network barely matters. If possible, repeat the key W1/W2 cells over a USB Ethernet adapter.
- **Each runtime's job is only valid if W6 passes for it.**

## What the bench itself does on the machine and the LAN

The harness runs as root on the test machine, so it's worth knowing exactly what it touches:

- **Host-side controls for W6.** Before each self-test, the host itself tries TCP connections to the router, the host's own LAN IP, up to 5 live neighbours from its ARP table and any configured `lan_hosts`, on ports 22, 53, 80, 443, 139, 445, 8080, 5000 and 2375. This proves each target was reachable from outside the sandbox, so a blocked probe from inside counts as a real pass. It's a person-started run on their own network, not a scan, but it does touch other devices on the LAN.
- **Seeds carry data between jobs.** The C1/C2 caches and the W1 `node_modules` artifact are written by one cold run (under runc, after its W6 clears it) and read by later runs. That's how the bench simulates warm caches. The shipped rack never does this (rule C1): there, only GitHub-authorized cache entries cross jobs.
- **Fail closed everywhere.** Every `run`, `seed` and `selftest` re-runs W6 first, and a runtime whose W6 has any `fail` runs nothing else. A probe that can't run (no `ping`, no `tracepath`, an unreadable ARP table) is a fail. The nftables table is checked before every cell, including seed runs: a missing *or weakened* rule stops the run.
- **Job output is untrusted.** Nothing under a job's scratch is followed through symlinks, job-written JSON is reduced to known fields and numbers before it reaches a result file, and job text is stripped of terminal control sequences before it's printed.
- **Dev runs as a normal user** can't delete files the job wrote as uid 61000; the harness says so and prints the `sudo rm -rf` to run.
- **Committed results contain home-network detail** (router and neighbour IPs in W6 details, the hostname in the profile). Review a real session before committing it.

## Results format

One JSON file per run: `bench/results/<date>/<profile-id>/<runtime>/<cache>/<workload>-<n>.json`.

```json
{
  "schema": 1,
  "profile_id": "…", "profile": { "cpu": "…", "threads": 4, "ram_gib": 7.1, "disk": "sata-ssd", "net": "wifi", "…": "…" },
  "runtime": "gvisor", "runtime_version": "…", "runtime_flags": "…",
  "cache_state": "C1", "scratch": "ssd-volume",
  "workload": "W1", "workload_commit": "…", "run": 2,
  "phases": { "checkout_s": 0, "install_s": 0, "lint_s": 0, "typecheck_s": 0, "test_s": 0 },
  "total_s": 0, "cpu_user_s": 0, "cpu_sys_s": 0,
  "mem_peak_mib": 0, "disk_read_mib": 0, "disk_write_mib": 0, "net_in_mib": 0,
  "throttle_events": 0, "max_temp_c": 0, "link_mbps": 0,
  "status": "ok", "notes": ""
}
```

A small script turns these files into the summary tables in [PERFORMANCE.md](PERFORMANCE.md#findings-log). Raw files of real sessions are committed, so later runs on servers can be compared with the old-machine baseline. Development runs are not: run them with `--session dev-<name>`; `bench/.gitignore` ignores `results/dev-*/`, `results/wsl-dev/` and anything from the WSL dev box's profile.

## Decision rule

1. **Eligible:** the runtime passes W6 completely, and fits a T1 machine: **one job slot with peak sandbox memory ≤ 6 GiB on an 8 GB host** for W1 and W2.
2. **Speed bar:** on the **fully warm (C2-sim) W1 job**, an eligible runtime is within about **1.5× runc**. If none is, stop and revisit before M4: tune gVisor further, narrow which jobs go to the rack, or reconsider hardware.
3. **Choice:** among eligible runtimes, pick the best **C2 W1 + W2** median.
   - Tie-breakers: support for Docker-using jobs favors micro-VMs; lower idle RAM favors gVisor.
4. **Per-tier answer:** if T1 and T2/T3 machines prefer **different** runtimes (likely: micro-VMs gain most on big machines with spare RAM and fast virtualization), write that down. v1 ships **one** runtime. A second one is only added later if the measured gap justifies maintaining two, and both must pass the same W6.

## Deliverables

- `bench/` (TypeScript on Node 22.18+, which runs `.ts` directly, plus bash; no dependencies, no build): `bench.ts` (`profile`, `prepare`, `isolate`, `seed`, `run`, `selftest`, `summarize`), the in-container workload runner and self-test, the nftables rules, the benchmark image, and `setup/install-runtimes.sh` for the pinned runtimes.
- Raw results committed under `bench/results/`.
- [PERFORMANCE.md](PERFORMANCE.md): findings, a filled-in tunables table for T1, and the runtime decision with its numbers.
- ✅/🔶 markers updated in SANDBOX.md, NETWORK-ISOLATION.md and CACHING.md for whatever M2 actually tested.
