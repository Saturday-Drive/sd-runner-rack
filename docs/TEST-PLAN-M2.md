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
| **s5**: Acer Swift SF514-51, i7-7500U (2 cores / 4 threads), 7.1 GiB RAM, Ubuntu 26.04, **Wi-Fi only** | Main old-machine (T1) test box | It currently runs live runners for appNow and deviceRack (as `ghrunner`). **Stop those services during benchmark runs and restart them afterwards** (Nico runs the `sudo` steps on s5). Wi-Fi adds noise to anything network-bound; see Method. |
| A second T1 machine (ubun-v3, fm-00, or FM after its Ubuntu reinstall) | Checks results hold on different old hardware | Optional, but useful: preferably a desktop with Ethernet and a different CPU generation |
| A T2/T3 machine (any desktop with 16 GB+ and NVMe, or a rented bare-metal server for a day) | First data point for the server future | Optional in M2; **required before any move to servers** |

Hardware tiers are defined in [PERFORMANCE.md](PERFORMANCE.md#hardware-tiers).

## Step 0: record the machine's profile (every run)

Every result is tied to a **hardware profile** captured just before the run (`bench/profile.sh`, which later becomes `sdrr doctor --profile`):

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
| **W1** | appNow "Lint, Test & Typecheck" (pinned commit, same commands as its `ci.yml`) | checkout (local clone of a bare mirror), `npm ci`, lint, typecheck, tests | The real JS job. Baselines: hosted ≈ 393 s; s5 bare-metal runner 302–474 s (Oct 2026) |
| **W2** | appNow Gradle build (the cache-seed tasks, or a smaller agreed subset if a full run is over 45 min) | dependency resolution, compile, tests | Heavy JVM and disk work. On s5 bare metal: about 17–18 min warm vs 40 min cold |
| **W3** | Disk micro-benchmarks | `git clone` of a pinned large public repo, extracting a 1 GB `node_modules` tarball, `fio` 4k random and sequential **inside** the sandbox | Isolates small-file disk overhead, gVisor's known weak spot |
| **W4** | PHP: `composer install` + PHPUnit on a pinned repo | install, tests | Saturday Drive is PHP-heavy. Use a volunteered Saturday Drive repo, or a pinned public PHP project until then |
| **W5** | Start-up | `docker run` → shell ready; → runner process idle (with a dummy config, no registration); stop → container and scratch removed | The warm-runner turnover time between jobs |
| **W6** | **Isolation self-test** | Pass/fail for every check | Must pass under every runtime we'd ship. Not a speed test |

Repo access: W1/W2 use appNow (a private repo owned by Nico) on Nico's own machine, so the code doesn't go anywhere new. The pinned commits are recorded in the results.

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

A small script turns these files into the summary tables in [PERFORMANCE.md](PERFORMANCE.md#findings-log). Raw files are committed, so later runs on servers can be compared with the old-machine baseline.

## Decision rule

1. **Eligible:** the runtime passes W6 completely, and fits a T1 machine: **one job slot with peak sandbox memory ≤ 6 GiB on an 8 GB host** for W1 and W2.
2. **Speed bar:** on the **fully warm (C2-sim) W1 job**, an eligible runtime is within about **1.5× runc**. If none is, stop and revisit before M4: tune gVisor further, narrow which jobs go to the rack, or reconsider hardware.
3. **Choice:** among eligible runtimes, pick the best **C2 W1 + W2** median.
   - Tie-breakers: support for Docker-using jobs favors micro-VMs; lower idle RAM favors gVisor.
4. **Per-tier answer:** if T1 and T2/T3 machines prefer **different** runtimes (likely: micro-VMs gain most on big machines with spare RAM and fast virtualization), write that down. v1 ships **one** runtime. A second one is only added later if the measured gap justifies maintaining two, and both must pass the same W6.

## Deliverables

- `bench/`: `profile.sh`, the workload scripts, a runner script for the matrix, and the summary script.
- Raw results committed under `bench/results/`.
- [PERFORMANCE.md](PERFORMANCE.md): findings, a filled-in tunables table for T1, and the runtime decision with its numbers.
- ✅/🔶 markers updated in SANDBOX.md, NETWORK-ISOLATION.md and CACHING.md for whatever M2 actually tested.
