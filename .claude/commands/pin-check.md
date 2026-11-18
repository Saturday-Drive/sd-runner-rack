---
description: Audit every pinned dependency (image digests, tarball checksums, runtime releases, action SHAs, the actions/runner version and its 63-day deadline) against upstream. Usage /pin-check [path].
---

Launch the `supply-chain-auditor` agent (scoped to `$ARGUMENTS` if a path was given). When it returns, re-check any **mismatch** or **unpinned** finding yourself (open the line, and re-fetch the upstream checksum if it's cheap) before reporting it. Present its table and the action items, most urgent first. Don't change any pin without Nico's go-ahead; pin changes go in their own reviewed commit.
