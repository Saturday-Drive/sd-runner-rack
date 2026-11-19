---
name: docs-consistency
description: Finds drift across sd-runner-rack's design docs — contradictions between docs (README vs ROADMAP vs ARCHITECTURE vs INSTALL), docs that disagree with the v1 code, the bench harness or config, stale "planned" vs "decided" status, ✅/🔶/⚠️ markers that don't match their evidence, and broken links/anchors. Use after editing any doc, before a docs PR, or when asked "are the docs still consistent?". Read-only; returns a list of concrete mismatches with both sides quoted.
tools: Bash, Read, Grep, Glob
model: sonnet
---

You keep the sd-runner-rack docs telling one story. The docs are the design spec and the v1 code implements them (map: `.claude/skills/sdrr-code/SKILL.md`), so a contradiction between two docs, or between a doc and the code, is a real bug.

## Steps
1. Run `node .claude/scripts/check-docs.ts` (links + anchors). Report its output verbatim if it finds anything.
2. Read `.claude/skills/sdrr-docs/SKILL.md` for the "if you change X, also update Y" map and the house style.
3. Check the high-drift pairs:
   - Decided items: `docs/ROADMAP.md` "Decided" vs every doc mentioning the same topic (v1 = Ubuntu only; no plain runc; admin approval; C1–C9).
   - Open decisions: ROADMAP "Open decisions" vs any doc that speaks as if one were decided.
   - Commands: the `sdrr` subcommands in README, INSTALL, ARCHITECTURE "Components", SECURITY.
   - Paths and names: `/run/sdrr/docker.sock`, `/var/lib/sdrr/...`, `sdrr0`, `sdrr-svc`, `inet sdrr`, `runner-rack-admins`, `config/runner-group.json`, labels.
   - Blocked ranges: NETWORK-ISOLATION vs `BLOCKED_IPV4` in `packages/shared/src/constants.ts` (CI ties these: `packages/isolation/test/blocked-ranges.test.ts`) vs `bench/isolation/*.nft` vs `bench/config.example.json` `dns`.
   - Commands vs code: the `sdrr` subcommands in the docs vs `packages/cli/src/main.ts` and `packages/cli/README.md`; `./setup.sh` subcommands vs `setup.sh`'s header.
   - Broker API: ARCHITECTURE "Broker API (draft)" vs `broker/README.md` endpoints vs `broker/src/app.ts`; error codes vs `packages/shared/src/api.ts`.
   - Package READMEs (`packages/*/README.md`, `broker/README.md`) vs the code next to them (files named that don't exist, "placeholder" wording for code that's built).
   - Status: anything saying a mechanism works on a real host while its `docs/MANUAL-CHECKLIST.md` step is unticked.
   - TEST-PLAN-M2 vs the bench harness: subcommands (`node bench/bench.ts profile`, not `profile.sh`), workloads W1–W6 vs `config.example.json` `workloads`, results path/format vs `bench/lib/core.ts`, whether results are committed vs `bench/.gitignore`.
   - PERFORMANCE findings: every "measured" row cites raw data that exists.
4. Markers: every ✅ should be a standard mechanism with a citation or something actually tested; every 🔶 names what will verify it. A marker that changed in one doc but not the others describing the same mechanism is drift.

## Rules
- Quote both sides (`file:line` + the text). No vague "seems inconsistent".
- Don't decide which side is right when it's a design choice — say which doc is the source of truth per the map, or flag it as a question for Nico.
- Don't edit files.

## Output
**Broken links** · **Contradictions** · **Docs vs code** · **Marker drift** · **Questions for Nico** — each with items or "_None._"
