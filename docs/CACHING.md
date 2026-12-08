# Caching and warm starts, without weakening isolation

**Goal:** jobs should start warm (toolchains ready, dependencies and build caches on local disk) while every job still starts in a **clean sandbox**.

Confidence markers: ✅ standard, well-documented mechanism · 🔶 believed to work, must be checked in a spike · ⚠️ known gap.

## Safety rules for caching (non-negotiable)

Every cache in this doc must follow all of these. A design that breaks one is rejected, however fast it would be.

| # | Rule | What it prevents |
|---|------|------------------|
| C1 | **Nothing a job writes is ever served to another job**, except through GitHub's own cache API, under GitHub's authorization for that job | Cache poisoning: a PR job planting files that a later `main` build uses |
| C2 | **No shared writable folders** between jobs. `~/.gradle`, `node_modules`, `~/.npm` and similar are never mounted in from the host. | The same, and the agent can't know the job's repo or branch when it creates the container |
| C3 | **Mirrors only fetch from a fixed list of public upstreams** over TLS. A job can't make a mirror fetch an arbitrary URL. | Using a mirror as a proxy into the LAN (SSRF), or as a way to plant content |
| C4 | **Mirrors get the same LAN block as jobs** (`lan-deny`), and may only reach their own upstream hosts | A compromised mirror becoming a path into the home network |
| C5 | **Private packages are never cached locally.** GitHub Packages, private npm scopes and private registries go straight upstream with the job's own credentials. | A cached private package being served to another repo's job that has no access to it |
| C6 | **Jobs can only reach mirrors on the mirrors' listed ports**, and mirrors can never connect to jobs | Mirrors being used as stepping stones |
| C7 | **Mirrors are hardened like jobs:** pinned image digests, non-root, read-only root filesystem except their data volume, `--cap-drop ALL`, private IPC and cgroup namespaces, no container logs, gVisor, no Docker restart policy (only the agent starts them, after the rules verify), an allowlist check of their args before every start, and updates only by reviewed PR | Mirror software bugs becoming persistent footholds |
| C8 | **Mirrors never store or log job tokens** (`ACTIONS_RUNTIME_TOKEN`, registry credentials) | Token theft from the host disk or logs |
| C9 | **Integrity checks stay on:** npm/pnpm/yarn lockfile hashes, and Gradle dependency verification where a repo enables it. `sdrr cache purge` wipes every mirror (it first verifies the isolation rules are loaded, and refuses with exit 3 otherwise: it starts mirrors again). | A poisoned mirror going unnoticed |

## The layers

### 1. Warm runner: no start-up wait ✅
As soon as a job ends, the agent prepares the next one: a fresh container from the already-pulled image, and a new one-time runner config, idle and registered. When GitHub assigns a job, the runner starts at once. Rule 1 (one job per sandbox) is unchanged.

### 2. Toolchains baked into images ✅
This repo's CI builds, signs and publishes a few **image flavors**:

