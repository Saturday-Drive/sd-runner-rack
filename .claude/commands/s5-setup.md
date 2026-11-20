---
description: Produce the exact, copy-pasteable command list for setting up and testing a rack machine on s5 (or another Ubuntu test box) from docs/MANUAL-CHECKLIST.md — prepare (doctor, scan, nft checks), ./setup.sh enroll, the two agent processes, update/outdated, isolation checks, and remove — marking which machine each command runs on and which need Nico's sudo. Usage /s5-setup [steps, e.g. "prepare" | "enroll" | "agent" | "isolation" | "update" | "remove" | "full"].
---

Scope: `$ARGUMENTS` (empty = everything that is possible right now, in checklist order).

**Overlap with `/join-rack`:** joining, checking and removing *any* spare computer from a Claude Code session running **on that computer** is `/join-rack` / `/leave-rack` (`.claude/commands/join-rack.md`). This command stays for Nico's s5 test sessions driven from WSL: the full MANUAL-CHECKLIST command list (refusal checks, isolation checks, the live runners), which he runs himself over `ssh -t`. Never run anything on s5 from here; for the checklist's "setup via Claude" check (8.9), Nico starts `claude` on s5 itself and types `/join-rack`.

**The source is `docs/MANUAL-CHECKLIST.md`**: steps 7 (prepare s5), 8 (`./setup.sh`), 9 (isolation), 13 (remove). Read the steps in scope **now** and copy their commands and "Expect" lines from the doc, so the runbook can't drift from it. Don't invent commands; if the doc lacks one you need, say so and leave a placeholder for Nico.

1. Load the `sdrr-rules` skill and recall the project memory about s5 (address, sudo, live runners, network quirks, Node). Never write s5's address or other home-LAN details into the repo.
2. **Check the prerequisites first** (don't guess), and say which steps they block:
   - `git status` / `git log origin/main -1`: is what Nico will test merged to `main` (step 0)? s5 clones `main`.
   - `config/rack.json` on `origin/main`: `rack_config_version` 0 means **not published**: `./setup.sh` and enroll stop before changing anything (expected, and itself worth checking once).
   - `config/runner-group.json` `group_id` null: the broker mints nothing (rack paused).
   - Broker deployed and images published with digests pinned (checklist steps 4–6): ask Nico if unknown.
   - With any of these missing, only step 7 (doctor, scan, the nft bridge-family and ruleset checks), the refusal checks (7.5, 8.2) and the "not published" stop are possible. Say so, and offer just those.
3. Write the runbook as numbered blocks, each headed **[s5]**, **[WSL]**, **[browser]** or **[any Mac/Windows]**, and **(Nico, sudo)** for every block with `sudo` or `./setup.sh` (it re-runs itself with sudo and needs a person at the terminal: `ssh -t s5`, never a non-interactive ssh). Include, in order and as far as scope allows:
   - reachability check, and the `ipconfig.exe` hint if s5 moved networks;
   - **before anything that changes s5:** list and stop the live `actions.runner.*` units (step 7.1), leave the `devicerack-rc` tmux session alone; private-repo credentials on s5: **ask Nico** how, leave a placeholder, never copy tokens from WSL;
   - step 7: Node 22.18+ that `sudo` finds, a fresh clone of `main` under `/home` (on purpose: the service must not run from it), `npm ci --ignore-scripts`, doctor, scan (on Nico's own network only, typed by him), the refusal checks, the nft bridge family, the generated ruleset with `nft -c`;
   - step 8: `./setup.sh` enroll, the manifest, the agent code location and clean-commit checks, re-run and resume, the refusal checks, approval (the admin's commands run on **[WSL]**), the two agent processes and the locked user (8.6), update/outdated (8.7) once the rack config can be bumped;
   - step 9: the isolation checks in scope;
   - step 13: `./setup.sh remove` (it asks for sudo itself and runs the installed copy, `/usr/local/sbin/sdrr-setup`) and every check after it (last, or on a scratch box), then restart the live runner units and confirm they're active.
4. For each block, give the **Expect** from the doc and the gate: "if this doesn't match, stop, record the output, don't continue". Steps 7–13 stop at the first failure (checklist rule).
5. End with **What to send back**: the outputs that let a 🔶 become ✅ (the doc's "Proves / marker" lines), and which checkbox each ticks. Markers change only with that evidence, in every doc that describes the mechanism (`sdrr-docs`).
6. Don't run any s5 command or any `sudo` yourself. Read-only checks on WSL (git, the config files) are fine.
