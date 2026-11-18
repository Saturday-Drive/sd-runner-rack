---
description: Where the M2 benchmark stands — sessions and profiles present, eligible vs excluded runs, what's missing from the matrix, and what the decision rule says so far. Usage /bench-status [session].
---

1. List `bench/results/*/` sessions and their profile ids (`profile.json` → cpu, threads, ram, net). Say which are dev (WSL `618c64e1e795`, `wsl-dev`, `dev-*`) and therefore never count.
2. Run `python3 bench/bench.py summarize`, adding `--session <s>` before `summarize` if a session was given (`python3 bench/bench.py --session <s> summarize`) (`$ARGUMENTS`), and show the output.
3. If any non-dev session exists, launch the `bench-analyst` agent on it and relay its eligibility table, decision-rule walk-through and doubts.
4. Finish with **next step** for Nico: which cells are missing (runtime × cache × workload × repeats from `bench/config.json` or the example), and whether W6 has passed for every runtime yet. Point to `/s5-runbook` for the commands.
