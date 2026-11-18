# @sdrr/agent

The root `sdrr-agent` service on each enrolled machine: checks isolation, runs the self-test, asks the broker for one JIT config per slot, runs one job per fresh container, wipes it, spools and uploads `_diag` logs in the background.

Milestone: M4 (docs/ROADMAP.md). Placeholder until that milestone lands.
