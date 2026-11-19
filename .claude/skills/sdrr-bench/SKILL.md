---
name: sdrr-bench
description: How to work with sd-runner-rack's M2 benchmark harness (bench/) — the subcommand order, which steps need root and therefore Nico, how to prepare s5 (stop live runners, credentials, Wi-Fi noise), sessions and the results layout, what counts as eligible, tests, and how results flow into docs/PERFORMANCE.md. Load when running, changing, debugging or reviewing anything in bench/, or planning a benchmark session.
---

# The M2 benchmark harness

Spec: `docs/TEST-PLAN-M2.md`. Code: `bench/` — TypeScript run directly by Node 22.18+ (type stripping: erasable syntax only), no dependencies, no build. Host scripts are bash + jq. **No Python** (project rule).

## Layout
- `bench.ts` — CLI (`--config` / `--session` go before the subcommand). `lib/core.ts` (config, matrix, one cell = fresh hardened container, safe scratch reads, W6 gate inputs, nft/network checks, result JSON), `lib/host.ts` (profile + profile id, cgroup sampling, LAN targets for W6), `lib/summary.ts` (tables + decision rule), `lib/util.ts`.
- `container/runsteps.ts` (runs workload steps inside the job container), `container/selftest.ts` (W6 discovery self-test, inside the container). Run as `/opt/node22/bin/node /bench/<name>.ts`; only `container/` is mounted (read-only), so they're standalone.
- `isolation/sdrr-bench.nft` — layer-1 rules (v2) for bridge `sdrr-bench`, table `inet sdrr_bench`. Idempotent load.
- `bench/images/base.Dockerfile` — one image for every workload (Node 20/22, pnpm, yarn, PHP 8.2, fio, ping). Job user uid/gid **61000**. Base pinned by digest; Node by SHA-256 (no GPG yet; M5 must add it). `python3` there is a workload toolchain package (node-gyp), not project code.
- `setup/install-runtimes.sh` — pinned gVisor 20261102 (`runsc`, `runsc-tuned`) and Kata 3.32.0 (`kata-qemu`, `kata-clh`) registered as Docker runtimes; `install` / `status` / `uninstall`. Needs jq. Tests: `bash bench/setup/test-install-runtimes.sh`.
- `config.example.json` (committed) → copy to `config.json` (gitignored; set `lan_hosts` / `lan_names` for that network). Job user `61000:61000`, W5 `61001:61001` (never a possible host account; `tests/config.test.ts` enforces it).
- `tests/*.test.ts` — `node --test bench/tests/*.test.ts` (fixtures in `tests/fixtures/`, including the Python-era summary output kept as a parity oracle).
- Workdir `~/sdrr-bench` (profile, bare mirrors of the pinned repos, scratch, logs).

## Workloads (Saturday Drive repos at pinned commits)
W1 nf-four `verify (linux)` CI job · W2 ninja-forms JS build + Jest · W3 disk micro-benchmarks · W4 ninja-forms PHP lint + unit tests (one PHP version) · W5 start-up/teardown · W6 isolation self-test.

## Order (and who runs what)
| Step | Command | Root? |
|---|---|---|
| 1 | `node bench/bench.ts profile` | no |
| 2 | `node bench/bench.ts prepare` | no (needs docker group + repo credentials) |
| 3 | `sudo bench/setup/install-runtimes.sh install` | **Nico** |
| 4 | `sudo node bench/bench.ts isolate apply` | **Nico** |
| 5 | `sudo node bench/bench.ts selftest` — W6 under every runtime. W6 also runs first in every `run`/`seed`, and a runtime whose W6 fails runs no workloads (runc may fail only `kernel_identity`) | **Nico** (isolation check needs root) |
| 6 | `sudo node bench/bench.ts seed W1 W2 W4` | **Nico** |
| 7 | `sudo node bench/bench.ts --session <s> run` (resumable; `--session` goes before the subcommand) | **Nico** |
| 8 | `node bench/bench.ts --session <s> summarize` → `bench-analyst` agent → `docs/PERFORMANCE.md` findings + markers | no |

`run`/`seed`/`selftest` refuse to start unless the nft rules are loaded, and stop if they disappear mid-run (fail closed). `--allow-unisolated` is for local dev only; those results are `isolation: "none"` and never eligible.

## Sessions and results
- `bench/results/<session>/<profile-id>/<runtime>/<cache>/<workload>-<n>.json`, default session = today's date. Existing results are skipped, so a matrix can stop and resume.
- **Real sessions are committed** (raw data is the baseline later hardware is compared with). **Dev sessions are not**: run dev work with `--session dev-<anything>` (the only sessions where `--allow-unisolated` is accepted) (or `wsl-dev`); `bench/.gitignore` ignores `results/dev-*/` and `results/wsl-dev/`.
- The WSL dev box (profile `618c64e1e795`, i7-13800H) never produces eligible results.

## s5 (the T1 test box)
- See the project memory for host details. Ubuntu 26.04, i7-7500U 2c/4t, 7.1 GiB, **Wi-Fi only** → keep network-bound phases separate; compare runtimes on C1/C2.
- It runs **live runners** (New0/deviceRack, New0/appNow). Before benchmark runs Nico stops every `actions.runner.*` unit (`systemctl list-units 'actions.runner.*'`) and starts them again after. Leave the `devicerack-rc` tmux session alone.
- Private repos need credentials on s5: ask Nico how. Never copy tokens from WSL.
- Use the `/s5-runbook` command to produce the exact command list for a session.

## Changing the harness
- Keep it dependency-free and keep the hardened `docker run` flags identical to SANDBOX.md (the `isolation-auditor` agent checks this).
- New result fields → bump nothing silently: keep `schema: 1` compatible or bump it and teach `lib/summary.ts` both.
- Every change ships with tests in `bench/tests/*.test.ts` (a fix gets a test that fails without it), and you run them: `node --test bench/tests/*.test.ts`.
- If the change alters what the docs say (commands, workloads, paths), update TEST-PLAN-M2.md in the same change.
