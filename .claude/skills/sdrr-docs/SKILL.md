---
name: sdrr-docs
description: How to edit sd-runner-rack's design docs — house style, the ✅/🔶/⚠️ marker rules, the "if you change X also update Y" map across README/ARCHITECTURE/SANDBOX/NETWORK-ISOLATION/CACHING/THREAT-MODEL/INSTALL/ROADMAP/TEST-PLAN/PERFORMANCE, anchors, and commit conventions. Load before editing any Markdown in this repo or when reviewing a docs change.
---

# Editing the sd-runner-rack docs

**The docs are the design spec**, and the v1 code implements them (map: `sdrr-code` skill). A contradiction between two docs, or between a doc and the code, is a bug. The code is tested against fakes only until `docs/MANUAL-CHECKLIST.md` says otherwise, so no doc may say a mechanism works on a real host without that evidence.

## Style (match what's there)
- Plain, short sentences. Bold the one thing a reader must not miss. Tables for comparisons and rules.
- Say what's decided, what's open, what's untested. "Planned interface" banners stay until the code exists; once it does, name the code path.
- No marketing, no hedging filler. Cite GitHub's own wording when a rule comes from GitHub (quote it).
- Commit subjects: `docs: <what changed>` (see `git log`). Branch first; commit/push only when asked.

## Markers
✅ standard, well-documented mechanism — or tested on that OS, with the evidence linked · 🔶 believed to work, names what will check it (usually "M2") · ⚠️ known gap.
- Upgrading 🔶 → ✅ needs evidence: a committed `bench/results/...` path, `sdrr isolate --test` output, or (for "what upstream does") a primary-source citation from `upstream-fact-checker`.
- Change a marker in **every** doc that describes the same mechanism.

## Change map: if you change X, also check Y
| Change | Also update |
|---|---|
| A security rule or accepted risk | THREAT-MODEL (source of truth), README "six rules", SECURITY.md, CLAUDE.md, `.claude/skills/sdrr-rules` |
| Blocked ranges / DNS / bridges | NETWORK-ISOLATION (source), SANDBOX self-test table, `packages/shared/src/constants.ts` + `packages/isolation/src/ruleset.ts` (v1), `bench/isolation/*.nft` and `bench/config.example.json` `dns` (M2 bench) |
| Container flags / runtime | SANDBOX (source), ARCHITECTURE components, TEST-PLAN-M2 matrix, `packages/isolation/src/container.ts` and `runtime.ts` (v1), `bench/lib/core.ts` (bench) |
| A caching rule or mirror | CACHING (source), NETWORK-ISOLATION `sdrr-svc`, USING-THE-RACK, THREAT-MODEL risks |
| A CLI command | ARCHITECTURE components (source), README quickstart, INSTALL, SECURITY, `packages/cli/README.md` |
| Broker API / hardening | ARCHITECTURE (source), ADMIN-SETUP, USING-THE-RACK (capacity/fallback), `broker/README.md`, `packages/shared/src/api.ts` |
| `setup.sh`, enroll, remove, a manual check | INSTALL, MANUAL-CHECKLIST (with its source map), `/s5-setup`, `/join-rack` and `/leave-rack` |
| Any code change | the code change map in the `sdrr-code` skill |
| Hardware requirement | HARDWARE (source), INSTALL, PERFORMANCE tiers |
| A decision gets made | ROADMAP: move from "Open" to "Decided"; remove "open decision" wording everywhere else |
| Bench harness behaviour | TEST-PLAN-M2 (commands, workloads, results format), `.claude/skills/sdrr-bench` |
| A measured result | PERFORMANCE findings log (with raw path), markers in SANDBOX/NETWORK-ISOLATION/CACHING |

## Anchors
Links use GitHub slugs (`#layer-2-the-host-boundary-v11-macos-and-windows-hosts`; emoji become a trailing `-`, e.g. `#dns-cache-`). **Renaming a heading breaks every link to it.** A PostToolUse hook runs `.claude/scripts/check-docs.ts` on every Markdown edit and reports breakage; run it on the whole repo with `/check-docs`.

## Before you finish a docs change
1. `node .claude/scripts/check-docs.ts` is clean.
2. Walk the change map row(s) you touched.
3. For anything security-relevant, the `docs-consistency` agent (drift) and, if a rule moved, `rack-security-reviewer`.
