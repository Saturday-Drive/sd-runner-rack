# Architecture

> Design only. Names and APIs may change during implementation.

## Components

| Component | Runs where | Privilege | Job |
|-----------|-----------|-----------|-----|
| **`./setup.sh`** | The machine being set up, from a clone of this repo on it | The person at its terminal (re-runs itself with sudo), or, with `--claude`, Claude Code in an attended session on that machine, each step approved by the person, who types the sudo password into the system askpass window or their own terminal (THREAT-MODEL rule 6) | The guided entry point: checks (terminal or an attended Claude Code session, not CI, Ubuntu 24.04/26.04 x86_64), a verified system-wide Node 22, `doctor`, `enroll`; then `status`, `pause`, `resume`, `test`, `update`, `remove`. Root never runs the clone's files: `install` and `update` check the clone is the person's alone and build a root-owned snapshot of one commit from git's objects (`/opt/sdrr/src/<commit>`) to run from; after enroll, `/usr/local/sbin/sdrr-setup` runs that snapshot's copy for the day-to-day commands. Bash, because it runs before Node exists. See [INSTALL.md](INSTALL.md) |
| **`sdrr` CLI** | Any teammate machine | The person who runs it (enroll asks for elevation) | `doctor`, `scan`, `enroll`, `status`, `pause`, `resume`, `remove`, `isolate --test`, `cache purge`, `update`, `rack` (the admin view of every machine) |
| **`sdrr-agent`** (root side) | Each enrolled machine | root (systemd, `sdrr-agent.service`); on v1.1 hosts, a LaunchDaemon or SYSTEM service | Keeps the firewall rules in place, starts one runner in a fresh sandbox, wipes it, repeats; the mirrors and their quota watchdog. **Never talks to the broker** and doesn't hold the machine key |
| **`sdrr-agent-net`** (network side) | Each enrolled machine | The locked system user `sdrr-agent` (no login, no password, no capabilities, read-only system) | Holds the machine key; the only process that calls the broker (`/jit`, `/heartbeat`, `/logs`); writes the status file. Answers the root side over a local socket |
| **Rack Docker Engine** | The Ubuntu host, or inside the rack VM | A separate instance with a root-only socket | Runs the job containers on bridge `sdrr0` |
| **Rack VM** (v1.1, macOS and Windows only) | Lima (macOS) or Hyper-V (Windows) | A Linux VM owned by the agent; no shared folders | Hosts the rack Docker Engine; rebuilt weekly |
| **Job container** | Rack Docker Engine, under gVisor or a micro-VM (never plain runc) | Hardened, non-root, its own namespaces, created fresh for each job | Runs the GitHub `actions/runner` with one JIT config. See [SANDBOX.md](SANDBOX.md) |
| **Cache mirrors** | Rack Docker Engine, bridge `sdrr-svc` | Hardened containers; jobs can only read | npm / Maven / PyPI / apt pull-through mirrors and the GitHub cache mirror. See [CACHING.md](CACHING.md) |
| **Broker** | Small hosted service (hosting is an open decision) | Holds the GitHub App private key | Enrolls (with admin approval) and revokes machines, mints JIT runner configs, and watches the runner group for changes |
| **GitHub App "SD Runner Rack"** | Owned by the Saturday-Drive org | Org permission: *Self-hosted runners: read & write*, nothing else | Lets the broker call the runner APIs |
| **Runner group `sd-runner-rack`** | GitHub org settings | — | Controls which repos can use the rack |

Language: TypeScript on Node 22.18+ (Node runs the `.ts` files directly; `tsc` only type-checks), so code can be reused from deviceRack's scanner. Host scripts are bash. No Python. A single-binary build may come later, so teammates don't need Node installed.

## Implementation layout

npm workspaces, one per component. Dependencies are pinned exactly in `package-lock.json`, and CI installs with `npm ci --ignore-scripts`.

