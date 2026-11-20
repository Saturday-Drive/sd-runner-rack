# @sdrr/cli

The `sdrr` command a person runs (docs/INSTALL.md). On a rack machine, `./setup.sh` runs it with the verified system-wide Node. Scan and enroll refuse to run without a TTY or inside CI (THREAT-MODEL rule 6); `enroll --claude` and `update --claude` (run by `./setup.sh --claude`) accept no TTY only when the process table shows an attended interactive Claude Code session above them (`packages/agent/src/attended.ts`), and `enroll --claude` prints the plan instead of asking for `yes`. Scan has no such mode. Run it as `npx sdrr` or `node packages/cli/bin/sdrr.mjs`: that plain-JavaScript shim checks first that this Node can run TypeScript (Ubuntu's `nodejs` package can't, issue #20) and says so in one line instead of a stack trace. `./setup.sh` returns two more exit codes of its own (4 and 5, `./setup.sh help`).

| Command | Root | What it does |
|---------|------|--------------|
| `doctor [--json\|--profile\|--no-bench\|--net]` | no | Read-only host check. |
| `scan [...]` | no | Report-only LAN candidate list; a person at a terminal only. |
| `enroll` | yes | Numbered steps: doctor, the install plan, typed `yes` (no `--yes` exists), install (the locked `sdrr-agent` user first), rules check + full self-test as a PASS/FAIL list, machine key (the net user's), GitHub device flow (the code in a box), `pending` at the broker, then the agent's two services, and a summary. `agent.json` gets only this machine's values; `config/rack.json` is copied next to the agent's code. |
| `status [--json]` | no | Reads `/run/sdrr-status/status.json` through the shared validator (`@sdrr/shared` agent-status). |
| `pause`, `resume` | yes | The root-only pause flag (enrolled machines only). |
| `remove` | yes | Revoke at the broker (signed), then undo the install manifest. Exit 1 if anything is left. |
| `isolate --test` | yes | Verify the loaded rules, then the full discovery self-test. Changes nothing. |
| `cache purge` | yes | Wipe and restart every mirror (only with the isolation rules loaded as generated). |
| `update` | yes | After `./setup.sh update` fast-forwarded the clone: a fresh agent copy + `config/rack.json`, rules re-applied and verified, full self-test, both services restarted, versions before/after. Refuses a runtime or rack-network change. |
| `rack [--json]` | no | Every machine (GET `/machines` with a device-flow user token; org members): owner, status, labels, versions, current/outdated, last seen. |

Exit codes: 0 ok, 1 problem/failed, 2 usage, 3 refused by a safety guard.

Layout: `src/main.ts` routes; `src/commands.ts` wires the machine commands to `@sdrr/agent`; `src/machine.ts` is the one door to the system (`Sys.machine`), faked in tests (`test/machine.ts`); `src/rack.ts` merges `config/rack.json` with this machine's values (the agent's `buildAgentConfig`). Every command that loads the config refuses an `agent.json` carrying a rack setting.
