---
name: sdrr-bench
description: How to work with sd-runner-rack's M2 benchmark harness (bench/) — the subcommand order, which steps need root and therefore Nico, how to prepare s5 (stop live runners, credentials, Wi-Fi noise), sessions and the results layout, what counts as eligible, tests, and how results flow into docs/PERFORMANCE.md. Load when running, changing, debugging or reviewing anything in bench/, or planning a benchmark session.
---

# The M2 benchmark harness

Spec: `docs/TEST-PLAN-M2.md`. Code: `bench/` — standard-library Python 3, no pip installs.

## Layout
- `bench.py` — CLI. `benchlib/core.py` (config, matrix, one cell = fresh hardened container, result JSON), `benchlib/host.py` (profile, cgroup sampling, LAN targets for W6), `benchlib/summary.py` (tables + decision rule).
- `container/runsteps.py` (runs workload steps inside the job container), `container/selftest.py` (W6 discovery self-test, inside the container).
- `isolation/sdrr-bench.nft` — layer-1 rules for bridge `sdrr-bench`, table `inet sdrr_bench`. Idempotent load.
- `images/base.Dockerfile` — one image for every workload (Node 20/22, pnpm, yarn, PHP 8.2, fio). Base pinned by digest; Node by SHA-256 (no GPG yet; M5 must add it).
- `setup/install-runtimes.sh` — pinned gVisor (`runsc`, `runsc-tuned`) and Kata (`kata-qemu`, `kata-clh`) registered as Docker runtimes; `install` / `status` / `uninstall`.
- `config.example.json` (committed) → copy to `config.json` (gitignored; set `lan_hosts` / `lan_names` for that network).
- `tests/test_bench.py` — `python3 -I -m unittest discover -s bench/tests`.
- Workdir `~/sdrr-bench` (profile, bare mirrors of the pinned repos, scratch, logs).

## Workloads (Saturday Drive repos at pinned commits)
W1 nf-four `verify (linux)` CI job · W2 ninja-forms JS build + Jest · W3 disk micro-benchmarks · W4 ninja-forms PHP lint + unit tests (one PHP version) · W5 start-up/teardown · W6 isolation self-test.

## Order (and who runs what)
| Step | Command | Root? |
|---|---|---|
| 1 | `python3 bench/bench.py profile` | no |
| 2 | `python3 bench/bench.py prepare` | no (needs docker group + repo credentials) |
| 3 | `sudo bench/setup/install-runtimes.sh install` | **Nico** |
| 4 | `sudo python3 bench/bench.py isolate apply` | **Nico** |
| 5 | `sudo python3 bench/bench.py selftest` — W6 under every runtime. W6 also runs first in every `run`/`seed`, and a runtime whose W6 fails runs no workloads (runc may fail only `kernel_identity`) | **Nico** (isolation check needs root) |
| 6 | `sudo python3 bench/bench.py seed W1 W2 W4` | **Nico** |
| 7 | `sudo python3 bench/bench.py --session <s> run` (resumable; `--session` goes before the subcommand) | **Nico** |
| 8 | `python3 bench/bench.py --session <s> summarize` → `bench-analyst` agent → `docs/PERFORMANCE.md` findings + markers | no |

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
- Keep it stdlib-only and keep the hardened `docker run` flags identical to SANDBOX.md (the `isolation-auditor` agent checks this).
- New result fields → bump nothing silently: keep `schema: 1` compatible or bump it and teach `summary.py` both.
- Add/adjust a test in `bench/tests/test_bench.py` for any logic change, and run it.
- If the change alters what the docs say (commands, workloads, paths), update TEST-PLAN-M2.md in the same change.
