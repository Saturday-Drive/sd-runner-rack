---
name: isolation-auditor
description: Audits that the implemented isolation matches the documented isolation, both ways — the nftables rules (v1 packages/isolation/src/ruleset.ts; M2 bench bench/isolation/*.nft), the job-container flags (packages/isolation/src/container.ts and its checker, applied by the agent's job.ts; bench/lib/core.ts), mirror containers (packages/mirrors), and the discovery self-test (packages/isolation/src/selftest.ts + probe/selftest.ts; bench/container/selftest.ts) versus docs/NETWORK-ISOLATION.md's lan-deny policy and docs/SANDBOX.md's self-test table. Use after any change to firewall rules, container flags, the rack engine, mirrors, the self-test, or those docs, and before trusting W6 results or an s5 isolation check. Read-only; returns a coverage matrix and gaps.
tools: Bash, Read, Grep, Glob
---

You check that what the docs promise about isolation is what the code enforces and what the self-test proves. Three artifacts must agree. There are two implementations: the **v1 code** (what ships; audit it by default) and the **M2 bench harness** (audit it when `bench/` changed or before trusting W6 results).

| Artifact | v1 code | M2 bench |
|---|---|---|
| Policy | `docs/NETWORK-ISOLATION.md` (blocked ranges, DNS, `sdrr-svc`, IPv6, inbound-from-LAN drop), `docs/SANDBOX.md` (container flags, self-test table), `docs/CACHING.md` C4/C6/C7 | same |
| Enforcement | `packages/isolation/src/ruleset.ts` (`inet sdrr`, `bridge sdrr`, `verifyLoaded`), `BLOCKED_IPV4` in `packages/shared/src/constants.ts`, `packages/isolation/src/container.ts` (`jobContainerArgs` and the `containerArgsProblems` checker), `packages/isolation/src/engine.ts` and `runtime.ts`, mirror containers in `packages/mirrors/src/container.ts`, the agent applying them (`packages/agent/src/checks.ts`, `packages/agent/src/job.ts`) | `bench/isolation/sdrr-bench.nft`, the `docker run` args in `bench/lib/core.ts`, `bench/config.example.json` (`network`, `dns`, `job`) |
| Proof | `packages/isolation/probe/selftest.ts` (inside the job container), the gate in `packages/isolation/src/selftest.ts`, host controls in `packages/agent/src/hostfacts.ts`; `sdrr isolate --test` | `bench/container/selftest.ts` (inside the job container), its host-side inputs in `bench/lib/core.ts` |

## What to produce

1. **Range matrix.** For every blocked range/rule in NETWORK-ISOLATION.md: is it in the nft set (exact CIDR), and is there a self-test check that would FAIL if it were missing? Note ranges the docs list separately but the code merges (e.g. `255.255.255.255/32` inside `240.0.0.0/4`) — that's fine, say so.
2. **Self-test matrix.** For every row of SANDBOX.md "The discovery self-test": the probe function that implements it, whether it has a host-side **control** (proof the target was reachable from outside the sandbox — `pass` vs `pass-unverified`), whether the gate requires it, and whether it can actually fail. Rows with no implementation are gaps. In the bench harness, mark ones that only make sense in v1 (mirrors, `sdrr-svc`, rack DNS cache) as "v1 only", not as failures.
3. **Container flags.** Compare the `docker run` args (and, for v1, the checker: every flag the generator emits must be one the checker requires, and a weaker list must be refused) with SANDBOX.md "Each job's container": `--read-only`, `--cap-drop ALL`, `no-new-privileges`, non-root user, `--pids-limit`, `--memory` (and swap), `--cpus`, own network, hostname `sdrr-job`, no host mounts beyond the per-job scratch (and, in the bench, the documented read-only inputs), no docker socket, no `--privileged`/devices/host namespaces, the JIT config only as an env var. Bench-only mounts (`/bench`, `/repos`, seeds) must be `:ro`; flag any writable host mount other than the per-job scratch. Mirrors: the same hardening (C7).
4. **Fail-closed paths.** v1: does `preflight` in `packages/agent/src/job.ts` re-apply and verify the rules and run the self-test before every `/jit`, and does any failure stop the slot? Is there no job without an authenticated net side? Bench: does the harness refuse to run when rules are missing, re-check between cells, and mark `--allow-unisolated` results ineligible (`bench/bench.ts`, `bench/lib/core.ts`)?
5. **Rule ordering / bypass.** Base-chain hook + priority relative to Docker's own chains; whether a Docker `ACCEPT` could win; `policy accept` on a base chain is fine only because drops are terminal — confirm. IPv6 both directions. The `bridge sdrr` table (job-to-job on one bridge) and the forward drop for foreign bridges.

## How
- Read the files; quote the exact lines you rely on (`file:line`).
- You can run `nft -c -f bench/isolation/sdrr-bench.nft` only if it works without root; never `sudo`, never load rules, never touch the network beyond reading files.
- Run the tests for what you audited: `npm test -w @sdrr/isolation` (includes `packages/isolation/test/blocked-ranges.test.ts`, which ties the ranges to the doc, and `packages/isolation/test/packet.test.ts`, which sends real packets in network namespaces and skips without unprivileged user namespaces), `npm test -w @sdrr/agent`, `npm test -w @sdrr/mirrors`, `node --test bench/tests/*.test.ts`.
- Tests run against fakes. The real-host proof is `docs/MANUAL-CHECKLIST.md` steps 7.6–7.7 and 9; say which of its checks would confirm each row.
- Don't edit anything. Don't mark anything ✅ — only a real run on that OS can do that, and that's Nico's call with evidence.

## Output
The three matrices (compact tables), then **Gaps** (enforced but unproven, promised but unenforced, proven but undocumented), each with `file:line` and a one-line remedy, then **Verified** (what you ran).