| Workspace | Owns |
|-----------|------|
| `packages/shared` | **The contract** between all the others: broker API request/response types with strict validators, machine request signing (Ed25519), labels and runner names, machine status, shared constants (paths, bridges, blocked ranges, flavors, job uids), the `config/runner-group.json` schema. Runtime-neutral: it runs unchanged in Node and in a Cloudflare Worker, and CI type-checks it a second time with the Web Worker lib and no Node types. |
| `packages/cli` | The `sdrr` command a person runs. |
| `packages/agent` | The agent's two services: the root `sdrr-agent` (the JIT loop, one job per fresh container, the log spool) and `sdrr-agent-net` (`net-main.ts`: the machine key and the broker client), and the socket between them (`ipc.ts`). |
| `packages/isolation` | nftables rules, the hardened container spec, rack Docker Engine settings, the discovery self-test. Grows out of `bench/`. |
| `packages/mirrors` | The warm-start layers ([CACHING.md](CACHING.md)): the image flavor contract and the cache mirrors on `sdrr-svc` (npm, PyPI, apt, the rack DNS cache, the flagged-off GitHub cache mirror) with their pinned images, generated configs, hardened container args and `sdrr cache purge`. |
| `packages/scanner` | `sdrr scan`, ported from deviceRack. |
| `broker` | The Cloudflare Worker: enrollment, approval, JIT, revoke, `/capacity`, `/logs`, `/heartbeat`, the watchdog. The only place the GitHub App key exists. |
| `config/runner-group.json` | The expected runner group the watchdog enforces. `group_id: null` until admin setup, which keeps the rack paused. Once `group_id` is set, `restricted_workflows` is required: exact refs, or `false` with a `workflow_restriction_risk` note (the accepted risk); optional `workflow_repositories` (org repos that only host a restricted reusable workflow, never in `repositories`; checked live as private org repos) ([ADMIN-SETUP.md](ADMIN-SETUP.md#3-create-the-runner-group)). |
| `actions/pick-runner` | The [hosted fallback](USING-THE-RACK.md#hosted-fallback) composite action (bash + curl + jq, no build): the secrets guard, then `GET /capacity` with an OIDC token for `sdrr-broker`; any broker failure picks the hosted runner. Tests: `actions/pick-runner/test-pick-runner.sh`. |
| `wp/e2e` | Pinned, reviewed snapshots of the E2E toolkit and test data (`toolkit/`, `data/`, each with a `.lock.json`), the person-run `sync.sh` that imports one exact commit, and CI checks that the committed files still match ([WP-TESTING.md](WP-TESTING.md#25-e2e-and-wordpress-integration-tests)). |
| `config/rack.json` | The one rack configuration (below). `rack_config_version: 0` until a rack admin publishes it, which keeps enroll stopped and the broker minting nothing. |
| `setup.sh`, `test-setup.sh` | The per-machine guided setup (bash) and its offline tests. |

**Machine request signing.** Every machine call is signed with the machine's Ed25519 key over `SDRR-SIG-V1`, the method, the path and query, an ISO timestamp, a nonce and the SHA-256 of the body, sent in `x-sdrr-machine`, `x-sdrr-timestamp`, `x-sdrr-nonce` and `x-sdrr-signature`. The broker accepts it within ±300 seconds of its clock, after the signature verifies, and only once per nonce. A captured request can't be replayed, or reused against another endpoint or body.

**Enrollment and the device flow.** `/enroll/start` registers the machine's public key and hardware facts and returns the GitHub App's (public) client id. The CLI runs GitHub's device flow itself, then calls `/enroll/finish` with the user token in the `Authorization` header and a signature of the enrollment id as proof that it holds the key. The broker uses the token once, to check org membership, and never stores it. The machine is then `pending` until a rack admin approves it.

## Trust boundaries

```
 [ job sandbox ]  ──x──  [ host LAN ]          firewall, enforced by the root agent
       │
       │ (can't read agent state, can't change the firewall)
       ▼
 [ sdrr-agent (root) ] ◄── unix socket, key-checked ──► [ sdrr-agent-net (locked user) ] ── machine key ──► [ broker ] ── App key ──► [ GitHub API ]
       ▲   nft, rack engine, containers,                    broker client, status file
       │   scratch, mirrors; no network calls
       │ only through the local CLI (./setup.sh), with sudo
 [ machine owner ]
```

The agent is **two processes** (privilege separation, PR #8):

| | `sdrr-agent` (root) | `sdrr-agent-net` (user `sdrr-agent`) |
|---|---|---|
| Does | nft rules, the rack engine, job and self-test containers, scratch, the mirrors and their watchdog | `/jit`, `/heartbeat` and `/logs` with the signed broker client; writes `/run/sdrr-status/status.json` |
| Holds | `agent.json` (this machine's id, its key's **public** half, slots, LAN), the install manifest | the machine key `/etc/sdrr-agent/machine.key` (0600, its own) |
| Never | talks to the broker, parses a broker response, holds the private key | touches nft, Docker, scratch or a job; runs as root |
| systemd | `ProtectHome`, `PrivateTmp`, `NoNewPrivileges`, no kernel modules/logs/clock, `RestrictAddressFamilies=AF_UNIX AF_NETLINK AF_INET AF_INET6`, `SystemCallArchitectures=native` | `User=sdrr-agent`, `CapabilityBoundingSet=` (none), `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `SystemCallFilter=@system-service`. Not `MemoryDenyWriteExecute`: Node's JIT needs it off |

- **The socket.** Root listens on `/run/sdrr-agent/agent.sock`, in a root-owned directory only the `sdrr-agent` group may enter (0750; socket 0660). Node can't read `SO_PEERCRED`, so the peer is also **challenged**: it must sign a fresh nonce with the machine key, checked against the public key in `agent.json`. Then root asks (`jit` for slot N, `heartbeat` with its payload, `logs` with a spool entry's name, `status`) and the net side answers. One JSON message per line, at most 64 KiB, every message validated strictly with the shared protocol (`packages/shared` `ipc.ts`); anything malformed, oversized or unexpected closes the connection and fails the requests in flight. **No authenticated net side: no JIT config, no job** (fail closed). 🔶 The unit hardening and the socket permissions are checked on s5 ([MANUAL-CHECKLIST.md](MANUAL-CHECKLIST.md#86-the-two-agent-processes-and-the-locked-user)).
- **The JIT config** is decoded by the **net side**, never by root. `sdrr-agent-net` checks it with `decodeJitConfig` (`packages/shared` `jit.ts`): exactly the runner's three config files, each a JSON object, or it answers `bad_jit_config` and sends root nothing of it. Root reports that as a fault: unhealthy, backed off. To root it sends the broker's runner name, labels and deadline, plus the three files as opaque byte blobs (`RunnerJit` in `api.ts`). Root never sees the encoded config. Root checks only the message's shape (`runnerConfigWireV`: exactly `.runner`, `.credentials` and `.credentials_rsaparams`, each 1 byte to 8 KiB, nothing else) and writes the bytes unread into the job's own `_cfg` scratch, mounted at `/home/runner/_cfg` (0600, the runner's uid). The blobs cross only that socket, in memory: never argv, an environment variable or a log line. That `_cfg` file is the only place they touch disk, and it goes with the job's scratch.
- **Logs.** Root redacts each finished job's `_diag` and writes it to `/var/lib/sdrr-spool` (root:sdrr-agent 0750, entries 0640): the net side can read an entry, never write one or reach a job's paths. Root hands over the entry's **name**; the net side opens it without following symlinks, uploads it, and root deletes it.
- The job can't reach the agent's files (`/etc/sd-runner-rack`, `/etc/sdrr-agent`, `/Library/Application Support/sd-runner-rack`, `%ProgramData%\sd-runner-rack`), which are readable by root/SYSTEM (and the key by `sdrr-agent`) only.
- The machine key can only do one thing: ask for a JIT config for **this** machine. It can't list repos, change groups or register other names.
- The broker decides the runner group, the name prefix and the labels. A machine can't ask for a different group.

## One rack configuration

Every machine belongs to one org and one rack, and runs **one configuration**. Runners never talk to or trust each other (each has its own key, the LAN block covers the other rack machines, caches are per machine); what they share is what they enforce:

- **`config/rack.json` is the only source** of the rack's settings: broker URL, runtime, runner version, digest-pinned images, networks, resolvers, mirrors, limits. It carries a `rack_config_version` (bumped by the PR that changes it) and a `min_agent_version`. Its identity is a **content hash**: SHA-256 of its canonical JSON (keys sorted, no whitespace), image digests included, one shared function (`packages/shared` `rack-config.ts`). `rack_config_version: 0` means not published yet: enroll stops (`./setup.sh` stops even earlier, before `sudo`, with exit 4) and the broker mints nothing.
- **Publishing is one admin step.** Every setting but the broker URL is decided and reviewed in `config/rack.draft.json`, which no machine and no broker reads. Once the broker is deployed, `node config/publish-rack.ts --broker-url https://<host>` writes `config/rack.json` (version + 1), validated by the agent's loader and the broker's reader with the same hash, for a reviewed PR. It accepts only an https, public-looking DNS name (no IP literal, localhost, LAN or reserved name, wildcard-IP or tailnet domain such as nip.io or ts.net, port, path or placeholder; a text check, so the PR review confirms it is the broker's own route) and refuses while `broker/wrangler.toml` has placeholders. Once published, CI also requires `config/rack.json` to equal the draft (except header and URL). `config/rack.test.ts` applies the same checks to any published file, and `config/rack-draft.test.ts` keeps the draft's images, runner version, network and mirrors equal to `images/flavors.json` and the mirror catalog.
- **No local overrides.** `/etc/sd-runner-rack/agent.json` holds only this machine's own values (id, public key, slots from the hardware, LAN entries recorded at enroll). The agent and the CLI refuse it if it holds anything else.
- **The installed copy.** Enroll and `sdrr update` copy `config/rack.json` next to the agent's code (`/opt/sdrr/agent/<version>-<hash>/config/rack.json`), from a clean commit; that copy is what both agent processes and the CLI read.
- **Heartbeats report** the agent version (`packages/agent/package.json`), its commit and the rack config hash. The broker bundles the same `config/rack.json` at deploy time (like `runner-group.json`, from `main` only) and refuses `/jit` with **`outdated`** (409) to a machine on another hash, with an older agent, or that doesn't report them (an agent from before this check). That isn't a refusal of the machine: it stays approved, holds its slots, shows "run ./setup.sh update", and asks again every 5 minutes (the broker may be the one behind). No published or a broken `config/rack.json` at the broker: no JIT configs at all.
- **`./setup.sh update`** brings a machine to the rack's current version: fast-forward only to `origin/main` (as the clone's git reports it), a root-owned snapshot of that commit and from it a fresh root-owned copy of the agent, rules re-applied and verified, the full self-test, both services restarted ([INSTALL.md](INSTALL.md#updating-a-machine)).
- **`sdrr rack`** shows rack admins every machine's owner, status, labels, versions, current/outdated and last-seen time (`GET /machines`, org members only, read-only).

## Enrollment flow

1. `sdrr enroll` (run locally with admin rights) runs `doctor`. It checks: a supported OS, enough disk and RAM, the container runtime (Linux), whether the machine sleeps, and whether auto-updates are on.
2. It shows what it will install and asks for confirmation. Then it installs it: on Ubuntu, the rack Docker Engine + nftables; on macOS and Windows, the VM runtime, the rack VM (Ubuntu cloud image + cloud-init) and the host-boundary rules. See [INSTALL.md](INSTALL.md#what-setup-installs). Then it runs `isolate --test` inside a real job container. **It stops here if the test fails.**
3. It generates an Ed25519 machine key; only the agent's network side (the locked `sdrr-agent` user) can read the private half. `agent.json` gets the public half.
4. The owner signs in with GitHub's device flow (a code to enter on github.com). The broker checks that the person belongs to the `Saturday-Drive` org, then records `{machine_id, public key, owner, hardware facts}` with status **`pending`**.
5. **A rack admin approves the machine** (`POST /machines/{id}/approve`). The approval is recorded in the audit log, and the broker mints no JIT configs for a machine until then. Enrolling means the owner's hardware will receive the code of every rack repo, so it's a trust decision, not a formality.
6. It installs and starts the agent service, which waits for approval.

## Job lifecycle (per runner slot)

1. The agent checks the firewall rules and runs the quick self-test. If either fails, the machine is marked `unhealthy` and the agent stops. If something is only on its way (the base image still being pulled, a mirror quota round still running), the slot **waits** and looks again every 15 s: no `/jit`, and it isn't reported as a failure, nor does it clear a problem already reported. An image that arrived but **failed its digest or signature check** is a problem (`unhealthy`), never "waiting". At start-up the agent finishes one image round before this first check.
2. The agent asks its network side, which sends `POST /jit` to the broker, signed with the machine key; the answer comes back over the local socket.
3. The broker calls `POST /orgs/Saturday-Drive/actions/runners/generate-jitconfig` with `runner_group_id = <sd-runner-rack>`, the name `sdrr-<machine>-<slot>-<n>`, and labels derived from the hardware facts recorded at enrollment.
4. The net side decodes the JIT config and hands root the runner's `.runner`, `.credentials` and `.credentials_rsaparams` as byte blobs (a malformed config: `bad_jit_config`, no runner). Root writes them unread into a fresh scratch volume's `_cfg`, and starts a fresh job container on the rack Docker Engine (directly on Ubuntu; through the rack VM's control channel on v1.1 hosts) running `bin/Runner.Listener run`: no `--jitconfig`, nothing secret on any command line or in any environment. The image links the three files into `_cfg` because the runner's own directory is read-only, and neither `run.sh` nor `--jitconfig` works there: `run.sh` copies a helper into that read-only directory and exits, and the listener with `--jitconfig` aborts before it would write the files (actions/runner v2.338.2; reproduced in the built image, [SANDBOX](SANDBOX.md#each-jobs-container)). Without `run.sh` there is no restart loop: whatever the listener exits with ends the container, and the slot starts again at step 1. The runner connects and waits idle: this is the **warm runner**. When GitHub assigns a job, the runner runs it and exits. The machine key never leaves the host. 🔶 The first real runner start is checked on s5 ([MANUAL-CHECKLIST](MANUAL-CHECKLIST.md#121-the-first-jit-job)).
   - **Two clocks.** A warm runner waits at most **45 minutes** for a job (`RUNNER_IDLE_MAX_MS`). After that it is stopped and the slot starts again at step 1, so a job never runs behind checks older than that. The job limit (`job_max_hours`) starts when the job does: the agent sees the runner's `_diag/Worker_*.log` appear. Idle time never counts against the job. If a stop doesn't take, the agent repeats the kill every 30 s and force-removes the container 2 minutes after the stop. 🔶 That the runner writes its `Worker_` log only once a job is assigned is the runner's own layout, checked on s5. A job GitHub assigns in the last seconds before the idle cap can be lost (its runner went away) and has to be re-run.
   - **Refused after the mint.** Sometimes the agent refuses to start a runner it was just given: labels for another RAM tier, a flavor this machine can't take, an image that isn't ready, or `/jit` answering `slot_out_of_range`. When that happens, **that slot holds**. It doesn't ask again until something relevant changes (an image becomes ready, the agent restarts after an update, re-enroll or config change) or 6 hours pass. A failed isolation check, such as the container args checker refusing the runner's flags, is never one of these: it is `unhealthy`. The machine stays healthy, and the status file and heartbeat say `REFUSED (slot n)` and why. Counting the refusal as unhealthy used to set off a loop: an alert, a `forbidden`, back to healthy, then another wasted runner every minute or two.
5. **Logs are copied out before the container goes.** The agent copies the runner's `_diag` directory (`Runner_*` and `Worker_*` logs), redacted, to a spool folder on the host (`/var/lib/sdrr-spool`: root writes, the net side may only read). GitHub states that ephemeral runners' logs "must be forwarded and preserved externally", since they're lost when the runner is removed.
6. The container and its scratch volume are deleted, and the agent goes straight back to step 1, so the next warm runner is ready within seconds. Scratch is first renamed into `/var/lib/sdrr/scratch/.trash/`, which is on the same SSD filesystem. Then it is deleted in the background, so a large `_work` tree never stalls the agent. Whatever an earlier run left in `.trash` is deleted at start-up. On a stop signal, the agent waits up to 60 s for these deletes before it exits.
7. **In the background**, while the next runner already waits, the agent hands each spooled entry (token-like strings already removed) to its network side, which uploads it to the broker (`POST /logs`); then root deletes it locally. Log upload never delays the next job. If the broker is unreachable, logs wait in the spool, which is capped at 500 MB, oldest dropped first.

On v1.1 hosts, the rack VM itself is rebuilt from the clean image weekly, after updates, and whenever a health check fails.

The broker allows one open JIT config per machine slot, so a stolen machine key can't flood the org with runners.

GitHub's queue timing (from the self-hosted runner reference) that the agent and repos must respect:
- **60 seconds:** if the runner GitHub assigned a job to doesn't pick it up within 60 s, GitHub puts the job back in the queue. A warm runner that died silently therefore costs a job about a minute, not a failure. The agent's health check restarts any warm runner whose container has exited.
- **24 hours:** a job that waits more than 24 hours in the queue **fails**. If the whole rack is paused (for example by the watchdog), repos without the hosted fallback will see failures after a day.

## Runner version lifecycle

GitHub stops sending jobs to a runner version **63 days** after a newer version is released, and sooner for critical security updates. Our runner images are pinned and read-only, so runners can't update themselves inside a job container. Instead:
- The runner's self-update is **blocked** in the image, always: the runner's files are root-owned and not writable by the job, and no build option turns that off (`images/test-flavors-runtime.sh` checks ownership and write attempts with a writable root, so the read-only root can't mask a regression). GitHub has no documented switch to turn self-update off for JIT runners. 🔶 What the runner does after a refused update (exit, or keep listening) is checked in M4. Updates only arrive through image rebuilds, so every runner on the rack runs a known, reviewed version.
- **Image swaps never cost a job.** When a new image digest is published, the agent pulls it **in the background** (at low I/O priority) while jobs keep running on the current image. It checks the digest (and, from M5, the signature: until then images are trusted by digest pinning only ⚠️) and switches **only once the pull is complete**: the *next* warm runner uses the new image. The old image is removed once no container uses it. A machine that can't finish the pull before the runner deadline is marked `unhealthy` instead of running an outdated runner.
- This repo's CI watches `actions/runner` releases and **opens a PR** to rebuild the image flavors once a release is 14 days old (`watch-runner`), alongside the weekly rebuild for OS patches. That PR moves only the Dockerfile and `runnerVersion` in `images/flavors.json`; `pinnedRunnerVersion` (the runner inside the pinned images) and `config/rack.json`'s `runner_version` stay put until new images exist, so the rack never reports a runner it doesn't run.
- **Digests move by a second, bot-opened PR.** After every publish on `main`, images.yml takes the signed digests from the publish job's outputs and `config/bump-pins.ts` rewrites every pin location in one change (flavors, mirror catalog, the rack config draft, the published `rack.json`, the MANUAL-CHECKLIST verify loop), on the one branch `bot/image-digests`. A person runs `cosign verify` and merges it ([MANUAL-CHECKLIST 6.3](MANUAL-CHECKLIST.md#63-verify-a-signature-then-pin)); pins never reach `main` any other way. A flavor with no digest yet (a new one, `wp` today) is never pinned by the bot: its first pin is a person's PR, so the bot can't make a flavor runnable. Merging it doesn't rebuild (the pin files are excluded from the publish trigger), so there's no PR loop. 🔶 Tested against fakes only; the first real run is the next publish on `main`. ⚠️ PRs opened with the workflow token don't start CI by themselves: a person kicks it ([6.4](MANUAL-CHECKLIST.md#64-runner-pin-prs)).
- The broker's scheduled check reads the runner end-of-life dates that GitHub's REST API publishes (`registration_deprecates_at`, `runtime_deprecates_at`). It alerts admins when the rack's version is within 14 days of either date.

## Labels

`self-hosted`, `sd-rack` (`sd-rack-small` instead on a [low-memory machine](HARDWARE.md#low-memory-machines), from `memoryTier` in `packages/shared/src/labels.ts`; designed, not built: `sd-rack-vps` / `sd-rack-vps-small` instead on a [VPS host](HARDWARE.md#vps-hosts-designed-not-built), from a `host_kind` the admin confirms at approval), `linux` (every v1 job is Linux), the architecture (`x64` / `arm64`), `cpus-<n>`, `ram-<n>gb` (the same rounding rule as deviceRack: floor(log2(GiB × 1.2)), as a power of two), `x64-v2` / `x64-v3`, `ssd`, and `img-<flavor>` for each non-base image flavor the machine has ready. A flavor can have a RAM floor (`FLAVOR_MIN_RAM_CLASS_GB` in the same file): `img-wp-e2e` only from the 8 GB class, enforced by `deriveLabels`, `/jit`, `/capacity`, the agent and `doctor` ([HARDWARE](HARDWARE.md#browser-e2e-needs-the-8-gb-class)). **Several `img-*` labels on one runner are served by one image, the richest:** the flavors are one chain, each built `FROM` the one below (`base` → `node` → `php` → `wp` → `wp-e2e`, `FLAVOR_PARENT` in `packages/shared/src/constants.ts`), so a runner labelled `img-node img-php img-wp` runs the `wp` image, and a job that asked only for `img-php` (GitHub gives a runner any job whose `runs-on` labels it all carries) gets a superset of the php image. The agent (`flavorFor` in `packages/agent/src/job.ts`) refuses, fail closed, labels that name a flavor off one chain path or unknown, and labels whose image (the richest or any lower one) isn't ready on the machine. `packages/mirrors/test/flavors-chain.test.ts` parses `images/flavors.Dockerfile` and fails CI if a `FROM` line breaks the chain, a higher stage overrides an `ENV` value, `WORKDIR`, `ENTRYPOINT`, `CMD` or `SHELL` set below it, or a higher stage removes packages or deletes anything but its own build leftovers (apt lists, `/tmp`, the wp bake dir). It is a static check: a `COPY` that overwrites a lower flavor's file isn't caught, so review that in any flavor PR. A future flavor not built on this chain (`android`) needs per-flavor runners first. See [HARDWARE.md](HARDWARE.md#labels-that-help-repos-pick-the-right-machine).

## Why not Kubernetes

GitHub's official Kubernetes option, **Actions Runner Controller (ARC)**, gives ephemeral runner pods, autoscaling and NetworkPolicy egress rules. It doesn't fit a rack spread across teammates' homes:

- **The App key would spread.** ARC's controller needs the GitHub App private key, or an admin token, inside the cluster. With one cluster per home, the key ends up on every home machine, which breaks rule 5. This design keeps it only in the broker.
- **One shared cluster across homes** needs a VPN overlay and a reachable control plane, and a compromised node becomes a foothold in the shared cluster. This design is outbound-only, with no inbound path anywhere.
- **Overhead:** Kubernetes, even k3s, takes a large share of an 8 GB spare machine. Plain Docker doesn't.
- **Docker jobs:** ARC's Docker-in-Docker mode needs privileged pods, which this design forbids.

The agent + broker + JIT design gives ARC's ephemeral, one-job-per-runner model without those costs. ARC is worth revisiting if the rack ever becomes machines on one controlled network, such as an office.

## Scanning

`sdrr scan` reuses deviceRack's approach: read the ARP/neighbor table, optionally ping-sweep, check for SSH, RDP and SMB ports, and look up names (reverse DNS and mDNS). It shows a candidate table and **never** connects with credentials or changes anything.

It refuses to run if:
- stdin isn't a TTY,
- `CI` or `GITHUB_ACTIONS` is set, or
- it's running as a sandbox identity.

These guards are a courtesy to people using the CLI. The firewall is what actually stops a job from scanning the network.

## Broker API (draft)

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| POST | `/enroll/start` | none (starts the device flow) | Begin enrolling a machine |
| POST | `/enroll/finish` | GitHub user token (org member) | Bind a machine's public key to its owner (status `pending`) |
| POST | `/machines/{id}/approve` | Rack admin (GitHub team `runner-rack-admins`) | Allow the machine to receive JIT configs |
| POST | `/jit` | Machine signature (approved machines only) | Get one JIT config |
| POST | `/machines/{id}/revoke` | Machine signature, owner, or admin | Remove a machine and delete its runners |
| GET | `/machines` | Org member | List machines: owner, status, labels, last seen, agent version and commit, rack config hash, runner version, and `rack_config` (`current`, `outdated` or `no_rack_config`). What `sdrr rack` shows |
| GET | `/client-id` | none (rate-limited per IP) | The GitHub App's public client id, for `sdrr rack`'s device flow. Added in PR #8 |
| GET | `/capacity?labels=…` | GitHub Actions OIDC token from a **hosted** job in an org repo | Number of idle rack runners matching the labels (for a flavor with a RAM floor, `img-wp-e2e`, only runners of machines that meet it), for the hosted fallback pattern ([USING-THE-RACK.md](USING-THE-RACK.md#hosted-fallback)) |
| POST | `/logs` | Machine signature | Upload one finished runner's `_diag` logs. Kept **14 days**, readable by rack admins only |
| POST | `/heartbeat` | Machine signature | Report health (isolation result, runner version, flavors present) and what the machine runs (agent version and commit, rack config hash; optional on the wire, so an older agent is understood, as outdated). The source of `unhealthy`, last-seen times and current/outdated. Added to the draft during implementation |
| GET | `/logs/{runner}` | Rack admin | Read one runner's stored `_diag` logs (token-like strings already stripped, by the agent and again by the broker). Added during implementation |
| GET | `/health` | Org member | The watchdog's last verdict, whether minting is allowed and why not, failed alert deliveries, pending machines, open runners. Added during implementation |

The exact request and response shapes, the error codes and the signature scheme are in `packages/shared` (`api.ts`, `signing.ts`). Every error is `{ "error": <code>, "message": <text> }`. The agent decides with the shared `isRetryableBrokerError`. It backs off with jitter and stays healthy on `slot_busy` (409: the slot's previous runner is still registered), `rack_paused` (503: the watchdog stopped minting), `rack_full` (503: the rack-wide runner ceiling), `rate_limited` (429), the upstream errors (`github_error`, `storage_error`, `internal`) and when the broker can't be reached at all. On `slot_out_of_range` (409: the slot is at or beyond `slotsFor` of the RAM recorded at enrollment, for example after a RAM upgrade) the machine is fine but that slot never gets a job; the broker answers it with its own code so the agent can stop asking for that slot. On `outdated` (409: the machine isn't on the rack's `config/rack.json` or agent minimum) the slot holds for 5 minutes and the status file says "run ./setup.sh update"; the machine isn't reported unhealthy. On `unauthorized` or `forbidden` every slot stops asking for jobs and the machine reports it (status file and heartbeat) until the broker's status for it changes or the agent restarts. Any other error is reported as unhealthy and retried with back-off. The number of slot loops is the shared `slotsFor(facts)`, the same rule the broker checks `/jit` against. A JIT config must be used within 10 minutes of minting (`expires_at` in the `/jit` response).

## Broker implementation: two options

Both keep the same security model: the App key stays in the broker, machines only make outbound connections, every machine is admin-approved, and every runner is a single-use JIT runner.

| | **A. Our own JIT broker** (current draft) | **B. Built on GitHub's Runner Scale Set Client** |
|---|---|---|
| What it is | The broker mints a JIT config whenever an approved machine asks, so there's always one warm runner per slot | GitHub's open-source Go module for custom autoscalers (the same scale-set APIs ARC uses, without Kubernetes). The broker runs a **listener** that receives "job available" messages for a runner scale set, then hands a JIT config to an idle approved machine |
| How jobs pick it | `runs-on` with our labels (`sd-rack`, `linux`, `x64`, `img-node`…) | The scale set name (for example `sd-rack-x64-node`). GitHub's reference mentions scale-set runners can carry several labels; to be confirmed against our label scheme 🔶 |
| Demand awareness | None: runners wait idle; `/capacity` is our own estimate | Built in: the listener knows exactly how many jobs are waiting, which makes `/capacity`, the hosted fallback and future wake-up of sleeping machines more accurate |
| GitHub support | Uses the documented JIT REST API, but the orchestration is ours | GitHub's supported reference path for autoscaling outside Kubernetes |
| Hosting | Works on a Cloudflare Worker (short requests plus cron) | The listener holds a **long-running connection** to GitHub, so it needs a small always-on VM or container service rather than a Worker |
| Start-up latency | Lowest: the runner is already registered when the job arrives | The JIT config is created when the job arrives. The container can be pre-started and wait for its config, so the extra delay should be seconds |
| Code to maintain | A small TypeScript service | Go (the module), so a second language in the repo |

**Decided (2026-11-19): A**, on a Cloudflare Worker with D1, R2 and a cron trigger. B is built on GitHub's Go module, and this project is TypeScript and bash only; B also needs an always-on VM. B stays worth a look if the rack moves to many slots on servers, where demand awareness matters (see [PERFORMANCE.md](PERFORMANCE.md#tunables-by-tier)).

## Broker hardening

The App's *Self-hosted runners: write* permission can't be narrowed. Besides creating JIT runners, it could also edit the runner group, for example to allow public repos. So the broker is the most valuable target in the system.

- **Smallest possible code.** The only GitHub write calls are `generate-jitconfig` and deleting runners whose names start with `sdrr-`. It **never** calls any endpoint that changes a runner group. Group membership is managed by an admin in the GitHub UI.
- **Watchdog for group changes.** A scheduled check (every 5 min) compares the runner group with `config/runner-group.json` in this repo: `visibility: selected`, `allows_public_repositories: false`, the expected repo list, and every repo private; the workflow restriction on every run (the exact workflow list, or with `restricted_workflows: false` a group that is not restricted); and every `workflow_repositories` repo still a private Saturday-Drive repo (read with `GET /repos/Saturday-Drive/<name>`, the only repository call on the allowlist). If anything has changed, the broker **stops minting JIT configs** (fail closed) and alerts the admins. It doesn't auto-fix; a person investigates. A GitHub error is retried once within the same check before it pauses minting; a drift is never retried.
- **Atomic limits.** One open JIT per slot and the rack-wide runner ceiling are both enforced by the same single `INSERT … SELECT … WHERE` (`reserveSlotUnderCeiling` in `broker/src/store.ts`), never a separate count. `/jit` has three per-machine limits: every request (240/hour), every request that reaches the GitHub-backed checks (120/hour, `slot_busy` retries included) and every mint attempt (60/hour; a `slot_busy` answer doesn't count). An owner check GitHub couldn't answer isn't asked again for 5 minutes.
- **Caches never answer the mint gate.** Per Worker isolate, the broker caches the watchdog verdict for 30 s (only for the heartbeat's `paused_by_watchdog` hint; a D1 error on a miss is "paused") and GitHub's runner list for 15 s (only for `/capacity`, where each answer claims the runner it counted, so a cached list can't send more jobs than it saw runners). `/jit` always reads the verdict from D1.
- **Membership is never guessed.** The installation token asks for Members: read. A machine's owner is flagged as gone (permanent) only on a definitive "not a member" answer; anything ambiguous fails that `/jit` closed with `github_error` and alerts ([ADMIN-SETUP.md](ADMIN-SETUP.md#1-create-the-github-app-app-manager)).
- **Labels:** derived by the broker, never sent by a machine. The heartbeat's reported flavors re-derive the `img-*` labels only (accepted risk in [THREAT-MODEL.md](THREAT-MODEL.md#remaining-risks-we-accept-for-v1)).
- **Secrets:** the App key lives only in the platform's secret store, is never logged, and is rotated on any suspicion.
- **Audit log** of every enroll, approve, JIT, revoke and watchdog event. Each event is a D1 row (what the broker queries) and a write-once JSON object in R2 under `audit/<day>/`. An R2 bucket lock on the `audit/` prefix, set by a Cloudflare admin, keeps those objects from being deleted or overwritten during the retention period, **even by the broker itself**, so a compromised broker can't rewrite history. 🔶 until the lock is set and tested. A failed R2 copy never blocks a request; it's audited in D1 and alerted.
- **GitHub's org audit log as a second signal.** GitHub records runner and runner-group changes in the organization audit log. The broker watchdog catches drift by polling, but the audit log shows **who** changed what. 🔶 On the Team plan the audit log appears to be available only in the UI (the audit-log API and streaming are Enterprise features), so rack admins review the runner and runner-group events there **monthly** and after any watchdog alert.
- **Rate limits:** one open JIT config per machine slot, a per-machine request rate, and a global ceiling on rack runners.
- **Deployment only from `main`** of this repo, which is protected and covered by CODEOWNERS.

## State

- **Broker:** the machines table (id, public key, owner, facts, status `pending`/`approved`/`revoked`, last seen, the agent version, commit and rack config hash it last reported), the audit log, and runner logs (14 days).
- **Agent:** `agent.json` (this machine's values only), the installed `config/rack.json`, the machine key (the net side's), the rules version and health. Nothing about jobs is kept on the machine after a job ends; its runner logs have already been sent to the broker.
