# @sdrr/isolation

How a rack job is kept in its sandbox (docs/SANDBOX.md, docs/NETWORK-ISOLATION.md, docs/CACHING.md C3/C4/C6). Pure functions; the agent runs them.

| Module | What |
|---|---|
| `src/ruleset.ts` | Generates `inet sdrr` (filter + NAT) and `bridge sdrr` (layer-2 drops), and verifies a loaded table against exactly what it would generate |
| `src/container.ts` | Hardened `docker run` args for a job, and a checker that refuses any weaker argument list |
| `src/engine.ts` | The rack's own Docker Engine: `daemon.json`, systemd unit, the `sdrr0` / `sdrr-svc` networks |
| `src/runtime.ts` | gVisor and Kata only; runc is refused everywhere |
| `src/selftest.ts` | The discovery self-test's input, and the gate that clears a machine for jobs |
| `probe/selftest.ts` | The probe that runs inside a job container (no imports beyond Node) |

Tests: `npm test -w @sdrr/isolation`. `test/packet.test.ts` sends real packets through the generated rules in throwaway network namespaces (no root); it skips where unprivileged user namespaces are disabled (GitHub's Ubuntu 24.04 runners).
