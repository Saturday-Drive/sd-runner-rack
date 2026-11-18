# Hardware: which computers can join, including old ones

**Short answer:** most computers from the last ~12 years can join. For old machines, **Ubuntu is the best host**: it runs job containers directly, with no VM, so it has the least overhead. Ubuntu is **required** when a machine's own OS no longer gets security updates. That applies to old Macs stuck below macOS 14 and to PCs on Windows 10.

## Hard requirements (`sdrr doctor` checks all of them)

| Requirement | Why |
|-------------|-----|
| **A 64-bit CPU** (x86-64 or arm64) | GitHub's runner and Docker have no 32-bit builds. This rules out most PCs from before about 2007 and early Atom netbooks. |
| **A host OS that still gets security updates** | A host that can't be patched can't be trusted to enforce isolation (THREAT-MODEL). |
| **Hardware virtualization (VT-x / AMD-V; SLAT/EPT for Hyper-V)**, on macOS and Windows hosts only | The rack VM. Ubuntu hosts don't need it. |
| 30 GB free disk (Ubuntu), 60 GB (macOS/Windows, for the VM) | Runner image, caches, job workspace |
| RAM: **4 GB minimum on Ubuntu**, **8 GB minimum on macOS/Windows** | macOS and Windows hosts give part of their RAM to the rack VM |

Recommended: **an SSD**. `npm ci` and `git checkout` on a spinning disk are much slower. A cheap SATA SSD is the best upgrade for an old machine. 8 GB+ RAM on Ubuntu, 16 GB on macOS/Windows.

## By current OS

| The machine runs… | Can it host as-is? | Advice |
|-------------------|--------------------|--------|
| Ubuntu 24.04 / 26.04 LTS | ✅ Yes | Best option. Server edition (no desktop) saves about 1–1.5 GB RAM. |
| Older Ubuntu, or another Linux | ❌ Not in v1 | Reinstall Ubuntu 24.04 LTS Server. |
| macOS 14 Sonoma or newer (roughly 2018+ Macs) | ✅ Yes, with the rack VM | 8 GB Macs work, but they're tight. |
| macOS 13 or older (Mac stuck on an old version) | ❌ No security updates | Install Ubuntu. Intel Macs run it well; some older Broadcom Wi-Fi chips need the `bcmwl` driver. |
| Windows 11 Pro / Enterprise | ✅ Yes, with the Hyper-V rack VM | |
| Windows 11 Home | 🔶 Pending the M2 hypervisor choice | Or install Ubuntu. |
| Windows 10 | ❌ Out of support (ended Oct 2025; the consumer extended updates ended Oct 2026) | Most PCs stuck on Windows 10 failed Windows 11's CPU/TPM checks. **Install Ubuntu.** |

## Speed expectations

- **Real data:** a 2017 laptop (i7-7500U, 2 cores / 4 threads, 8 GB, SSD) on Ubuntu ran a JS lint/test/typecheck job in 302–474 s. The same job takes about 393 s on a GitHub-hosted runner. So mid-2010s machines with an SSD are comparable to hosted runners.
- Older or HDD machines will be slower. `sdrr doctor` runs a short benchmark (CPU, disk, network) and shows the result, so the owner can decide.
- **The rack VM costs RAM and some CPU.** An 8 GB Mac or Windows PC gives the VM about 4–5 GB, so the same old machine does more on Ubuntu.

## Labels that help repos pick the right machine

The agent adds labels for the hardware facts it measured, so workflows can ask for what they need:

- `cpus-<n>`, `ram-<n>gb`: as in deviceRack.
- `x64-v2` / `x64-v3`: the x86-64 feature level. Some prebuilt tools need AVX/AVX2 (`v3`), which most CPUs from before ~2013 lack.
- `ssd`: present only when the work disk is solid-state.

## Out of scope for v1

- Phones and tablets: Android and iOS.
- Single-board computers such as the Raspberry Pi 4/5. They're arm64 + Ubuntu, so they'd probably work, but they won't be tested in v1.
