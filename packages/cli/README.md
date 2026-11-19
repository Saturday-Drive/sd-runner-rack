# @sdrr/cli

The `sdrr` command a person runs (docs/INSTALL.md). Scan and enroll refuse to run without a TTY or inside CI (THREAT-MODEL rule 6).

| Command | Root | What it does |
|---------|------|--------------|
| `doctor [--json\|--profile\|--no-bench\|--net]` | no | Read-only host check. |
| `scan [...]` | no | Report-only LAN candidate list; a person at a terminal only. |
| `enroll` | yes | doctor, the install plan, typed `yes` (no `--yes` exists), install, rules check + full self-test, machine key, GitHub device flow, `pending` at the broker, then the agent service. Builds `agent.json` from `config/rack.json` + this machine's slots. |
| `status [--json]` | no | Reads `/run/sdrr-status/status.json` through the shared validator (`@sdrr/shared` agent-status). |
| `pause`, `resume` | yes | The root-only pause flag (enrolled machines only). |
| `remove` | yes | Revoke at the broker (signed), then undo the install manifest. Exit 1 if anything is left. |
| `isolate --test` | yes | Verify the loaded rules, then the full discovery self-test. Changes nothing. |
| `cache purge` | yes | Wipe and restart every mirror. |

Exit codes: 0 ok, 1 problem/failed, 2 usage, 3 refused by a safety guard.

Layout: `src/main.ts` routes; `src/commands.ts` wires the machine commands to `@sdrr/agent`; `src/machine.ts` is the one door to the system (`Sys.machine`), faked in tests (`test/machine.ts`); `src/rack.ts` builds `agent.json`.
