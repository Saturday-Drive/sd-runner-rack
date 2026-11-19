---
description: Show where sd-runner-rack stands against docs/ROADMAP.md — current milestone, its "done when" criteria with evidence for each, the manual checklist steps it still needs, open decisions it depends on, and the next concrete steps. Usage /milestone [M1..M6].
---

Milestone: `$ARGUMENTS` (empty = every milestone in one table, then detail for the first whose "Done when" isn't met).

Today's shape: M1 and M3–M5 code is built and tested in CI against fakes; M2's harness is built with WSL dev results only; **nothing has run on a real machine** until `docs/MANUAL-CHECKLIST.md` says so. Check that this is still true, don't assume it.

1. Quote the milestone's Scope, "Done when" and Status from docs/ROADMAP.md.
2. For each "done when" criterion: met / not met / partly, with evidence. Two kinds, kept apart:
   - **CI evidence**: the code and the test that proves it (use the `sdrr-code` skill's rule table; run the area's tests, e.g. `npm test -w @sdrr/agent`, and quote the totals).
   - **Real-host evidence**: a ticked box in `docs/MANUAL-CHECKLIST.md` with its recorded output, or a committed `bench/results/...` path. A criterion that says "works on s5/Ubuntu" is **not met** with CI evidence alone.
3. List the MANUAL-CHECKLIST steps the milestone still needs (the Status column names them), in checklist order, and who does each (Nico, the app manager, an org owner, the Cloudflare admin).
4. List the open decisions (ROADMAP "Open decisions") this milestone feeds or depends on.
5. Check for a HANDOFF.md, open PRs (`gh pr list`), and project memories about the milestone.
6. End with the next 3–5 concrete steps, saying for each who does it (Claude, or Nico because it needs sudo / org rights / s5) and on which machine. For s5 steps, point to `/s5-setup` (setup, isolation, remove) or `/s5-runbook` (M2 bench session).
