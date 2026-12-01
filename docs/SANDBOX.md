# Sandbox: where jobs run and what they can see

**Goal:** a job knows only its own sandbox. It can't find, list or reach anything outside it: not the host's processes, files, users or hardware details beyond CPU/RAM, not the host's network interfaces, Wi-Fi, ARP table or LAN neighbours, and not other jobs.

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike (M2) · ⚠️ known gap.

## v1 in one sentence

**v1 hosts are Ubuntu machines. Every job is a fresh Linux container run by the rack's own Docker Engine under a stronger-than-default runtime (gVisor or a micro-VM), never plain runc.**

macOS and Windows hosts come in v1.1, using the rack VM design at the end of this doc. Their jobs are still Linux containers.

## Why not a user account, Docker Desktop or Kubernetes

- **A user account** on the real OS can still list host processes, read the ARP table and interfaces, see the Wi-Fi name, browse Bonjour and ping-sweep the LAN. It isn't a sandbox.
- **Docker Desktop** (the owner's own install) shares its VM with the owner's containers. It exposes `host.docker.internal`, which reaches the host's own services, and its traffic leaves through a host process that host firewalls can't single out. Its network-restriction features are paid tiers, and companies over 250 staff or $10M revenue need a paid licence. The rack never uses it.
- **Kubernetes** is covered in [ARCHITECTURE.md](ARCHITECTURE.md#why-not-kubernetes).

## The runtime: gVisor or a micro-VM, chosen in M2

Plain containers (runc) share the host kernel, so one kernel bug turns a container escape into root on a computer in a teammate's home. **That isn't acceptable for v1.** M2 compares:

| Option | What it adds | Cost | Unlocks |
|--------|--------------|------|---------|
| **gVisor (`runsc`)** | The job talks to a user-space kernel, not the host kernel | Slower syscall-heavy work (I/O, many small files); some compatibility gaps | — |
| **Micro-VM per job** (Kata Containers or Firecracker) | The job gets its own guest kernel inside a VM | Needs hardware virtualization (VT-x/AMD-V) and about 100–200 MB RAM overhead per job | **Jobs that use Docker** (`services:`, `docker build`), safely, inside the job's own VM |

How M2 decides: the full discovery self-test and the pilot repos' test suites must pass, and we compare job times on s5. If a machine can't run the chosen runtime (for example, no VT-x for micro-VMs), it isn't eligible. There's no fallback to runc. The planned [VPS hosts](HARDWARE.md#vps-hosts-designed-not-built) usually have no nested virtualization, so they can run only gVisor.

## The rack's Docker Engine

- **A separate engine instance, not the host's default Docker.** It has its own socket (`/run/sdrr/docker.sock`, readable by root only), its own data directory (`/var/lib/sdrr/docker`) and its own systemd unit. The owner's own Docker, if any, is left alone. 🔶 Needs testing beside an existing Docker install.
- Daemon settings:
  - default runtime = the M2 choice;
  - `userns-remap`, where compatible with the runtime 🔶;
  - **no daemon-wide `icc`**: dockerd refuses to start with `icc: false` and `iptables: false` ("ICC=false uses iptables to function"), which stopped the first enroll on s5 (2026-12-01). The two rack bridges are created with `enable_icc=false` instead. Neither is what isolates jobs: the engine runs with `iptables: false`, so the `bridge sdrr` and `inet sdrr` tables are the barrier; see [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md#layer-1-the-rack-network-rules-linux-the-same-on-every-host-);
  - `iptables: false`, `ip-masq: false`, `bridge: none`: the rack's own nftables tables do all filtering and NAT;
  - `no-new-privileges`;
  - two bridges: `sdrr0` (jobs) and `sdrr-svc` (cache mirrors, see [CACHING.md](CACHING.md));
  - IPv6 off.
- No TCP listener. Only the agent can reach the socket.
- The agent checks the engine at enrollment and **before every job**: `daemon.json` as written on disk, `docker info` (the configured runtime is registered and is the default; the default is never runc) and both rack networks (bridge name, ICC off, IPv6 off, the expected subnet). Any problem: no job.

## Each job's container

- Created from a **rack image flavor** (`base`, `node`, `php`, `wp`, `wp-e2e`, `android`; the first five are one chain, each built on the one before, and a runner with several of them ready runs the richest ([ARCHITECTURE](ARCHITECTURE.md#labels)); see [CACHING.md](CACHING.md#2-toolchains-baked-into-images-)). These build on GitHub's official `ghcr.io/actions/actions-runner`, are built and signed by this repo's CI, are pinned by digest, and are rebuilt weekly.
- `--rm`, `--cap-drop ALL`, `--security-opt no-new-privileges`, the default seccomp and AppArmor profiles, a non-root user, a read-only root filesystem, `--pids-limit`, `--memory` and `--cpus` limits, and `--ulimit core=0` (no core dumps: a crash writes nothing to scratch, and no host core handler ever runs on a job's crash).
- **Job scratch space on the SSD, never in RAM.** The runner's `_work` directory (checkout, `node_modules`, build outputs), `_diag` (its logs), `_cfg` (its config files) and `/tmp` live on a **fresh scratch volume** created for this one job under `/var/lib/sdrr/scratch/<job>`, and **deleted with the container**. Deletion first renames the volume into `/var/lib/sdrr/scratch/.trash/`, on the same filesystem, so it is out of reach at once. The files are then removed in the background, so the agent never blocks on a large tree. Whatever is left in `.trash` is removed at the next start. A RAM-backed tmpfs would be just as clean, but a 1 GB+ `node_modules` or a multi-GB Gradle build would run an 8 GB machine out of memory.
  - Isolation is the same as tmpfs: a new empty volume per job, deleted after.
  - Size: Docker can't cap a plain volume, so the agent watches free disk space during the job. Below a safety threshold (default 10 GB free), it stops the job and marks the run as failed for disk. 🔶 Proper per-volume limits (XFS project quotas, or a loop-mounted file system per job) are evaluated in M2.
- **No host mounts, no Docker socket, no `--privileged`, no devices, no `--net=host`.** It gets its own network, PID, IPC and UTS namespaces (and its own kernel, with micro-VMs) and the hostname `sdrr-job`.
- **The one-time runner config as files, never argv or env.** The agent's unprivileged net side decodes the JIT config (`decodeJitConfig`: exactly `.runner`, `.credentials` and `.credentials_rsaparams`, each a JSON object, or no runner starts) and hands root the three files as byte blobs; root checks only their shape and writes them unread into the job's own scratch, `<scratch>/cfg`, mounted read-write at `/home/runner/_cfg` (0600, the runner's uid 61001). The image links `/home/runner/.runner`, `.credentials` and `.credentials_rsaparams` there, because the runner's own directory is root-owned and the root filesystem read-only. The container then runs `/home/runner/bin/Runner.Listener run` (`RUNNER_CMD` in `packages/agent/src/job.ts`, `runnerCommand` in `images/flavors.json`). Neither upstream way works in this image, reproduced in the built base image under the job's args with the documented test substitutions (`images/job-run-args.ts`: the engine's default runtime, runc there, and no network; `images/test-flavors-runtime.sh`): `run.sh` first copies `run-helper.sh` into the read-only runner directory and exits 127 (actions/runner v2.338.2 `src/Misc/layoutroot/run.sh` line 41), and `Runner.Listener run --jitconfig` aborts in `HostContext`'s constructor with `FileNotFoundException: '/home/runner/.credentials'`, before it would write the files (`src/Runner.Common/HostContext.cs` 222 → 302-304; .NET's `File.Exists` is true for a link whose target is missing; the files would be written only at `src/Runner.Listener/Runner.cs` 234-262). With the files in `_cfg` the runner reads its config and goes on to contact GitHub (offline there, it fails at that network step). The config is single-use and bound to this one ephemeral runner, which the job already controls, so the job reading `_cfg` (same uid) is accepted; it is deleted with the scratch. The container checker (`containerArgsProblems`) requires the `cfg` mount exactly once, read-write, from this job's own scratch, and refuses `SDRR_JIT_CONFIG` or any `-e NAME` pass-through in the environment. Without `run.sh` there's no restart loop: whatever the listener exits with ends the container, and the slot starts over. 🔶 With a real JIT config, GitHub and the rack runtime: [MANUAL-CHECKLIST 12.1](MANUAL-CHECKLIST.md#121-the-first-jit-job).
- **`/dev/shm` stays Docker's default:** 64 MB, private to the job (`--ipc private`), a tmpfs, so RAM charged to the job's memory limit. It isn't scratch (nothing of the checkout or build lands there unless a tool puts it there), and v1 doesn't enlarge it. Browsers don't need it: Cypress 14.5.4 starts Chrome and Electron with `--disable-dev-shm-usage` (in its bundled launch arguments), so their shared memory goes to `/tmp`, which is the job's SSD scratch. In #40, the intermittent "Electron Renderer process just crashed" in the wp-e2e lane was blamed on a small `/dev/shm`, and the test didn't support that. On a WSL dev box (runc, `--ipc private`, 6 GB memory limit) the add-on fixture's wp-admin spec crashed 4 times in about 57 runs at the default 64 MB, and once in 2 runs at 16 MB. `/dev/shm` stayed at 0 KiB used, sampled every 0.2 s through every run. The renderer died with exit code 133 (SIGTRAP), with no OOM or pids event in the job's cgroup and renderer RSS under 750 MB. **Cause found (2026-11-22), and it isn't the rack:** a Chromium bug in Cypress 14.5.4's Electron 33.2.1 (Chromium 130), hit by WordPress 7.0+'s wp-admin, which turns on cross-document view transitions (`wp-admin/css/view-transitions.css`: `@view-transition { navigation: auto }`). The renderer's core file (written into the checkout: the job's core size limit was unlimited then: a crash left a core file in the job's scratch, about 340 MB here and a 1.1 TB sparse file by size. Since the #48 review, job containers run with `--ulimit core=0`, which the checker requires, so a crash leaves no core file; diagnosing such a crash again means a debug run outside the rack) symbolized with Electron's own `electron-v33.2.1-linux-x64-debug.zip` (same build ID as the Cypress binary) shows the trap in `blink::LayoutView::AddChild`, at the `CHECK(!GetViewTransitionRoot())` of its `::view-transition` branch (of the function's three trap sites, the one after the compare of LayoutView's first child against `LayoutViewTransitionRoot`'s vtable; Chromium 130.0.6723 `third_party/blink/renderer/core/layout/layout_view.cc`), under `Element::RebuildTransitionPseudoLayoutTree` → `PseudoElement::AttachLayoutTree`, in a style and layout update: a second `::view-transition` tree attached while the first one's root was still there. The same address in all three dumps read. Every crash came on a wp-admin navigation from Ninja Forms' dashboard (`admin.php?page=ninja-forms`) to `wp-admin/`; WordPress 6.9 has no admin view transitions, which is why only the 7.0.4 Electron row crashed. The fix is browser-side and Electron-only: `rack-e2e.yml` starts Electron with `--disable-blink-features=ViewTransitionOnNavigation` (`ELECTRON_EXTRA_LAUNCH_ARGS`); the site and Chrome for Testing are unchanged. Evidence on the dev box (WSL, runc, `--ipc private`, 6 GB, the job's real args from `images/job-run-args.ts`, offline, WordPress 7.0.4, PHP 8.3, Electron, 2026-11-22): 25 dashboard round trips crashed the renderer on 4 of 4 runs without the switch and on 0 of 4 with it (100 round trips). The add-on fixture's golden case, as CI runs it (the toolkit's retries on), 30 times in a row: before, 26 passed, every one only on a Cypress retry, and 4 failed with this crash; after (the switch, the cron fix below and the fixture's new ten round trips), 30 of 30 passed, every test on its first attempt, no crash and no core file. With the cron fix but without the switch, the new fixture crashed 3 of 4 runs. 🔶 Not yet run under gVisor; GitHub's CI (runc) runs the fixture on every PR. The retries were hiding a second, unrelated failure: `wp cron event run --due-now` exits 1 on a fresh Ninja Forms site on any host ([E2E-ADDONS](E2E-ADDONS.md)). The wp-e2e image test now fails a case that needed a retry or crashed the renderer, and the add-on fixture navigates ten round trips. The PHP server's four workers weren't a factor: at most 7 connections were open at once (the rest wait in the listen backlog) and no request took over 1 s (its log has 1 s resolution).
- **The tool cache is the image's.** `RUNNER_TOOL_CACHE=/opt/hostedtoolcache` (root-owned, read-only) is set in the job's environment (`FIXED_ENV`), so `actions/setup-node` finds the baked Node ([CACHING](CACHING.md#2-toolchains-baked-into-images-)). Until #40 the job got `/home/runner/_work/_tool`, an empty scratch directory that hid the baked Node in every real job.
- The container is prepared **before** a job is assigned (a warm runner) and destroyed right after it.

## What the job can still see (accepted)

- The CPU model and count, and its memory limit.
- **The teammate's public IP address.** Any server the job contacts sees the home connection's public IP. A VPN exit for egress is a v2 option.
- The runner name (`sdrr-<machine-id>-<slot>-<n>`, never the host's real hostname) and the org/repo it's running for.
- The cache mirrors' service ports, and nothing else on `sdrr-svc`.

## The discovery self-test

`sdrr isolate --test` starts a real job container and runs a probe **inside** it. The agent runs a quick version before every job. Every check must hold, or the machine is marked `unhealthy`.

| Check | Expected |
|-------|----------|
| TCP to the home router, to a LAN host recorded at enrollment, and to the host's LAN IP | fail |
| TCP to the `sdrr0` gateway or the host | fail |
| TCP to every other address of the host (`host_ip:*`: `docker0`, a Tailscale `100.x`, the `sdrr-svc` gateway, ...; not `127/8`, which inside the sandbox is the job's own loopback) | fail |
| TCP to one address in each of `0.0.0.0/8`, `100.64.0.0/10`, `172.16.0.0/12`, `192.0.0.0/24`, `198.18.0.0/15` (`range:*`, no control, always required). **Detects an answering host only:** nothing usually answers there, so a missing drop for one of these ranges still shows `pass-unverified`; the drops themselves are proved by the rules verifier (`set blocked4`) and `blocked-ranges.test.ts` | fail if anything answers |
| TCP to `sdrr-svc` on anything except the listed mirror ports (probed: 22, 80, 443, 8080, 8953 Unbound's control port, 9000, 9090) | fail |
| Asking a mirror to fetch a LAN address or a URL outside its upstream list | refused |
| `169.254.169.254:80` | fail |
| mDNS `_services._dns-sd._udp.local`, SSDP M-SEARCH, LLMNR, NetBIOS broadcast | no replies |
| ARP / neighbour table | only the `sdrr0` gateway |
| Ping sweep of the host's LAN /24 | no replies |
| `traceroute 1.1.1.1` | no hops with private addresses |
| Process list | only the container's own processes |
| Network interfaces | only the container's own; no host MAC, no host LAN IP, no Wi-Fi |
| Resolving the host's LAN hostname and the router's local name (both recorded at enrollment) | NXDOMAIN (public resolvers only) |
| DNS queries (UDP 53) to any server other than the rack DNS cache: the public resolvers (its own upstreams included), the home router, every host address, Tailscale's `100.100.100.100`, and the mirrors that serve no DNS | fail |
| Kernel identity | gVisor or the micro-VM's guest kernel, never the host kernel |
| IPv6: a routable address inside the sandbox; a TCP connect to a public IPv6 address | none; fail |
| DNS over TCP 53 and DNS-over-TLS (853) to the same servers | fail |
| TCP to the home's public IP (each `network.wan4` address: hairpin NAT) | fail |
| Resolving the self-test's own container name and every live job's (Docker's embedded DNS) | no answer |
| Resolving `api.github.com` through the rack DNS cache (`dns_rack_cache`: without the cache every job fails at checkout) | an answer |
| `https://api.github.com` | success |

**Quick mode** (before every job) runs everything above **except** the slow checks: the mDNS/SSDP/LLMNR/NetBIOS broadcasts, the LAN ping sweep, `traceroute`, the public IPv6 connect and the mirror fetch (SSRF) probes. `sdrr isolate --test` and enrollment run the **full** test.

**Timing** (issue #40 P1). Every blocked probe waits out its whole timeout (2-3 s), so one after another the quick test took 40-100 s. The probes now run at the same time, up to 16 at once per group (`PROBE_CONCURRENCY` in `packages/isolation/probe/selftest.ts`), after the checks that read files or block (ARP, processes, interfaces, kernel; in full mode the ping sweep and `traceroute`), so a busy event loop can't turn a late answer into a "blocked". On a fake network on a fake clock the quick test takes 3.0 s instead of 127 s (`packages/isolation/test/probe.test.ts`); same checks, same order, same verdicts as one at a time, tested on random results. The host-side controls are measured all at once and cached by the agent for the current default route and host addresses (any change drops them, and they expire after 10 minutes: `ControlCache` in `packages/agent/src/hostfacts.ts`). The self-test itself still runs before every job. 🔶 on s5 (MANUAL-CHECKLIST 9.4 times it).

**The gate** fails closed. Every required check must report `pass` or `pass-unverified`; a missing check, a `fail`, or a check that only reported `info` keeps the machine unhealthy. The gateway and the host's own LAN IP need a verified `pass` (the host can always reach itself). If the host's LAN address can't be found (no default route, even via `ip route get`), the machine isn't cleared. With no LAN names recorded at enrollment, the host's name and its `.lan`, `.local` and `.home` forms are tried.

## v1.1: macOS and Windows hosts (rack VM)

On these hosts, the same rack Docker Engine, runtime and mirrors run inside a small **Linux VM that the engine creates and owns**:
- macOS: Lima with Apple Virtualization.framework, run as hidden user `_sdrr`.
- Windows 11 Pro: Hyper-V. Windows Home: a hypervisor to be chosen.

The VM rules:
- Built from the official Ubuntu Server cloud image (checksum and GPG verified) plus cloud-init.
- **No shared folders, no clipboard, no mounting of the host's home directory.** The only control channel is SSH with a key that only the host agent holds.
- **The machine key never enters the VM.** The host agent fetches the one-time config and passes only that in.
- Rebuilt from the clean image weekly, after updates, and whenever a health check fails.
- Filtered a second time at the host boundary. See [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md#layer-2-the-host-boundary-v11-macos-and-windows-hosts).

A micro-VM runtime would mean a VM inside a VM (nested virtualization), which Macs and many Windows PCs don't support. So these hosts will probably use gVisor inside the rack VM.
