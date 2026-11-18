# CLAUDE.md

sd-runner-rack pools spare team computers (Ubuntu, macOS, Windows) into an org-level rack of ephemeral, self-hosted GitHub Actions runners for Saturday-Drive private repos. Status: design phase, docs only (see `docs/ROADMAP.md`).

## Read before changing anything
- `docs/THREAT-MODEL.md`: the six security rules. They are hard constraints, not preferences.
- `docs/NETWORK-ISOLATION.md`: how jobs are kept off the host's LAN, per OS, with confidence markers.
- `docs/ARCHITECTURE.md`: components, trust boundaries, broker API.
- `docs/SANDBOX.md`: v1 = every job is a fresh hardened Linux Docker container on a rack-owned Docker Engine. It runs directly on Ubuntu hosts, and inside an engine-owned Linux VM (Lima / Hyper-V) on macOS and Windows. A user account, the owner's Docker Desktop or Kubernetes is never the sandbox.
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
