# @sdrr/agent

The root `sdrr-agent` service on each enrolled machine, and the machine-side operations the CLI calls: enroll, status, pause, resume, `isolate --test`, `cache purge`, remove. See `src/index.ts` for the module map.

Per slot, forever (docs/ARCHITECTURE.md "Job lifecycle"):
1. Paused, or held by the broker (pending, revoked, watchdog)? Ask for nothing.
2. **Preflight, fail closed:** re-apply and verify the nft rules, check the runner deadline, the image and free disk, and run the quick discovery self-test in a real job container. Any failure: unhealthy, and `/jit` is never called.
3. `POST /jit` (signed with the machine key). The broker decides group, name and labels.
4. A fresh scratch dir and a fresh hardened container, checked flag by flag; the JIT config passes only as an env var.
5. Wait for the one job (time limit, disk watchdog).
6. Spool the redacted `_diag` logs; delete the container and the scratch whatever happened. Logs upload in the background.

`sdrr enroll` installs everything with a manifest of undo actions, saved after every step; `sdrr remove` replays it in reverse. Tests run the whole install and remove against a fake Ubuntu host and check the filesystem is byte-for-byte back to where it was.

Tests: `npm test -w @sdrr/agent` (fakes for docker, nft, systemd, apt and the broker; no root, no network).
