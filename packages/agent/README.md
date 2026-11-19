# @sdrr/agent

The agent's two services on each enrolled machine, and the machine-side operations the CLI calls: enroll, status, pause, resume, `isolate --test`, `cache purge`, remove. See `src/index.ts` for the module map.

- `sdrr-agent` (root, `src/main.ts`): nft, the rack engine, the job and self-test containers, scratch, the mirrors. It never talks to the broker and doesn't hold the machine key.
- `sdrr-agent-net` (the locked system user `sdrr-agent`, `src/net-main.ts`): the machine key, the signed broker client, the status file.
- `src/ipc.ts`: the socket between them (`/run/sdrr-agent/agent.sock`, root:sdrr-agent), the peer proving the machine key, every message validated by `@sdrr/shared` `ipc.ts`. No net side, no job.
- Config: `agent.json` holds only this machine's values; `config/rack.json` next to the installed code is the only source of rack settings (`src/config.ts`). Heartbeats report the agent version, commit and rack config hash; `outdated` from `/jit` holds the slot.

Per slot, forever (docs/ARCHITECTURE.md "Job lifecycle"):
1. Paused, or held by the broker (pending, revoked, watchdog)? Ask for nothing.
2. **Preflight, fail closed:** re-apply and verify the nft rules, check the runner deadline, the image and free disk, and run the quick discovery self-test in a real job container. Any failure: unhealthy, and `/jit` is never called.
3. `POST /jit`, through the net side (signed with the machine key). The broker decides group, name and labels.
4. A fresh scratch dir and a fresh hardened container, checked flag by flag; the JIT config passes only as an env var.
5. Wait for the one job (time limit, disk watchdog).
6. Spool the redacted `_diag` logs; delete the container and the scratch whatever happened. Logs upload in the background.

`sdrr enroll` installs everything with a manifest of undo actions, saved after every step; `sdrr remove` replays it in reverse. Tests run the whole install and remove against a fake Ubuntu host and check the filesystem is byte-for-byte back to where it was.

Tests: `npm test -w @sdrr/agent` (fakes for docker, nft, systemd, apt and the broker; no root, no network).
