# CLAUDE.md

sd-runner-rack pools spare team computers (Ubuntu, macOS, Windows) into an org-level rack of ephemeral, self-hosted GitHub Actions runners for Saturday-Drive private repos. Status: design phase, docs only (see `docs/ROADMAP.md`).

## Read before changing anything
- `docs/THREAT-MODEL.md`: the six security rules. They are hard constraints, not preferences.
- `docs/NETWORK-ISOLATION.md`: how jobs are kept off the host's LAN, per OS, with confidence markers.
- `docs/ARCHITECTURE.md`: components, trust boundaries, broker API.
- `docs/SANDBOX.md`: v1 = Ubuntu hosts only. Every job is a fresh hardened Linux container on a rack-owned Docker Engine under gVisor or a micro-VM. **Never plain runc.** macOS and Windows hosts come in v1.1 via an engine-owned Linux VM. A user account, the owner's Docker Desktop or Kubernetes is never the sandbox.
- `docs/CACHING.md`: warm starts, mirrors, the DNS cache and the M2 speed test plan. Rules C1–C9 are hard constraints. Above all: nothing a job writes is ever served to another job, except through GitHub's own cache authorization.
- The broker never calls runner-group-changing endpoints. A watchdog stops JIT minting if the group drifts. Enrollment needs admin approval.
- `docs/HARDWARE.md`: host requirements. A host OS without security updates is refused; Ubuntu is the answer for old machines.
- `sdrr enroll` installs every dependency itself (pinned checksums, keys or digests), and `sdrr remove` must undo all of it.

## Hard rules
- Jobs are ephemeral: one JIT runner per job, and the sandbox is destroyed or wiped afterwards.
- The agent fails closed: no job request unless the isolation rules are present and the self-test passes.
- Only a person running `sdrr scan` / `sdrr enroll` in a terminal may scan or provision anything. Never add automatic discovery or provisioning.
- The GitHub App key exists only in the broker. Machines hold only a per-machine key that can request JIT configs.
- Never claim an isolation mechanism works until it has been tested on that OS. Update the ✅/🔶/⚠️ markers in NETWORK-ISOLATION.md when you test one.

## Stack (planned)
TypeScript (strict, ESM), Node 20+. Scanner code is ported from New0/deviceRack (`packages/scanner`).
- Job scratch space (`_work`, `/tmp`) is a fresh volume on the SSD per job, never tmpfs (RAM). Log uploads and image pulls always happen in the background.
