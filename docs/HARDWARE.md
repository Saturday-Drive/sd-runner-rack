# Hardware: which computers can join, including old ones

**Short answer:** most computers from the last ~12 years can join. **v1 accepts Ubuntu hosts only**, and Ubuntu is the best host for old machines anyway: job containers run directly, with no VM. It's also **required** whenever a machine's own OS no longer gets security updates (old Macs stuck below macOS 14, PCs on Windows 10). macOS 14+ and Windows 11 hosts can join as they are from v1.1.

## Hard requirements (`sdrr doctor` checks all of them)

| Requirement | Why |
|-------------|-----|
| **A 64-bit CPU** (x86-64 or arm64) | GitHub's runner and Docker have no 32-bit builds. This rules out most PCs from before about 2007 and early Atom netbooks. |
| **A host OS that still gets security updates** | A host that can't be patched can't be trusted to enforce isolation (THREAT-MODEL). |
| **Hardware virtualization (VT-x / AMD-V)**, if M2 picks the micro-VM runtime, and always on v1.1 macOS/Windows hosts | Micro-VMs, and the rack VM. Most 64-bit Intel/AMD CPUs since about 2008 have it, but it may need enabling in the BIOS. |
| **60 GB free disk** | Image flavors (~10 GB), cache mirrors (10–30 GB), job workspace |
| **RAM: 4 GB for a standard machine** (one job slot, tight). **3 GiB is the floor**: from 3 GiB up to the 4 GB class, a machine joins as a [low-memory machine](#low-memory-machines) | The job, the runtime overhead and the mirrors (a few hundred MB) |

Software: nothing to install first. `./setup.sh` installs the pinned Node 22 itself; an existing Node counts only if it can run TypeScript (an upstream build: Ubuntu's `nodejs` package can't, see [INSTALL.md](INSTALL.md#before-you-start)).

Recommended:
- **An SSD.** `npm ci` and `git checkout` on a spinning disk are much slower, and the mirrors live on this disk too. A cheap SATA SSD is the best upgrade for an old machine.
- **8 GB+ RAM.** Machines with 16 GB+ can run two job slots.
- **Wired Ethernet.** Wi-Fi drops fail jobs with "runner lost communication".

## By current OS

| The machine runs… | Can it host as-is? | Advice |
|-------------------|--------------------|--------|
| Ubuntu 24.04 / 26.04 LTS | ✅ Yes | Best option. Server edition (no desktop) saves about 1–1.5 GB RAM. |
| Older Ubuntu, or another Linux | ❌ Not in v1 | Reinstall Ubuntu 24.04 LTS Server. |
| macOS 14 Sonoma or newer (roughly 2018+ Macs) | ⏳ From v1.1, with the rack VM | Or install Ubuntu now (Intel Macs). 8 GB Macs are tight with a VM. |
| macOS 13 or older (Mac stuck on an old version) | ❌ No security updates | Install Ubuntu. Intel Macs run it well; some older Broadcom Wi-Fi chips need the `bcmwl` driver. |
| Windows 11 Pro / Enterprise | ⏳ From v1.1, with the Hyper-V rack VM | Or install Ubuntu now. |
| Windows 11 Home | ⏳ v1.1, pending the hypervisor choice | Or install Ubuntu now. |
| Windows 10 | ❌ Out of support (ended Oct 2025; the consumer extended updates ended Oct 2026) | Most PCs stuck on Windows 10 failed Windows 11's CPU/TPM checks. **Install Ubuntu.** |

## Speed expectations

- **Real data:** a 2017 laptop (i7-7500U, 2 cores / 4 threads, 8 GB, SSD) on Ubuntu ran a JS lint/test/typecheck job in 302–474 s. The same job takes about 393 s on a GitHub-hosted runner. So mid-2010s machines with an SSD are comparable to hosted runners.
- Older or HDD machines will be slower. `sdrr doctor` runs a short benchmark (CPU, disk, network) and shows the result, so the owner can decide.
- **The rack VM costs RAM and some CPU.** An 8 GB Mac or Windows PC gives the VM about 4–5 GB, so the same old machine does more on Ubuntu.

## Low-memory machines

A laptop with 4 GB of RAM often shows only about 3.2 GiB to the OS (the integrated GPU keeps the rest). That puts it in RAM class 2 GB (`ram-2gb`), below the 4 GB a standard machine needs. Instead of refusing it, the rack takes it as a **low-memory machine**, for light jobs only (lint, small unit tests, scripts):

| | Standard machine | Low-memory machine |
|---|---|---|
| RAM the OS reports | RAM class 4 GB and up (about 3.4 GiB and up) | 3.0 GiB up to that |
| Job slots | 1, or 2 from 16 GB | **1** |
| Rack label | `sd-rack` | **`sd-rack-small` instead** |
| Package mirrors (npm, PyPI, …) | as the rack configuration says | **off**: jobs use the public registries, lockfile integrity still checked ([CACHING](CACHING.md) C9) |
| DNS cache | on | **on**: it's the only resolver a job may reach ([THREAT-MODEL](THREAT-MODEL.md) rule 4) |
| Job memory cap | RAM − 1.5 GiB, split across slots, no swap | the same rule: about 1.5–1.8 GiB, no swap |

- **Why a different label, not just `ram-2gb`:** GitHub gives a job any runner that has **all** the labels the job asks for. A normal job asking for `[self-hosted, sd-rack, linux, x64]` would match a machine with `ram-2gb` too. Only a machine without `sd-rack` is safe from it, so low-memory machines carry `sd-rack-small` instead. A job lands there only if it asks for `sd-rack-small`.
- **Isolation is the same.** Same runtime, container flags, firewall rules and self-test. Only the memory cap is smaller. By design, a job that goes over its cap is killed inside its container. Both agent processes and the rack engine run with `OOMScoreAdjust=-500`, and the DNS cache container with `--oom-score-adj -500`, so when the host runs out of memory the kernel should pick a job before any of them. 🔶 until checked (below).
- **Below 3 GiB:** `sdrr doctor` fails, the broker refuses enrollment, and the agent runs no slot and logs why.
- **Decided in one place:** `memoryTier` in `packages/shared/src/labels.ts`. The broker, the agent and `doctor` all use it, with RAM measured the same way (MemTotal in GiB, to one decimal). The broker derives the labels from the RAM the machine reported at enrollment, which an admin approves; the machine never sends labels.
- **If the RAM changes after enrollment** (a kernel update can move MemTotal a little), the tier the agent measures now may differ from the broker's labels. Then the agent refuses to start any runner it's given (`rackLabel` in `packages/agent/src/job.ts`) until the machine is enrolled again. Package mirrors still running from before are stopped at the next quota round.
- 🔶 **Untested on a real machine.** It has only been tested against fakes. Still to check on a real low-memory host: a job that allocates past its cap is killed inside its container under gVisor (the runtime's own memory counted), and the host, agent and DNS cache keep running ([MANUAL-CHECKLIST](MANUAL-CHECKLIST.md#79-a-low-memory-machine)).

Adding memory is still the better fix: an 8 GB stick makes it a standard machine.

### Browser E2E needs the 8 GB class

**Browser E2E jobs (`img-wp-e2e`) run only on machines in the 8 GB RAM class or above** (Nico, 2026-11-21). The `wp-e2e` flavor runs Chrome, Cypress, Xvfb, MariaDB and a PHP server in one job, from a ~5 GB image. A 4 GB class machine or a low-memory machine never runs them.

- **The class is the `ram-<n>gb` rounding:** floor(log2(GiB × 1.2)). An "8 GB" laptop that reports 7.1 GiB is in the 8 GB class. The boundary is 6.7 GiB: 6.7 is in, 6.6 is in the 4 GB class and out. "16 GB" machines report about 15.x GiB and are in.
- **GitHub labels are exact strings,** so "8 GB or more" can't be a job label. A machine below the floor simply never carries `img-wp-e2e`. It still takes every other job.
- **Decided in one place:** `FLAVOR_MIN_RAM_CLASS_GB` in `packages/shared/src/labels.ts` (`wp-e2e` → 8; no other flavor has a floor beyond the machine tier). Enforced, fail closed, at every point that decides what a machine offers:
  - `deriveLabels` leaves `img-wp-e2e` out below the floor, even when the image is present;
  - the broker's `/jit` mints a runner without it, from the RAM recorded at enrollment, even if a stored label row still has it;
  - the broker's `/capacity` counts a runner for an `img-wp-e2e` request only if its machine meets the floor (an unknown machine doesn't count), so `pick-runner` never answers "rack" from a below-floor machine; `pick-runner` also refuses a label set that pairs `img-wp-e2e` with `sd-rack-small` or a `ram-1gb`/`ram-2gb`/`ram-4gb` label (no machine could match it);
  - the agent never pulls the `wp-e2e` image below the floor (so never reports it), `sdrr enroll` doesn't pre-pull it, and the agent refuses a runner whose labels include `img-wp-e2e` when the machine's **live** RAM is below the floor: no runner is started (`labelRamProblems` in `packages/agent/src/job.ts`);
  - `sdrr doctor` says whether the machine can take E2E jobs, and why not (check `e2e`, a warning, never a failure).
- **After a RAM change, re-enroll.** The broker labels and counts from the RAM recorded at enrollment; the agent and `doctor` read the RAM now. A machine enrolled below the floor and upgraded since pulls the image and `doctor` says yes, but it gets no E2E jobs until it is enrolled again. The other way round (RAM lower now), the agent refuses the runner. Both fail closed.
- 🔶 Tested against fakes only; the real-machine check is [MANUAL-CHECKLIST 7.10](MANUAL-CHECKLIST.md#710-browser-e2e-ram-floor).

## Labels that help repos pick the right machine

The agent adds labels for the hardware facts it measured, so workflows can ask for what they need:

- `cpus-<n>`, `ram-<n>gb`: as in deviceRack.
- `x64-v2` / `x64-v3`: the x86-64 feature level. Some prebuilt tools need AVX/AVX2 (`v3`), which most CPUs from before ~2013 lack.
- `ssd`: present only when the work disk is solid-state.

## VPS hosts (designed, not built)

Cheap rented cloud servers (a VPS) may join the rack next to old local machines (Nico, 2026-12-01). **This is a design: none of it is built or tested.** ⚠️ **Until the code lands, a rack admin doesn't approve a VPS.** The v1 code would treat one like a local machine and give it `sd-rack`, so it would take any rack job.

| Topic | Decision |
|-------|----------|
| **Which providers** | Any provider (Nico, 2026-12-01). The provider runs the hypervisor, so it can read what the host runs: the code of the rack repos, each job's `GITHUB_TOKEN`, the machine key. That is an accepted risk ([THREAT-MODEL](THREAT-MODEL.md#remaining-risks-we-accept-for-v1)), the same kind of trust GitHub-hosted runners put in their cloud. The admin sees the provider at approval and decides there. |
| **Opt-in only** (Nico, 2026-12-01) | A VPS carries **`sd-rack-vps`** (or **`sd-rack-vps-small`** in the [low-memory tier](#low-memory-machines)) **instead of** `sd-rack`. A job that asks for `sd-rack` never lands on a VPS; a workflow opts in by asking for `sd-rack-vps`. |
| **Host kind from evidence, fail closed** | Enrollment reports `systemd-detect-virt` and the DMI vendor and product name. The broker proposes the kind: any virtualization, or an unreadable answer, means **vps**. The admin confirms the kind at approval, and it's recorded in the audit log. Marking a virtualized host as local (a VM on a teammate's own hardware) takes an explicit choice. So does marking a rented bare-metal server as a VPS: it shows no virtualization, and the DMI vendor gives it away. As with RAM, the agent refuses runners when the live detection no longer matches what was enrolled. |
| **Runtime** | gVisor. Most VPS plans have no nested virtualization (`/dev/kvm`), so a micro-VM can't run there. Open decision 2 ([ROADMAP](ROADMAP.md#open-decisions)) must keep gVisor supported, or VPS hosts are out. |
| **Network** | `lan-deny` unchanged. It already blocks link-local addresses (the usual cloud metadata address `169.254.169.254`), RFC 1918 and CGNAT, where provider private networks live. The input chain drops all job traffic to the host, so the host's public IP can't be reached from a job. No rack service publishes a port (the checker refuses `-p`, and the rack engine runs with `iptables: false`), so nothing of the rack listens on the internet. 🔶 For each provider, check its metadata address, private network ranges and resolvers against the blocked list before the first approval. |
| **Setup (rule 6)** | The person's own SSH session counts as the machine's terminal: `./setup.sh` there, or `claude` there as a **normal user** and `/join-rack`. A Claude Code session running as root will be refused ([THREAT-MODEL rule 6](THREAT-MODEL.md#rule-6-setup-from-an-attended-claude-code-session); the refusal is in PR #57, not merged yet). The default user on cloud images has passwordless sudo, so `--claude` stops before root (exit 5), and the person runs that step in their own session. Setup is never run from another computer. |
| **Host hardening** | 🔶 Planned `doctor` checks, VPS hosts only: refuse SSH password login and root password login (`sshd -T`), and warn about any other port listening on a public address. Inbound, only SSH. |
| **Provider backups and snapshots: off** | A snapshot would keep job scratch the agent deleted. `doctor` can't see the setting, so it's on the admin's approval checklist. |
| **Size** | RAM class 4 GB or more (from 3.0 GiB up to that class it joins as `sd-rack-vps-small`, the same thresholds as the [low-memory tier](#low-memory-machines)), 80 GB disk or more (60 GB free is a hard requirement). Prefer dedicated vCPUs: on shared ones, other tenants' load (steal time) slows jobs. Virtual disks often report as rotational, so many VPS hosts get no `ssd` label. |
| **Cost** | A monthly fee per server. Open decision 5 ([ROADMAP](ROADMAP.md#open-decisions)): compare it with GitHub-hosted minutes before renting. |

**What the build needs:**
- `HardwareFacts` gains the virtualization and DMI facts, and the machines table gets `host_kind` in a new D1 migration (never an edit to an applied one). Approval takes the kind.
- `rackLabelFor` takes the kind (today it takes only RAM), so `deriveLabels`, `/jit` and `/capacity` follow. `pick-runner` accepts the two VPS labels (today it requires exactly one of `sd-rack`, `sd-rack-small`), and its refusal of `img-wp-e2e` with `sd-rack-small` covers `sd-rack-vps-small` too.
- The agent compares the live detection with the enrolled kind.
- `doctor` gets the hardening checks.
- Docs: USING-THE-RACK labels, ADMIN-SETUP approval, and a MANUAL-CHECKLIST step on a real VPS.

## Out of scope for v1

- Phones and tablets: Android and iOS.
- Single-board computers such as the Raspberry Pi 4/5. They're arm64 + Ubuntu, so they'd probably work, but they won't be tested in v1.