| Flavor | Contents (draft) | Label |
|--------|-------------------|-------|
| `base` | git, curl, jq, build-essential, Node 24 LTS, Python 3, GitHub CLI (`gh` 2.103.3: our pinned SHA-256 must equal the release's published checksum), and the read-only tool cache with Node 24 (below) | (default) |
| `node` | base + Node 22 (also in the tool cache), pnpm 10.34.9 and 9.15.0 and yarn 1.22.22 through Corepack, baked for offline use. **No Playwright browsers:** no target repo needs them, and Playwright's CDN publishes no checksums we could pin ([MANUAL-CHECKLIST 11.3](MANUAL-CHECKLIST.md#113-known-decisions-to-revisit-from-m5-8)) | `img-node` |
| `php` | node + PHP 8.0, 8.1, 8.2, 8.3 (default), 8.4 and 8.5 side by side at `/opt/php/<ver>/bin/php`, each with mbstring, xml/dom, curl, zip, gd, intl, sodium, mysqli, pdo_mysql, bcmath, sqlite3, plus Xdebug and pcov installed but off; Composer 2, wp-cli, zip, rsync, svn. Details in [WP-TESTING.md](WP-TESTING.md#23-the-image-a-php-flavor-that-already-has-every-version) | `img-php` |
| `wp` | php + MariaDB server (Ubuntu's, run by the job user, socket only, data on the job's SSD scratch) and WordPress latest, previous and minimum (7.1.5, 7.0.9, 6.9.12) plus the exact versions the Ninja Forms golden E2E matrix pins (7.0.4, 6.9.7), each with the `wordpress-develop` test library and a pre-installed test database; `wp-test-setup <version>` gets one ready offline (also `current` and `WordPress/WordPress#x.y.z`, the matrix's forms). **Digest pinned 2026-12-08** (its first pin PR; `rack_config_version` 3): runnable once the broker is redeployed and each machine is updated. 🔶 Not yet run on a real machine. Details in [WP-TESTING.md](WP-TESTING.md#25-e2e-and-wordpress-integration-tests) | `img-wp` |
| `wp-e2e` | wp + browser E2E with no Docker: the Cypress 14.5.4 binary (read-only `CYPRESS_CACHE_FOLDER`, verified at build; jobs get `CYPRESS_INSTALL_BINARY=0`), Chrome for Testing 157.0.8103.78 (held below 158: Cypress 14 stops at the second spec on 158, [WP-TESTING 2.5](WP-TESTING.md#25-e2e-and-wordpress-integration-tests)), Xvfb, the E2E toolkit snapshot with its locked dependencies and the test data snapshot, Ninja Forms core 3.16.1 and MailPoet 5.17.2 from wordpress.org (pinned by our SHA-256, `images/wp-e2e/plugins.txt`; installed into a job's site only on request, [E2E-ADDONS](E2E-ADDONS.md)), and `wp-e2e-setup <wp> <php>` (a baked WordPress served by PHP's built-in server on 127.0.0.1, as the job user). Cypress and Chrome are pinned by our SHA-256 (neither is signed), cross-checked against the digest each server publishes. amd64 only. About 1.6 GB larger than `wp` (5.27 GB, dev box, 2026-11-21; the two baked plugins are 72 MB of it). **Digest not pinned yet: not runnable** until its first pin PR. Details in [WP-TESTING.md](WP-TESTING.md#25-e2e-and-wordpress-integration-tests) | `img-wp-e2e` |
| `android` | base + JDK 17/21, Android SDK command-line tools, Gradle | `img-android` |

**Tool cache for `setup-*` actions.** Every flavor sets `RUNNER_TOOL_CACHE=/opt/hostedtoolcache`, and the runner passes that to every step as the tool cache (actions/runner v2.338.2: `HostContext.GetDirectory(WellKnownDirectory.Tools)` reads `RUNNER_TOOL_CACHE` first; `JobRunner` exports it as `runner.tool_cache`). In it, each baked Node has the layout `@actions/tool-cache`'s `find()` accepts: `node/<x.y.z>/x64`, a link to the verified `/opt/node24` or `/opt/node22`, plus an empty `x64.complete` marker (`images/toolcache.sh`). So `actions/setup-node` with `node-version: 22` or 24 (or an `.nvmrc` saying so) finds it and downloads nothing (setup-node v7.1.0, `949feb24`: `OfficialBuilds.setupNodeJs` calls `find()` before any download and only `check-latest: true`, an LTS alias such as `lts/*` or `latest`/`current`/`node` ask the network first, so use a plain major or `x.y.z`). **Everything in it is root's and read-only for the job**, so a job can't plant a toolchain for a later step, and a version that isn't baked (Node 20, any `setup-python`/`setup-java` version) **fails** the setup step: setup-node still downloads it into the job's scratch (`RUNNER_TEMP`), then can't add it to the cache, so nothing is added to the image and the step fails. Use a baked version or the hosted fallback. `pnpm/action-setup` always downloads pnpm (it runs `npm ci` of its own bootstrap, then `pnpm self-update`), so on the rack leave it out and use Corepack's baked pnpm, which runs on the tool cache's Node 22 ([USING-THE-RACK.md](USING-THE-RACK.md#2-target-the-rack)). The job container itself sets the same value (`FIXED_ENV` in `packages/isolation/src/container.ts`; until #40 it set `/home/runner/_work/_tool`, an empty scratch directory, which hid the cache from setup-node in every real job), and the container checker refuses any other value. Tested: `images/test-toolcache.sh`, the layout and negative write checks in `images/test-flavors-runtime.sh` (with the image defaults, and with the real job container's args from `images/job-run-args.ts`: every baked Node found, the cache read-only, and the pre-#40 value finding nothing), and setup-node's real v7.1.0 bundle run offline in the built `node` flavor on a WSL dev box on 2026-11-20 (22, 24 and 22.23.5 found in the cache with no network; 20, with network, downloaded and then failed with `ENOENT: … mkdir '/opt/hostedtoolcache/node/20.20.2'`). 🔶 Not yet run by a real runner on a rack host (M4's end-to-end run).

Images are pinned by digest, and every machine pre-pulls them. A flavor whose digest isn't pinned yet (a new one; `wp-e2e` today) isn't in the rack config at all: no machine pulls it or advertises its label, and an `img-<flavor>` job for it is refused. Its first pin is a person's reviewed PR ([MANUAL-CHECKLIST 6.3](MANUAL-CHECKLIST.md#63-verify-a-signature-then-pin)); the bot only moves pins that exist. A machine advertises a flavor label only when it has that image locally. Images are rebuilt weekly for security patches, **and when a new runner version is 14 days old**: runners more than 63 days behind stop receiving jobs (see [ARCHITECTURE.md](ARCHITECTURE.md#runner-version-lifecycle)). Each rebuild's signed digests reach the rack only through the bot's `bot/image-digests` PR, after a person verifies the signatures and merges it (C7).

### 3. Package mirrors (pull-through, read-only for jobs) 🔶
One mirror service per ecosystem, on each machine, on their own Docker network `sdrr-svc`:

| Ecosystem | Software (proposal) | Upstreams (fixed list) | How jobs use it |
|-----------|---------------------|------------------------|-----------------|
| npm / pnpm / yarn | Verdaccio (on by default, its image pinned by digest; quota enforced by the agent, see below) | `registry.npmjs.org` | The image sets `NPM_CONFIG_REGISTRY` (and yarn/pnpm equivalents); while the mirror isn't up, the agent overrides them to `registry.npmjs.org` |
| Maven / Gradle | Reposilite | Maven Central, Google Maven, Gradle Plugin Portal | A Gradle init script and a Maven `settings.xml` mirror entry in the image |
| PyPI | proxpi or devpi | `pypi.org`, `files.pythonhosted.org` | `PIP_INDEX_URL` |
| apt | apt-cacher-ng | `archive.ubuntu.com`, `security.ubuntu.com` | apt proxy config in the image |

Composer has no simple pull-through mirror, so PHP dependencies rely on Composer's download cache through GitHub's cache API (`actions/cache/restore` and `actions/cache/save`, served by layer 4 once it ships; `rack-unit.yml` does this, [WP-TESTING.md 2.4](WP-TESTING.md#24-speed)). **A Composer mirror is rejected, not just missing:** GitHub zipballs usually carry no checksum in `composer.lock`, so a poisoned mirror would go unnoticed (C9), and private dists need credentials (C5, C8).

Each mirror has a disk quota and evicts least-recently-used entries. Expect 10–30 GB in total; `doctor` checks there's room.

**A quota nothing enforces doesn't count** (fail closed). Docker's local volumes have no size limit, so a mirror whose software can't cap its own disk use could fill the host's disk. Verdaccio (npm) is one: it has no size limit. It's marked `eviction: "agent"` in `packages/mirrors`, and the agent's **quota watchdog** enforces its 15 GiB and 2,000,000 files:

- Every 10 minutes the agent measures each running `eviction: "agent"` mirror's volume: `docker volume inspect` on the rack engine for the volume's path (refused unless it's exactly `/var/lib/sdrr/docker/volumes/<volume>/_data`), then `du -s -B1 -x` (**allocated** bytes: never `-b`, the apparent size, which a million tiny or empty files keep near zero while they fill the disk) and `du -s --inodes -x` (files and directories) on it. Each must print exactly one `<number><TAB><path>` line.
- **Inode quota:** each mirror also has `quotaInodes` in `packages/mirrors` (npm 2,000,000; Verdaccio keeps about two files per cached version, so that's far above real use), so tiny files can't run the filesystem out of inodes either.
- **Under both limits:** nothing happens.
- **Over either limit:** the mirror is purged with the same plan as `sdrr cache purge`: stop it, remove the container and its volume, start it fresh and empty. The status file and the heartbeat say so.
- **Can't measure (either `du` fails or prints anything unexpected), or the purge fails:** the mirror is **stopped**. It never grows unchecked. It stays stopped until someone runs `sdrr cache purge` (which restarts it empty; the agent then counts it up again at its next quota round, once it finds it running and under quota) or the agent restarts (it then waits for its first quota round before starting it). The watchdog still measures it every round, so a mirror someone started again never runs unwatched. It counts as up again only when its container is running and it's under quota. The status file and the heartbeat say so. A stopped mirror isn't a health problem, so jobs keep running.

On a [low-memory machine](HARDWARE.md#low-memory-machines) every package mirror is off and only the DNS cache runs (`SMALL_TIER_MIRRORS` in `packages/agent/src/mirrors.ts`): `sdrr cache purge` and the watchdog never start the others. Whenever a mirror isn't up (not pinned, off, a low-memory machine, or stopped by the watchdog), the agent starts each job with that mirror's registry variables pointing at the public upstream (`jobEnvOverrides`). npm, pnpm and yarn then go straight to `registry.npmjs.org` (lockfile hashes still checked, C9), so installs stay cold, and pip goes to `pypi.org` over TLS. The container checker accepts only those registry variables, and only as public `https://` URLs. `notRunnable` allows an `eviction: "agent"` mirror to be enabled by default only if it's listed in `AGENT_ENFORCED_QUOTAS` (just `npm`). The agent's tests check that the watchdog covers every name on that list. proxpi (PyPI) caps its own file cache (`PROXPI_CACHE_SIZE`). ⚠️ The watchdog checks every 10 minutes, so a mirror can overshoot its quota in between. A **hard filesystem quota** would be the stronger layer: an XFS project quota on the volume's directory, or a fixed-size loop-mounted filesystem per mirror volume. That's a follow-up, not in v1. 🔶 Until s5 runs it ([manual checklist 11.3](MANUAL-CHECKLIST.md#113-known-decisions-to-revisit-from-m5-8)), the watchdog is tested only against a fake engine. npm still stays cold until its image digest is pinned.

Every mirror resolves names only through the rack's pinned public resolvers, never through the host's resolvers (C4); the isolation rules drop mirror-to-mirror traffic, the DNS cache included (see [NETWORK-ISOLATION.md](NETWORK-ISOLATION.md)). Their upstreams are HTTPS, so a forged answer can only make a fetch fail. Mirror containers run as uids above 60000 like jobs, so none can be a host account; for npm that's our own thin rebuild of the pinned Verdaccio image (uid 61024).

**Why jobs can't poison a mirror:** jobs can only *read* (C1). The mirror writes only bytes it fetched from its fixed upstream over TLS (C3), and lockfile hashes still check what's installed (C9). The remaining risk is a job exploiting a bug in the mirror software itself, which is what C4, C6 and C7 contain.

### 4. GitHub cache mirror (authorization stays with GitHub) 🔶
Jobs keep using `actions/cache` and the caching built into `setup-node`, `setup-gradle` and similar. A small service on the machine, the **cache mirror**, sits between the job and GitHub's cache service:

1. Every cache **lookup** goes to GitHub with the job's own token. **GitHub decides** whether this job may read this entry (PRs read their own and the base branch's cache; caches never cross repos).
2. When GitHub authorizes an entry, the mirror serves its bytes from local disk if it already has that exact entry (keyed by GitHub's storage object path). Otherwise it downloads once and keeps a copy.
3. **Uploads** go straight to GitHub, and are never put in the local copy until GitHub lists them as entries.

So a job only ever receives bytes that GitHub authorized for that job's token in that request (C1, C5). The mirror passes the job's token through but never stores it (C8).

The traffic involved: cache lookups and uploads go to `results-receiver.actions.githubusercontent.com`, and the cached bytes come from `*.blob.core.windows.net` (per GitHub's self-hosted runner reference). The mirror sits in front of the second; the first always reaches GitHub.

**The image is built, pinned (2026-12-08), and off.** `images/mirrors/cache-mirror.Dockerfile` (`ghcr.io/saturday-drive/sdrr-cache-mirror`, uid 61023) runs `packages/mirrors/src/cache-mirror-server.ts` around the decision logic in `cache-mirror.ts`, on Node verified exactly like the job images' Node. On top of the rules above, the process:
- refuses to start unless its config is exactly what `configs.ts` writes: GitHub's two hosts fixed in code (C3), its own `sdrr-svc` address, the job subnet;
- listens only on its `sdrr-svc` address (never `0.0.0.0`) and answers only clients in the job subnet (`sdrr0`); the isolation rules already enforce both (C6), this is a second layer;
- checks every upstream URL again before sending it (https, port 443, GitHub's results host or a storage host) and never follows a redirect (C3);
- serves a stored copy only after a `HEAD` through that request's signed URL returns the same strong ETag the copy was stored with; otherwise it downloads again. So C1 doesn't depend on GitHub never reusing a storage path for other bytes. A download without a strong ETag is served but never kept, and a signed URL naming a `snapshot` or `versionid` is never granted;
- streams a download to the job and to its data volume at the job's pace (memory stays flat), and keeps it only when the whole object arrived: a temp file renamed when complete. A cut-off or abandoned download is never stored;
- caps everything it stores at its quota (20 GiB): once full, it serves without keeping (no eviction yet; `sdrr cache purge` empties it);
- caps request bodies and GitHub's API answers at 1 MiB, and logs no token, signed URL, grant id, request header or storage path (C8).

Its first pin was a person's PR ([MANUAL-CHECKLIST 6.3](MANUAL-CHECKLIST.md#63-verify-a-signature-then-pin), 2026-12-08); the bot moves it like the others from then on. Pinned doesn't mean on: it stays off by default until the spike below, and a `null` digest would still refuse to run. 🔶 Tested against a fake GitHub (`packages/mirrors/test/cache-mirror-server.test.ts`) and as a container in CI on an internal network with no route to GitHub (`packages/mirrors/test/runtime.test.ts`, without gVisor). No real cache entry has gone through it.

Spike questions:
- How to route the runner's cache calls to the mirror: an endpoint override in our runner image (preferred), or intercepting only GitHub's cache hostnames with a rack CA trusted only inside job images.
- Confirming that the storage object path is stable for each cache entry (otherwise local hits are rare), and that the storage host's `HEAD` and `GET` return the same strong ETag (otherwise nothing is ever served locally). C1 holds either way: a stored copy is served only after its ETag is revalidated.
- Confirming the cache client downloads the mirror's URL with one plain `GET`: the mirror answers whole objects only, never `Range` requests.

### DNS cache 🔶
A small caching resolver (Unbound) on `sdrr-svc`. It's the **only** DNS server jobs can reach, and it forwards only to Quad9 and Cloudflare's malware-blocking resolver. Each fresh container would otherwise start with an empty DNS cache and repeat the same lookups (registry, GitHub, CDN) every job. Safety: jobs can only query it, never add records (C1). It validates DNSSEC where available, refuses private and LAN answers (including IPv6 forms that embed an IPv4 address: 6to4 and NAT64), and is hardened like the mirrors (C7). `sdrr cache purge` flushes it.

**Started by the agent** (issue #25). 🔶 Tested against fakes only.
- **When:** in every preflight, once the isolation rules and the rack engine are verified (`MirrorManager.ensure` in `packages/agent/src/mirrors.ts`). Enroll and `sdrr isolate --test` start the DNS cache the same way, once the rules check out: enroll runs before the agent exists.
- **What it does:** it writes each runnable mirror's generated config under `/var/lib/sdrr/mirrors/<name>/` (mode 0644, read by the mirror's non-root uid). It keeps a running container only if that container carries the `sdrr.spec` label of exactly the current spec: a hash of its docker arguments (pinned image digest and hardening included) and its config. Otherwise it starts a fresh container. An image pin bump or a hardening change therefore reaches running mirrors, and the data volume is kept.
- **Only the agent starts mirrors** (issue #40 S5). They run with `--restart no`, so the rack engine never brings one back at boot, before the first preflight has verified the rules (C4, C6). A crashed or exited mirror, the DNS cache included, is started again by the next `ensure`, which runs before every job; a job that's already running loses DNS until then and fails if it resolves anything (no leak). Every start's arguments go through `mirrorArgsProblems` (`packages/mirrors/src/container.ts`), an allowlist like the job containers' checker: private IPC and cgroup namespaces, logs off (`--log-driver none`, C8), the exact mounts, image, command, env and sysctls, and nothing else (C7).
- **Images:** a missing mirror image is pulled in the background, never inside preflight. Enroll and `isolate --test` pull it first, because a person is waiting.
- **If the DNS cache isn't running, preflight fails and no runner is requested.** That includes while its image is still being pulled.
- **Package mirrors:** one that isn't running is retried at the next preflight, and jobs use the public registry meanwhile.
- **After a restart:** no `eviction: "agent"` mirror starts before the first quota round. The quota watchdog's stops live in memory, so this keeps a mirror it had stopped from coming back on its over-quota volume. `ensure` and the watchdog run one at a time.
- **Self-test:** it requires the cache to resolve `api.github.com` (`dns_rack_cache`).
- **OOM:** the cache runs with `--oom-score-adj -500`, like the agent and the rack engine, so under host memory pressure the kernel should pick a job first. 🔶 Whether gVisor's sandbox processes inherit that is checked in [MANUAL-CHECKLIST 9.7b](MANUAL-CHECKLIST.md#97b-the-agent-starts-the-dns-cache-and-jobs-stop-without-it).

**Purges and the agent take one lock** (issue #27). 🔶 Tested against fakes only.
- **The lock:** a file, `/run/sdrr/mirrors.lock` (`packages/agent/src/mirror-lock.ts`). It's created exclusively and records who holds it: pid, what and since when.
- **Who takes it:** `sdrr cache purge`, the agent's `ensure` and every quota round, and the DNS-cache start in enroll and `isolate --test`.
- **While a purge holds it** (from the agent's next `ensure` on; a job that passed preflight just before keeps its mirror settings, and its DNS stops answering until the purge restarts the cache, which is no leak: the rules allow only the rack cache):
  - the agent starts and measures nothing;
  - no mirror counts as up, so jobs use the public registries;
  - preflight fails on the DNS cache, so no runner is requested.
- **Waiting:** the agent waits 10 s for the lock; the CLI waits 2 minutes, then refuses, naming the holder.
- **Stale locks:** a lock whose holder is gone is removed, and whoever removes it (agent or CLI) logs that. "Gone" means its pid isn't running, or now belongs to another process (a different start time). A stale lock is broken by renaming it away and checking it didn't change, so two processes never both hold it. Ctrl-C in `sdrr cache purge` releases it.
- **A failed wipe:** a mirror whose container or volume couldn't be removed isn't started again on its old volume. It stays stopped, and jobs use the public registry until a purge succeeds. A purge that removed nothing at all says "nothing was purged", never "cache emptied".
- **Restarts:** every restart, after a purge or after the watchdog's purge of an over-quota mirror, goes through the same start as `ensure`: config, spec label, image. So the next preflight leaves the fresh container alone.

🔶 Tested only in Docker on a dev machine, not yet on a rack host: `packages/mirrors/test/runtime.test.ts` runs the generated config in the pinned image on an internal network (mirror names answer, LAN names don't, private and 6to4/NAT64 answers from an upstream are dropped). DNS-over-TLS to the real upstreams and DNSSEC failures (`SERVFAIL` for a broken signature) need the internet, so they're checked on s5 ([manual checklist](MANUAL-CHECKLIST.md#step-10-dns-cache-checks), step 10).

### 5. Git checkout ✅
Use the default shallow clone (`fetch-depth: 1`). A local git mirror would need repo credentials on the host, so it's deferred (v2 at the earliest).

### 6. Keeping caches hot for heavy repos
GitHub can't send a repo's jobs to the machine that already has its caches. For heavy pipelines (for example appNow's Gradle), an admin can give one or two strong machines a pool label (`pool-appnow`), and that repo's heavy jobs target it. Caches stay hot without loosening any rule.

## What stays cold

- **The first run of each repo on each machine.** Mirrors and caches are per machine. Sharing one mirror across a home's machines would mean letting jobs reach the LAN, so it's not allowed.
- **Uploads** to GitHub's cache still go at home upload speed. Two habits keep them rare:
  1. **Cache keys based on lockfiles**, so an entry is only re-saved when dependencies change.
  2. **Only save caches from `main`.** PR jobs restore but never upload. GitHub's branch rules already make PR-saved caches mostly unusable by other branches, so uploading them costs time for little gain. See the pattern in [USING-THE-RACK.md](USING-THE-RACK.md#cache-pattern-restore-everywhere-save-only-on-main).

## Speed unknowns that M2 must measure

The runtime choice (gVisor vs micro-VM, see [SANDBOX.md](SANDBOX.md#the-runtime-gvisor-or-a-micro-vm-chosen-in-m2)) probably matters more for speed than any cache. gVisor is known to slow workloads with many small-file operations, which describes `npm ci`, `git checkout` and Gradle. Micro-VMs are faster on disk but use more RAM per job.

The full test plan (workloads, cache states C0/C1/C2, method, results format and decision rule) is in [TEST-PLAN-M2.md](TEST-PLAN-M2.md). What we learn is kept by hardware tier in [PERFORMANCE.md](PERFORMANCE.md), so it carries over from old machines to servers.

## Network rules this adds

`sdrr0` (jobs) → `sdrr-svc` (mirrors): **only** the mirror ports. `sdrr-svc` → internet: **only** the fixed upstream hosts, with the full `lan-deny` set always applied. `sdrr-svc` → `sdrr0`: dropped. The discovery self-test gains checks that a job can't reach mirror admin ports, and that a mirror can't be made to fetch a LAN or arbitrary URL.
