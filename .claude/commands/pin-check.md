---
description: Audit every pinned dependency (apt key fingerprints, gVisor/Kata checksums, Node and Composer signatures and checksums, image digests, action SHAs, the actions/runner version and its 63-day deadline) against upstream. Usage /pin-check [path].
---

Launch the `supply-chain-auditor` agent (scoped to `$ARGUMENTS` if a path was given). The pins that ship live in `packages/agent/src/install/pins.ts`, `images/flavors.Dockerfile`, `images/keys/`, `images/mirrors/`, `config/rack.json` and `.github/workflows/`; `setup.sh` reads its Node pin from `images/flavors.Dockerfile`; the bench has its own in `bench/setup/install-runtimes.sh` and `bench/images/base.Dockerfile`.

When it returns, re-check any **mismatch** or **unpinned** finding yourself (open the line, and re-fetch the upstream checksum if it's cheap) before reporting it. Present its table and the action items, most urgent first. Don't change any pin without Nico's go-ahead; pin changes go in their own reviewed commit, with the tests that check them (`packages/agent/test/pins.test.ts`, `images/test-fetch-toolchains.sh`, `test-setup.sh`, `config/rack.test.ts`) run and passing.
