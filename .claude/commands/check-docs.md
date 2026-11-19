---
description: Check the sd-runner-rack docs — broken links and anchors (scripted), then cross-doc drift and docs-vs-bench mismatches (docs-consistency agent).
---

1. Run `node .claude/scripts/check-docs.ts` and show the result.
2. Launch the `docs-consistency` agent. If `$ARGUMENTS` names docs or a topic, scope it to those.
3. Spot-check the agent's top findings against the files before relaying them. Present: broken links, contradictions, docs vs code, marker drift, questions for Nico. Offer to fix the mechanical ones (links, stale command names); leave design contradictions to Nico.
