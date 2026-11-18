# CLAUDE.md

sd-runner-rack pools spare team computers (Ubuntu, macOS, Windows) into an org-level rack of ephemeral, self-hosted GitHub Actions runners for Saturday-Drive private repos. Status: design phase, docs only (see `docs/ROADMAP.md`).

## Read before changing anything
- `docs/THREAT-MODEL.md`: the six security rules. They are hard constraints, not preferences.
- `docs/NETWORK-ISOLATION.md`: how jobs are kept off the host's LAN, per OS, with confidence markers.
- `docs/ARCHITECTURE.md`: components, trust boundaries, broker API.
- `docs/SANDBOX.md`: the job's sandbox (a container with its own namespaces on Linux, a VM on macOS and Windows) and the discovery self-test. A user account is never a sandbox.

## Hard rules
- Jobs are ephemeral: one JIT runner per job, and the sandbox is destroyed or wiped afterwards.
- The agent fails closed: no job request unless the isolation rules are present and the self-test passes.
- Only a person running `sdrr scan` / `sdrr enroll` in a terminal may scan or provision anything. Never add automatic discovery or provisioning.
- The GitHub App key exists only in the broker. Machines hold only a per-machine key that can request JIT configs.
- Never claim an isolation mechanism works until it has been tested on that OS. Update the ✅/🔶/⚠️ markers in NETWORK-ISOLATION.md when you test one.

## Stack (planned)
TypeScript (strict, ESM), Node 20+. Scanner code is ported from New0/deviceRack (`packages/scanner`).
