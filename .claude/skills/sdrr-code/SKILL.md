---
name: sdrr-code
description: Map of sd-runner-rack's v1 code — what each package and directory owns (packages/shared, cli, agent, isolation, scanner, mirrors, broker/, images/, config/, setup.sh, bench/, test/e2e), the trust boundaries between them (root agent vs sdrr-agent-net over the unix socket, broker vs machine keys, the runtime-neutral shared contract), where each hard rule is enforced in code, how to test each area, and the "change X → also update Y" map for code. Load before reading, changing or reviewing any code outside .claude/.
---

# The v1 code: where things are and what must stay true

v1 is built (PRs #1–#24) and tested in CI against fakes. **Nothing has run on a real machine yet**: GitHub App setup, the broker deploy, publishing `config/rack.json` and every s5 check are Nico's, in order, in `docs/MANUAL-CHECKLIST.md`. Until a step there is done, say "tested against fakes", never "works".

Design source of truth stays in `docs/` (`docs/ARCHITECTURE.md` "Implementation layout", "Trust boundaries", "One rack configuration"). Load `sdrr-rules` before changing anything security-relevant, `sdrr-docs` before editing Markdown.

## Package map

TypeScript (strict, ESM) run directly by Node 22.18+ (type stripping: erasable syntax only), npm workspaces, exact pins in `package-lock.json`, installed with `npm ci --ignore-scripts`.

| Path | Owns | Read first |
|---|---|---|
| `packages/shared` | **The contract**: broker API types + strict validators (`api.ts`), machine request signing (`signing.ts`), agent IPC protocol (`ipc.ts`), status file (`agent-status.ts`), rack config hash and standing (`rack-config.ts`), runner-group schema, labels, constants (paths, bridges, `BLOCKED_IPV4`, job uids) | `packages/shared/src/index.ts` |
| `packages/cli` | The `sdrr` command a person runs; `machine.ts` is its one door to the system (faked in tests) | `packages/cli/README.md` |
| `packages/agent` | Root `sdrr-agent` (`main.ts`, `agent.ts`, `job.ts`), net side `sdrr-agent-net` (`net-main.ts`), the socket (`ipc.ts`), enroll/remove (`enroll.ts`, `ops.ts`, `install/`) | `packages/agent/src/index.ts` (module map) |
| `packages/isolation` | nft rules + verifier (`ruleset.ts`), hardened job `docker run` args + checker (`container.ts`), rack engine (`engine.ts`), runtimes (`runtime.ts`), self-test gate (`selftest.ts`) and the in-container probe (`probe/selftest.ts`) | `packages/isolation/README.md` |
| `packages/mirrors` | Warm-start layers: flavors contract, mirror catalog, sdrr-svc network plan, mirror configs and container args, cache purge, the (off) GitHub cache mirror | `packages/mirrors/README.md` |
| `packages/scanner` | `sdrr scan` (ported from deviceRack); `guards.ts` refuses without a person | `packages/scanner/src/guards.ts` |
| `broker/` | Cloudflare Worker + D1 + R2 + 5-min cron. The only holder of the GitHub App key | `broker/README.md` |
| `images/` | Job image flavors (`flavors.Dockerfile`, `flavors.json`; `wp` = WordPress integration tests: pins `images/wp/versions.txt` (latest, previous, minimum, plus the golden E2E matrix's exact versions) checked by `images/wp-pins.sh`, job helpers `images/wp/wp-db`, `wp-test-setup`, `wp-tests-config`, build-time `images/wp/bake-db.sh`; `wp-e2e` = browser E2E on top of `wp`: Cypress and Chrome for Testing fetched by `images/wp-e2e/fetch-e2e.sh`, the toolkit snapshot installed from `images/wp-e2e/toolkit.package-lock.json` (written by `images/wp-e2e/lock-toolkit.sh`), job helper `images/wp-e2e/wp-e2e-setup` with `router.php`; the snapshots come in as named build contexts), verified toolchain fetch (`fetch-toolchains.sh`, pinned keys in `images/keys/`; Node, Composer, wp-cli, `gh`), the read-only tool cache for `setup-node` (`toolcache.sh`), runner pin bumps (`update-runner.sh`), the digest-pins PR writer (`open-pin-pr.sh`; the rewrite is `config/bump-pins.ts`), mirror images (`images/mirrors/`) | `.github/workflows/images.yml` |
| `config/` | `rack.json` (the one rack configuration; version 0 = unpublished), `rack.draft.json` (every setting but `broker_url`; read only by `publish-rack.ts`, the one-step admin publish), `runner-group.json` (what the watchdog enforces; `group_id: null` = paused), and their tests | `config/rack.test.ts`, `config/rack-draft.test.ts` |
| `setup.sh` | Per-machine guided setup in bash (Node is verified/installed here, then the CLI). Root runs a root-owned copy of the code, never the working tree | `test-setup.sh` |
| `test/e2e` | CLI + both agent processes + the real broker in-process, fake GitHub and fake machine | `test/e2e/rack.test.ts` |
| `bench/` | The M2 benchmark harness (separate from v1 code; `sdrr-bench` skill) | `bench/bench.ts` |
| `wp/workflows` | Templates for nf-workflows (WP-TESTING rollout step 5, never run here): the reusable rack workflows `rack-unit.yml` (img-php) and `rack-integration.yml` (img-wp, WP_UnitTestCase, rack only), an example caller, `CODEOWNERS.example`, and `check-rack-workflow.ts`, which refuses a workflow breaking a WP-TESTING 2.2 rule (minimal strict YAML subset parser, no dependency) | `wp/workflows/README.md` |

## Trust boundaries (don't blur them)

- **Root agent vs net side.** `sdrr-agent` (root) does nft, the engine, containers, scratch, mirrors; it **never** talks to the broker or parses a broker response, and holds only the machine key's public half (`agent.json`). `sdrr-agent-net` (locked `sdrr-agent` user, no capabilities) holds the machine key and the signed broker client. They meet only on the unix socket (`packages/agent/src/ipc.ts`): the peer proves the machine key on a fresh nonce, every line is validated by `packages/shared/src/ipc.ts`, 64 KiB max, anything off closes the link. **No authenticated net side: no JIT, no job.** The JIT config crosses only this socket, in memory.
- **Broker vs machines.** The App key exists only in the broker. A machine's Ed25519 key can only sign requests for itself (`/jit`, `/heartbeat`, `/logs`, its own revoke); the broker picks group, name and labels. Every GitHub call goes through the allowlist in `broker/src/github.ts`.
- **Shared contract stays runtime-neutral.** `packages/shared` runs in Node and in the Worker: no `node:*` imports, no `Buffer`/`process`. `npm run typecheck` checks it a second time with `packages/shared/tsconfig.contract.json` (WebWorker lib, no Node types).
- **One rack configuration.** `config/rack.json` is the only source of rack settings; `agent.json` holds only machine values (`LOCAL_FIELDS` in `packages/agent/src/config.ts`), and agent and CLI refuse anything else. Broker and machine compare the same content hash; a mismatch is `outdated` (409), not a refusal.
- **Root runs a root-owned snapshot**, never the checkout under `/home` (unit `ProtectHome`, code under `/opt/sdrr`). Don't add a root path that executes or reads code from the working tree.

## Where each hard rule is enforced

| Rule | Code | Proved by |
|---|---|---|
| Never plain runc | `packages/isolation/src/runtime.ts` (`assertRackRuntime`, `isRuncName`); `packages/mirrors/src/container.ts` refuses it too | `packages/isolation/test/engine.test.ts`, `packages/isolation/test/container.test.ts`, `packages/mirrors/test/configs-container.test.ts` |
| Hardened job container | `jobContainerArgs` + `containerArgsProblems` in `packages/isolation/src/container.ts` (the agent refuses weaker args) | `packages/isolation/test/container.test.ts` |
| LAN deny, DNS only via rack cache | `packages/isolation/src/ruleset.ts` (`inet sdrr`, `bridge sdrr`, `verifyLoaded`), `BLOCKED_IPV4` in `packages/shared/src/constants.ts` | `packages/isolation/test/ruleset.test.ts`, `packages/isolation/test/blocked-ranges.test.ts` (ties to NETWORK-ISOLATION), `packages/isolation/test/packet.test.ts` (real packets, netns) |
| Fail closed before every JIT | `preflight` in `packages/agent/src/job.ts` (rules re-applied and verified via `checks.ts`, self-test, disk, image, runner deadline) | `packages/agent/test/job.test.ts`, `packages/agent/test/agent.test.ts` |
| Self-test gate | `packages/isolation/src/selftest.ts` (`requiredChecks`, `selftestProblems`), probe in `packages/isolation/probe/selftest.ts` | `packages/isolation/test/selftest-gate.test.ts`, `packages/isolation/test/probe.test.ts` |
| E2E (`img-wp-e2e`) only from the 8 GB RAM class (fail closed) | `FLAVOR_MIN_RAM_CLASS_GB`, `flavorRamProblem`, `deriveLabels` in `packages/shared/src/labels.ts`; `/jit` (`labelsAllowedFor`) and `/capacity` in `broker/src/app.ts`; `imagesFor` in `packages/agent/src/main.ts` and enroll in `packages/cli/src/commands.ts`; the live-RAM JIT check (`labelRamProblems`) in `packages/agent/src/job.ts`; doctor check `e2e`; `actions/pick-runner/pick.sh` refuses `img-wp-e2e` with `sd-rack-small` or a smaller `ram-<n>gb` | `packages/shared/test/labels.test.ts` (6.6/6.7 GiB boundary), `broker/test/jit.test.ts`, `broker/test/capacity-logs.test.ts`, `packages/agent/test/job.test.ts`, `packages/agent/test/index.test.ts`, `packages/cli/test/commands.test.ts`, `packages/cli/test/doctor.test.ts`, `actions/pick-runner/test-pick-runner.sh` |
| Ephemeral + SSD scratch, never tmpfs | `packages/agent/src/scratch.ts`; `RAM_FS` check in `packages/agent/src/job.ts` | `packages/agent/test/job.test.ts` |
| Job uids above UID_MAX | `JOB_USER` / `RUNNER_USER` in `packages/shared/src/constants.ts`; images | `packages/shared/test/misc.test.ts`, `packages/mirrors/test/flavors-dockerfiles.test.ts`, `bench/tests/config.test.ts` |
| Opt-in only (person at a TTY, or an attended Claude Code session on this machine; not CI) | `packages/scanner/src/guards.ts`; enroll preflight in `packages/agent/src/enroll.ts` with `packages/agent/src/attended.ts` (`--claude`: the /proc ancestor check); `setup.sh` refuses before sudo (`check_person`, `claude_problems`, `find_askpass`); `.claude/hooks/sdrr-guard.ts` (permission mode, wrappers, dirty clone, remote, sudo password) and its fail-closed entry `.claude/hooks/sdrr-guard.sh` (no Node with TypeScript) | `packages/scanner/test/scan.test.ts`, `packages/agent/test/enroll-ops.test.ts`, `packages/agent/test/attended.test.ts`, `packages/cli/test/commands.test.ts`, `test-setup.sh`, `.claude/tests/guard.test.ts`, `.claude/tests/guard-wrapper.test.ts` |
| Broker never edits the runner group | allowlist in `broker/src/github.ts`; `broker/src/watchdog.ts` stops minting on drift or staleness | `broker/test/github.test.ts`, `broker/test/watchdog-store.test.ts`; `broker/test/helpers/fake-github.ts` flags any group write |
| No secrets in logs / JIT never on disk | `packages/agent/src/redact.ts`, `packages/agent/src/spool.ts`; server-side redaction in `broker/src/logs.ts` | `packages/agent/test/broker-spool.test.ts`, `packages/agent/test/split.test.ts`, `broker/test/capacity-logs.test.ts` |
| Pinned downloads, remove undoes enroll | pins in `packages/agent/src/install/pins.ts`; steps + undo actions in `packages/agent/src/install/steps.ts` and `manifest.ts`; `setup.sh` Node via gpgv + SHA-256 from `images/flavors.Dockerfile`; `images/fetch-toolchains.sh` | `packages/agent/test/install.test.ts` (byte-for-byte clean after remove), `packages/agent/test/pins.test.ts`, `test-setup.sh`, `images/test-fetch-toolchains.sh` |
| wp flavor: MariaDB socket only, never tmpfs, never root; WordPress pinned by our SHA-256 (golden matrix input: only `current` and `WordPress/WordPress#x.y.z`, from a file the person fetched); a null-digest flavor never runs | `images/wp/mariadb.cnf`, `images/wp/wp-db`, `images/wp-pins.sh`; `draftProblems` in `config/publish-rack.ts`, `currentPins` in `config/bump-pins.ts`, `flavorImage` | `images/test-wp-db.sh`, `images/test-wp-test-setup.sh`, `images/test-wp-pins.sh`, `packages/mirrors/test/wp-flavor.test.ts`, `config/rack-draft.test.ts`, `config/bump-pins.test.ts`; built image: `images/test-flavors-runtime.sh`, `images/test-wp-smoke.sh` |
| wp-e2e flavor: web server on 127.0.0.1 only, as the job user, never tmpfs; Cypress and Chrome by our SHA-256 plus the server's published digest; toolkit only via `npm ci --ignore-scripts` from a lock that matches the snapshot; no workflow template; null digest never runs | `images/wp-e2e/wp-e2e-setup`, `images/wp-e2e/fetch-e2e.sh`, the `e2e-toolkit` stage in `images/flavors.Dockerfile`; the flavor contract as for wp | `images/test-wp-e2e-setup.sh`, `images/test-fetch-e2e.sh`, `packages/mirrors/test/wp-e2e-flavor.test.ts` (`lockProblems`), `config/bump-pins.test.ts`; built image: `images/test-flavors-runtime.sh`, `images/test-wp-e2e-smoke.sh` (real Cypress runs) |
| Mirrors (C1–C9) | `packages/mirrors/src/` (catalog, configs, container, purge); mirror ports in the ruleset | `packages/mirrors/test/` |
| GitHub cache mirror image: fixed GitHub hosts, own address, jobs only, no redirects, whole objects only; null digest never pinned by the bot | `packages/mirrors/src/cache-mirror-server.ts`, `images/mirrors/cache-mirror.Dockerfile` (+ `.dockerignore`), `catalogPins` in `config/bump-pins.ts` | `packages/mirrors/test/cache-mirror-server.test.ts`, `packages/mirrors/test/cache-mirror-image.test.ts`, `config/bump-pins.test.ts`, `images/test-open-pin-pr.sh`; built image: `packages/mirrors/test/runtime.test.ts` |
| Locked net user, socket perms, unit hardening | `packages/agent/src/account.ts`, `packages/agent/src/ipc.ts`, unit text in `packages/agent/src/install/steps.ts` | `packages/agent/test/split.test.ts` |

Tests prove the code against fakes. Each 🔶 in the docs still needs its MANUAL-CHECKLIST step on s5.

## How to test each area

| Area | Command |
|---|---|
| Everything CI runs | `npm ci --ignore-scripts && npm run typecheck && npm test`, then the rows below |
| One workspace | `npm test -w @sdrr/agent` (or `@sdrr/shared`, `@sdrr/cli`, `@sdrr/isolation`, `@sdrr/mirrors`, `@sdrr/scanner`, `@sdrr/broker`) |
| Config + e2e | `node --test config/*.test.ts` · `node --test test/e2e/*.test.ts` |
| setup.sh | `bash test-setup.sh` (temp root, fake commands, throwaway key; no root, no network) |
| Images (offline) | `bash images/test-check-lib.sh`, `bash images/test-fetch-toolchains.sh`, `bash images/test-toolcache.sh`, `bash images/test-update-runner.sh`, `bash images/test-open-pin-pr.sh`, `bash images/test-php-setup.sh`, `bash images/test-wp-pins.sh`, `bash images/test-wp-db.sh`, `bash images/test-wp-test-setup.sh`, `bash images/test-fetch-e2e.sh`, `bash images/test-wp-e2e-setup.sh`; `images/test-flavors-runtime.sh`, `images/test-wp-smoke.sh` and `images/test-wp-e2e-smoke.sh` need built images (CI `images.yml`; wp-e2e builds with `--build-context wp-e2e-toolkit=wp/e2e/toolkit --build-context wp-e2e-data=wp/e2e/data`) |
| Bench | `node --test bench/tests/*.test.ts`, `bash bench/setup/test-install-runtimes.sh` |
| WP rack workflow | `node --test wp/workflows/check-rack-workflow.test.ts wp/workflows/rack-integration.test.ts` (in `npm test`), `node wp/workflows/check-rack-workflow.ts wp/workflows/rack-unit.yml wp/workflows/rack-integration.yml` |
| Kit + docs | `node --test .claude/tests/*.test.ts`, `node .claude/scripts/check-docs.ts` |

Never root, never the network, never the real Docker in tests: every package has fakes (`packages/agent/test/fakehost.ts`, `packages/cli/test/machine.ts`, `broker/test/helpers/`). `packages/isolation/test/packet.test.ts` needs unprivileged user namespaces and skips without them. A fix gets a test that fails without it; a guard gets a negative case.

## Change map: if you change X, also update Y

| Change | Also update |
|---|---|
| Broker API shape (`packages/shared/src/api.ts`) | `broker/src/app.ts`, the agent client (`packages/agent/src/broker.ts`), the CLI if it shows it; ARCHITECTURE "Broker API (draft)" table and `broker/README.md` endpoints; `packages/shared/test/contract.test.ts`, `broker/test/contract.test.ts`, e2e |
| Anything in `packages/shared` | Keep it runtime-neutral (`npm run typecheck`); bump consumers' exact workspace versions if needed (`config/workspace-deps.test.ts`) |
| IPC message (`packages/shared/src/ipc.ts`) | both sides in `packages/agent/src/ipc.ts`; `packages/shared/test/rack-ipc.test.ts`, `packages/agent/test/split.test.ts`; ARCHITECTURE "Trust boundaries" |
| Status file (`packages/shared/src/agent-status.ts`) | writer in `packages/agent/src/state.ts` (the net side writes the file), reader in the CLI `status`; `packages/agent/test/status-contract.test.ts` |
| Blocked ranges / DNS / bridges | `packages/shared/src/constants.ts`, `packages/isolation/src/ruleset.ts`, the probe; NETWORK-ISOLATION (source), SANDBOX self-test table; `isolation-auditor` |
| Job container flags / runtime | `packages/isolation/src/container.ts` (args **and** checker), `runtime.ts`, `engine.ts`, pins in `packages/agent/src/install/pins.ts`; SANDBOX (source) |
| An install step | its undo action (`packages/agent/src/install/manifest.ts`), INSTALL "What sdrr enroll installs", MANUAL-CHECKLIST step 13; `packages/agent/test/install.test.ts` |
| A pin (apt key, runtime, image digest, Node, runner) | `supply-chain-auditor` / `/pin-check`; image digests move only via `config/bump-pins.ts` (the `bot/image-digests` PR: flavors.json, `OUR_IMAGE_DIGESTS`, the draft, rack.json, MANUAL-CHECKLIST 6.3; `config/bump-pins.test.ts`), and a new pin file must be added to `PIN_FILES`, `images/open-pin-pr.sh` and the images.yml push exclusions; Node lives in `images/flavors.Dockerfile` and `setup.sh` reads it from there |
| A rack setting | `config/rack.json` (bump `rack_config_version`), schema in `packages/shared/src/rack-config.ts` and `packages/agent/src/config.ts`; the broker bundles it at deploy; `config/rack.test.ts`; ARCHITECTURE "One rack configuration" |
| Runner group expectation | `config/runner-group.json`, `packages/shared/src/runner-group.ts`, `broker/src/watchdog.ts`; ADMIN-SETUP |
| A GitHub call in the broker | the allowlist in `broker/src/github.ts` and `broker/test/helpers/fake-github.ts`; ARCHITECTURE "Broker hardening". Never a runner-group write |
| D1 schema | a **new** file in `broker/migrations/` (never edit an applied one), `broker/src/store.ts`; a MANUAL-CHECKLIST step to apply it before deploy |
| A CLI command | `packages/cli/src/main.ts` / `commands.ts`, `packages/cli/README.md`; `setup.sh` + `test-setup.sh` if exposed there; ARCHITECTURE Components, README, INSTALL |
| `setup.sh` | `test-setup.sh`; INSTALL; MANUAL-CHECKLIST step 8 and `/s5-setup`; `/join-rack` and `/leave-rack` (they drive `--claude`); the `--claude` checks exist twice (`claude_problems` in bash, `packages/agent/src/attended.ts`): change both, test-setup.sh checks the flag lists match |
| A mirror | `packages/mirrors/src/catalog.ts`, `configs.ts`, `network.ts`, mirror ports in the ruleset; CACHING (source), NETWORK-ISOLATION `sdrr-svc` |
| Agent version / behaviour machines must have | `packages/agent/package.json` version, `min_agent_version` in `config/rack.json` |
| A new image flavor | `FLAVORS` in `packages/shared/src/constants.ts` (and its RAM floor, if it needs one, in `FLAVOR_MIN_RAM_CLASS_GB`, `packages/shared/src/labels.ts`), `imagesV` in `packages/agent/src/config.ts`, `images/flavors.json` (digest `null` until a person's first pin PR), images.yml build loop and publish matrix + output, `PUBLISHED_IMAGES` in `config/bump-pins.ts`, `images/test-flavors-runtime.sh`, MANUAL-CHECKLIST 6.2/6.3; CACHING, SANDBOX, USING-THE-RACK flavor lists |
| A WordPress version (`images/wp/versions.txt`) | only via `bash images/wp-pins.sh pin` (or `unpin` for a golden row); the hand-written list in `images/test-flavors-runtime.sh` (`packages/mirrors/test/wp-flavor.test.ts`), WP-TESTING 2.5, CACHING flavor table, USING-THE-RACK, `wp/workflows/README.md` |
| The golden E2E matrix moved (nf-workflows `templates/golden/e2e-matrix.json`, read-only from here) | a person fetches it and runs `bash images/wp-pins.sh suggest images/wp/versions.txt --golden <file>` (the script never fetches it); the printed `unpin`/`pin` commands; the golden list in `packages/mirrors/test/wp-flavor.test.ts`, the golden rows in `images/test-flavors-runtime.sh`, the golden run in `images/test-wp-e2e-smoke.sh` and `images/test-wp-smoke.sh`; WP-TESTING 2.5 (versions, insecure status) |
| A toolkit sync (`wp/e2e/toolkit/package.json` changes) | `bash images/wp-e2e/lock-toolkit.sh`, review the lock diff (versions, `resolved`, install scripts; `EXPECTED_INSTALL_SCRIPTS` in `packages/mirrors/test/wp-e2e-flavor.test.ts`); a new Cypress version also moves `CYPRESS_VERSION` and its two hashes in `images/flavors.Dockerfile` and `cypress_version` in `images/test-flavors-runtime.sh` |
| The Chrome for Testing pin (nothing bumps it or Cypress automatically: check it at every wp-e2e pin PR) | `CHROME_VERSION`, `CHROME_SHA256_X64` and the `--version` check in `images/flavors.Dockerfile`, `chrome_version` in `images/test-flavors-runtime.sh`; WP-TESTING 2.5, CACHING flavor table |
| `wp/workflows/rack-unit.yml`, `rack-integration.yml` or a 2.2 rule | `check-rack-workflow.ts` and a negative case in its test; WP-TESTING 2.2 and rollout step 5; `wp/workflows/README.md`; the copy in nf-workflows (a reviewed PR there) |

After any code change: run the area's tests, then `/rack-review` before a commit or PR.
