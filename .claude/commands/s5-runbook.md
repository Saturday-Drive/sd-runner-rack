---
description: Produce the exact, copy-pasteable command list for an M2 benchmark session on s5 (or another Ubuntu test box), marking which machine each command runs on and which need Nico's sudo. Usage /s5-runbook [steps, e.g. "selftest only" | "full" | "resume <session>"].
---

Scope: `$ARGUMENTS` (empty = full session).

This is the **M2 benchmark** only. For setting up and testing the rack itself on s5 (`./setup.sh`, enroll, the agent, isolation checks, remove), use `/s5-setup`. If both are planned, run the bench session first (MANUAL-CHECKLIST step 7.1: it picks the default runtime) and say so in the runbook.

1. Load the `sdrr-bench` skill and recall the project memory about s5 (address, live runners, network quirks).
2. Check the local state first (don't guess): `git status` (is `bench/` committed and pushed so s5 can pull it?), `bench/config.example.json` vs `bench/config.json`, whether `bench/setup/install-runtimes.sh` exists.
3. Write the runbook as numbered blocks, each headed **[WSL]** or **[s5]** and **(Nico, sudo)** where root is needed:
   - reachability check (and the `ipconfig.exe` hint if s5 moved networks),
   - get the code onto s5 (git pull of the pushed branch; never scp tokens),
   - credentials for the private pinned repos: **ask Nico** how he wants it done — leave a placeholder, don't invent one,
   - stop the live `actions.runner.*` units (list them first), leave `devicerack-rc` alone,
   - profile → prepare → install runtimes → isolate apply → selftest → seed → run → summarize,
   - restart the live runner units and confirm they're active,
   - remove the bench rules/runtimes if Nico wants s5 back to its normal state.
4. Include the expected output to check at each gate (e.g. "isolation: loaded", W6 `fail: 0` per runtime) and what to do if a gate fails (stop; don't continue to the next step).
5. Don't run any of the s5 commands yourself.
