---
description: Check a proposed design or implementation idea against sd-runner-rack's hard rules BEFORE building it. Usage /threat-check <the idea, in a sentence or two>.
---

Idea to check: $ARGUMENTS

If that's empty, ask Nico what he wants to check, and stop.

1. Load the `sdrr-rules` skill.
2. Read the doc sections the idea touches (THREAT-MODEL, SANDBOX, NETWORK-ISOLATION, CACHING, ARCHITECTURE "Broker hardening"); quote the lines that decide it.
3. Answer the five pre-change checklist questions for this idea, one line each.
4. Verdict, in one of three words, and be firm only if you're certain:
   - **Fits** — no rule affected. Note which docs would need updating (`sdrr-docs` change map).
   - **Fits if** — list the exact conditions (e.g. "only if the cache is keyed by GitHub's storage path and served only after GitHub authorizes the lookup — C1").
   - **Breaks rule N** — quote the rule, give the concrete attack (what a malicious job gets), and suggest the closest safe alternative.
5. If the idea is a speed improvement, say what it would gain (measured, or "expected" with reasoning) and remember speed never buys an exception.
