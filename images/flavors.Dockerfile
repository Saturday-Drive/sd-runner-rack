# sd-runner-rack image flavors (docs/CACHING.md "Toolchains baked into images").
#
# One file, five flavor targets (plus helper stages), all on GitHub's official runner image:
#   base   (default, no label)  git, curl, jq, build-essential, Python 3, Node 24 LTS,
#                               GitHub CLI; a read-only tool cache with Node 24
#   node   (label img-node)     base + Node 22 (also in the tool cache), Corepack
#                               with pnpm 10 and 9, yarn 1
#   php    (label img-php)      node + PHP 8.0-8.5 side by side (default 8.3),
#                               Xdebug and pcov installed but off, Composer 2, wp-cli
#   wp     (label img-wp)       php + MariaDB (socket only), WordPress latest,
#                               previous, minimum and the golden E2E matrix's
#                               pinned versions, with the test library and a
#                               pre-installed test database each
#   wp-e2e (label img-wp-e2e)   wp + Cypress, Chrome for Testing, the browser E2E
#                               toolkit and the baked WordPress.org plugins
#                               (Ninja Forms core, MailPoet); 8 GB RAM class only
# Build:  docker build -f images/flavors.Dockerfile --target <flavor> -t sdrr/<flavor> images
#
# What every flavor guarantees (images/flavors.json is the machine-readable
# version, and images/test/flavors.test.ts checks this file against it):
#   - Never a possible host account (CLAUDE.md): the image's `runner` user and
#     its files are uid/gid 61000 (JOB_USER); the agent starts the runner with
#     `--user 61001:61001` (RUNNER_USER, packages/isolation/src/container.ts).
#   - No sudo and no setuid/setgid binaries. The upstream image gives `runner`
#     passwordless sudo; jobs here have no way to become root, and run with
#     --security-opt no-new-privileges anyway (SANDBOX.md).
#   - No Docker tooling: v1 jobs can't use Docker (NETWORK-ISOLATION "Known gaps").
#   - Works with a read-only root. The agent mounts a fresh scratch directory
#     on each writable path: /home/runner/_work, /home/runner/_diag, /tmp and
#     /home/runner/_cfg (SCRATCH_MOUNTS in packages/isolation/src/container.ts),
#     and sets HOME to /home/runner/_work/_home, TMPDIR to /tmp and the
#     runner's tool cache variable to this image's read-only
#     /opt/hostedtoolcache (FIXED_ENV there). The ENV values below (HOME in
#     /tmp/home) are what a plain `docker run` of the image gets. The agent
#     writes the runner's config files from the JIT config into _cfg, where
#     the base stage's links point, and starts `bin/Runner.Listener run`
#     with no --jitconfig (RUNNER_CMD in packages/agent/src/job.ts says why
#     neither run.sh nor --jitconfig works in this image).
#   - The runner can't replace itself: its files are root-owned and not
#     writable by the job, always (no build switch turns this off).
#   - Every download is pinned and verified before use: base images by digest,
#     Node by a GPG-signed SHASUMS256.txt plus a pinned SHA-256, Composer by
#     its GPG signature plus a pinned SHA-256, wp-cli by its GPG signature,
#     its published SHA-512 and a pinned SHA-256, the GitHub CLI by a pinned
#     SHA-256 that must equal its release's published checksum (attestation
#     checked by a person when the pin moves), pnpm/yarn by sha512 through
#     Corepack, WordPress core and the wordpress-develop test library (wp) by
#     our own SHA-256 in images/wp/versions.txt (wordpress.org signs nothing
#     we could check). Ubuntu packages come from the signed Ubuntu archive; the php
#     flavor's other PHP versions from Ondřej Surý's PPA, signed by a key
#     pinned by fingerprint and limited by apt preferences to exact package
#     names (their versions float with security updates, which the weekly
#     rebuild picks up; each build records them in /opt/php/packages.txt).
#   - Package managers point at the rack's local mirrors (CACHING.md layer 3),
#     resolved by the rack DNS cache. Lockfile integrity checks stay on (C9).
#
# Pins change only by reviewed PR (THREAT-MODEL "Supply chain"). The
# images.yml workflow opens a PR when actions/runner releases a new version.

# actions/runner v2.338.2 (released 2026-10-26), image index digest from
# `docker buildx imagetools inspect ghcr.io/actions/actions-runner:2.338.2`.
ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300
# Ubuntu 24.04 build of 2026-11-10, only for the verify-and-fetch stage. Index
# digest from the Docker Hub registry manifest for ubuntu:noble-20261110.
ARG FETCH_IMAGE=ubuntu:noble-20261110@sha256:73b999393d07f2bf65a40373778a44dc9a6d54ad7718d29247d8ff9413c4d6a8

# ---------------------------------------------------------------------------
# fetch: download and verify toolchains. Nothing from this stage reaches a
# job except the verified files copied out below.
# ---------------------------------------------------------------------------
FROM ${FETCH_IMAGE} AS fetch
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg xz-utils; \
    rm -rf /var/lib/apt/lists/*
COPY fetch-toolchains.sh /fetch/fetch-toolchains.sh
COPY keys/ /fetch/keys/

ARG TARGETARCH
# Node.js: SHA-256 values from each release's GPG-signed SHASUMS256.txt
# (signed by 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356, an active releaser
# listed in nodejs/node's README; checked again at build time). 24.22.3
# (2026-11-10) and 22.23.5 (2026-11-11): both signatures checked on 2026-11-19
# with gpgv against images/keys/nodejs-release-keys.asc.
ARG NODE24_VERSION=v24.22.3
ARG NODE24_SHA256_X64=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
ARG NODE24_SHA256_ARM64=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c
ARG NODE22_VERSION=v22.23.5
ARG NODE22_SHA256_X64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
ARG NODE22_SHA256_ARM64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09
# Composer 2.11.2 (released 2026-11-10), signed by the Packagist Conductors
# key 161DFBE342889F01DDAC4E61CBB3D576F2A0946F, the key composer/composer's
# own release workflow signs with (.github/workflows/release.yml).
ARG COMPOSER_VERSION=2.11.2
ARG COMPOSER_SHA256=dd158c0afd41d15fac89e1b4e47b5d42911fe316c3687cd5edac98319b25d028
# wp-cli 2.12.0 (released 2025-05-07, the newest release on 2026-11-19), from
# its GitHub release. Signed by the WP-CLI Releases key
# 63AF7AA15067C05616FDDD88A3A2E8F226F0BC06, the key the WP-CLI handbook's
# install guide points to (wp-cli/builds wp-cli.pgp). Signature, published
# .sha512 and this SHA-256 checked on 2026-11-19; checked again at build time.
ARG WPCLI_VERSION=2.12.0
ARG WPCLI_SHA256=ce34ddd838f7351d6759068d09793f26755463b4a4610a5a5c0a97b68220d85c
# GitHub CLI 2.103.3 (released 2026-10-26, the newest release at least 14 days
# old on 2026-11-20), the static release tarball from cli/cli. These SHA-256
# values agree with the release's gh_2.103.3_checksums.txt, the release API's
# asset digests and our own download, and both tarballs passed
# `gh attestation verify <tarball> --repo cli/cli` (signer
# cli/cli/.github/workflows/deployment.yml@refs/heads/trunk) on 2026-11-20.
# The build checks the pin against the published checksums file again.
ARG GH_VERSION=2.103.3
ARG GH_SHA256_AMD64=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
ARG GH_SHA256_ARM64=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63

RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64;   s24="$NODE24_SHA256_X64";   s22="$NODE22_SHA256_X64";   sgh="$GH_SHA256_AMD64" ;; \
      arm64) arch=arm64; s24="$NODE24_SHA256_ARM64"; s22="$NODE22_SHA256_ARM64"; sgh="$GH_SHA256_ARM64" ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    bash /fetch/fetch-toolchains.sh gh "$GH_VERSION" "${TARGETARCH:-amd64}" "$sgh" /out/gh; \
    bash /fetch/fetch-toolchains.sh node "$NODE24_VERSION" "$arch" "$s24" \
      /fetch/keys/nodejs-release-keys.asc /fetch/keys/nodejs-release-keys.fingerprints /out/node24; \
    bash /fetch/fetch-toolchains.sh node "$NODE22_VERSION" "$arch" "$s22" \
      /fetch/keys/nodejs-release-keys.asc /fetch/keys/nodejs-release-keys.fingerprints /out/node22; \
    bash /fetch/fetch-toolchains.sh composer "$COMPOSER_VERSION" "$COMPOSER_SHA256" \
      /fetch/keys/composer-release-key.asc /fetch/keys/composer-release-key.fingerprint /out/composer; \
    bash /fetch/fetch-toolchains.sh wpcli "$WPCLI_VERSION" "$WPCLI_SHA256" \
      /fetch/keys/wp-cli-release-key.asc /fetch/keys/wp-cli-release-key.fingerprint /out/wp; \
    # The PPA's apt key: only the pinned fingerprint becomes a keyring.
    bash /fetch/fetch-toolchains.sh aptkey \
      /fetch/keys/ondrej-php-ppa-key.asc /fetch/keys/ondrej-php-ppa-key.fingerprint /out/apt/ondrej-php.gpg

# ---------------------------------------------------------------------------
# base: the default flavor.
# ---------------------------------------------------------------------------
FROM ${RUNNER_IMAGE} AS base
USER root
# Self-update is blocked unconditionally: the runner's own files are
# root-owned and read-only for the job user, so a self-update can't install
# even if GitHub asks for one. images/test-flavors-runtime.sh checks the
# ownership and modes directly, with a writable root fs, so the read-only root
# can't hide a regression. There's no documented switch to turn self-update
# off for JIT runners:
# generate-jitconfig takes no such setting, `config.sh --disableupdate` is
# never run for them, and the listener starts SelfUpdater on every refresh
# message (actions/runner v2.338.2 src/Runner.Listener/Runner.cs, the
# AgentRefreshMessage / RunnerRefreshMessage branches). 🔶 What the runner
# does after the failed update (exit, or keep listening) is checked in M4's
# end-to-end run; the agent restarts a warm runner that exits either way.
# Rebuilding on every actions/runner release keeps refreshes from being sent.

RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends build-essential python3 xz-utils zstd ca-certificates; \
    # No way to root: drop sudo (and its NOPASSWD sudoers line) completely.
    # The package refuses to uninstall without this confirmation.
    SUDO_FORCE_REMOVE=yes apt-get purge -y --auto-remove sudo; \
    rm -f /etc/sudoers /etc/sudoers.d/* ; \
    rm -rf /var/lib/apt/lists/*; \
    # No Docker tooling in v1 jobs (and no socket is ever mounted).
    rm -f /usr/bin/docker /usr/bin/dockerd /usr/bin/docker-init /usr/bin/docker-proxy \
          /usr/bin/containerd /usr/bin/containerd-shim-runc-v2 /usr/bin/ctr /usr/bin/runc; \
    rm -rf /usr/local/lib/docker /home/runner/k8s /home/runner/k8s-novolume; \
    # The job user: upstream's `runner` (uid 1001) moves to 61000, in no
    # supplementary groups (upstream adds it to sudo and docker).
    groupmod -g 61000 runner; \
    usermod -u 61000 -g 61000 -G "" -d /home/runner -s /usr/sbin/nologin runner; \
    groupdel docker || true; \
    # Runner files: root-owned and not writable by the job (upstream: 777
    # home). This is what blocks self-update; there is deliberately no switch.
    chown -R root:root /home/runner; chmod -R go-w /home/runner; \
    chmod 0755 /home/runner; \
    # Mount points for the per-job scratch volumes (SANDBOX "Each job's container").
    install -d -o 61000 -g 61000 -m 0700 /home/runner/_work /home/runner/_diag /home/runner/_cfg; \
    # The runner reads its config files (.runner, .credentials,
    # .credentials_rsaparams) from its root directory, and it reads them in
    # HostContext's constructor, BEFORE it would handle `--jitconfig`
    # (actions/runner v2.338.2 src/Runner.Common/HostContext.cs 222 ->
    # 302-304: .NET's File.Exists is true for these links while their target
    # is missing, so it aborts). With a read-only root they live in the _cfg
    # scratch mount behind these links. So the agent (its net side decodes
    # the JIT config, root writes the files unread) puts every file into _cfg, and starts `bin/Runner.Listener
    # run` WITHOUT --jitconfig, and never run.sh (it copies run-helper.sh into
    # this read-only directory and exits): the one-time config never appears
    # on a command line or in an environment. A missing file makes the
    # runner abort at start (tested), which fails closed. 🔶 That the JIT
    # config holds exactly these three files is checked at the first real
    # runner start (docs/MANUAL-CHECKLIST.md 12.1).
    for f in .runner .credentials .credentials_rsaparams; do ln -s "_cfg/$f" "/home/runner/$f"; done

COPY --from=fetch /out/node24 /opt/node24
COPY --from=fetch /out/gh /usr/local/bin/gh

# The read-only tool cache (CACHING.md layer 2): actions/setup-node looks here
# (the runner passes RUNNER_TOOL_CACHE to every step) and finds the baked,
# verified Node without a download. Each entry is a link to /opt/node<N>, the
# fetch stage's verified install; a version that isn't baked makes setup-*
# fail (it can't write here), never download silently. images/toolcache.sh
# has the layout and the source it follows. The version directory is the
# verified binary's own version (setup-node refuses any other name); the
# runtime test checks it against the pin above.
ARG TARGETARCH
RUN --mount=type=bind,source=toolcache.sh,target=/sdrr/toolcache.sh \
    set -eu; v="$(/opt/node24/bin/node --version)"; \
    bash /sdrr/toolcache.sh add /opt/hostedtoolcache node "${v#v}" "${TARGETARCH:-amd64}" /opt/node24; \
    bash /sdrr/toolcache.sh verify /opt/hostedtoolcache

ENV PATH=/opt/node24/bin:$PATH \
    HOME=/tmp/home \
    TMPDIR=/tmp \
    RUNNER_TOOL_CACHE=/opt/hostedtoolcache \
    # GitHub CLI: no telemetry, no update checks, never a prompt.
    GH_TELEMETRY=false \
    GH_NO_UPDATE_NOTIFIER=1 \
    GH_NO_EXTENSION_UPDATE_NOTIFIER=1 \
    GH_PROMPT_DISABLED=1 \
    # Local mirrors on the sdrr-svc bridge, by name (the rack DNS cache serves
    # *.mirror.sdrr.internal). Values must match packages/mirrors.
    NPM_CONFIG_REGISTRY=http://npm.mirror.sdrr.internal:4873/ \
    YARN_REGISTRY=http://npm.mirror.sdrr.internal:4873/ \
    YARN_NPM_REGISTRY_SERVER=http://npm.mirror.sdrr.internal:4873/ \
    COREPACK_NPM_REGISTRY=http://npm.mirror.sdrr.internal:4873/ \
    PIP_INDEX_URL=http://pypi.mirror.sdrr.internal:5000/index/ \
    PIP_TRUSTED_HOST=pypi.mirror.sdrr.internal \
    # Integrity stays on (C9): npm checks lockfile hashes by default; make the
    # audit/fund chatter quiet and never let npm update itself.
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

# Last step of every flavor: strip setuid/setgid bits anything may have added.
RUN find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
# Every flavor is built FROM base, so these two reach all of them: the notice
# (images/NOTICE: Saturday Drive's own files are all rights reserved, the
# third-party software keeps its licenses) and the matching OCI labels, which
# also replace the runner base image's own. Checked by image-notice.test.ts.
# The directory first: a COPY --chmod would give a directory it creates the
# file's 0644 too (no x bit: nobody but root could read the notice).
RUN install -d -m 0755 -o 0 -g 0 /usr/share/doc/sdrr
COPY --chown=0:0 --chmod=0644 NOTICE /usr/share/doc/sdrr/NOTICE
LABEL org.saturdaydrive.sdrr.flavor="base" \
      org.saturdaydrive.sdrr.label="" \
      org.opencontainers.image.vendor="Saturday Drive" \
      org.opencontainers.image.licenses="LicenseRef-SaturdayDrive-SeeNotice"
USER 61000:61000
WORKDIR /home/runner

# ---------------------------------------------------------------------------
# node: base + Node 22 and the JS package managers.
# ---------------------------------------------------------------------------
FROM base AS node
USER root
COPY --from=fetch /out/node22 /opt/node22
# Corepack (bundled with Node 24) installs each package manager and checks it
# against the sha512 given here (from the npm registry's dist.integrity for
# that exact version) and npm's signing keys. Installs come from the public
# registry at build time; at run time the mirror is used. COREPACK_HOME is
# read-only at run time, so these baked versions are what's available
# offline; the pilot repos pin pnpm 9.15.0 (nf-four) and yarn 1.22.22
# (ninja-forms). 🔶 A repo pinning another version needs it added here.
ENV COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN set -eux; \
    export COREPACK_NPM_REGISTRY=https://registry.npmjs.org; \
    corepack enable --install-directory /usr/local/bin pnpm yarn; \
    corepack install -g \
      pnpm@10.34.9+sha512.f49b5a8ea0fdedb44bb3c0c1d6575092a53c2950d95b7ad15df11f17974877a2de3a01c07e934e9b28ce716e51c09a94962c7306d09be2e1e4b18a8c8762fd32 \
      pnpm@9.15.0+sha512.76e2379760a4328ec4415815bcd6628dee727af3779aaa4c914e3944156c4299921a89f976381ee107d41f12cfa4b66681ca9c718f0668fa0831ed4c6d8ba56c \
      yarn@1.22.22+sha512.a6b2f7906b721bba3d67d4aff083df04dad64c399707841b7acf00f6b133b7ac24255f2652fa22ae3534329dc6180534e98d17432037ff6fd140556e2bb3137e; \
    chmod -R a+rX,go-w /opt/corepack /opt/node22
# Node 22 joins Node 24 in the read-only tool cache (see the base stage), so
# setup-node with node-version 22 (or an .nvmrc of 22) finds it offline.
ARG TARGETARCH
RUN --mount=type=bind,source=toolcache.sh,target=/sdrr/toolcache.sh \
    set -eu; v="$(/opt/node22/bin/node --version)"; \
    bash /sdrr/toolcache.sh add /opt/hostedtoolcache node "${v#v}" "${TARGETARCH:-amd64}" /opt/node22; \
    bash /sdrr/toolcache.sh verify /opt/hostedtoolcache
RUN find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
LABEL org.saturdaydrive.sdrr.flavor="node" \
      org.saturdaydrive.sdrr.label="img-node"
USER 61000:61000

# ---------------------------------------------------------------------------
# php: node + PHP 8.0-8.5 side by side, Composer and wp-cli
# (docs/WP-TESTING.md 2.3). Built on the node flavor, so the JS unit tests get
# the pinned Node 22 (/opt/node22/bin) and yarn 1 / pnpm through Corepack
# exactly as there; Node 24 stays the default `node` like every flavor.
# ---------------------------------------------------------------------------
FROM node AS php
USER root
# The versions this image ships; a workflow picks one by putting
# /opt/php/<ver>/bin first on PATH. PHP_DEFAULT is Ubuntu 24.04's own PHP and
# is what plain `php` runs. Every other version, plus Xdebug, pcov and
# php-common for all, comes from Ondřej Surý's PPA (Launchpad
# ~ondrej/+archive/ubuntu/php), limited to the exact packages named in
# images/apt/ondrej-php.pref. Its key is pinned in images/keys/ and checked
# by fingerprint in the fetch stage; apt then checks the signed InRelease
# with it. If the PPA or its key goes away, the build fails (apt-get update
# --error-on=any, then the install): there is no fallback. Exact package
# versions are printed in the build log and kept in /opt/php/packages.txt.
# PHP 8.0 and 8.1 get no security fixes upstream: test targets only, inside
# the sandbox.
ARG PHP_VERSIONS="8.0 8.1 8.2 8.3 8.4 8.5"
ARG PHP_DEFAULT=8.3
COPY --from=fetch /out/apt/ondrej-php.gpg /etc/apt/keyrings/ondrej-php.gpg
COPY apt/ondrej-php.sources /etc/apt/sources.list.d/ondrej-php.sources
COPY apt/ondrej-php.pref /etc/apt/preferences.d/ondrej-php.pref
# php-setup.sh installs, turns Xdebug and pcov off (failing the build if that
# fails), links /opt/php/<ver>/bin/php, keeps `php` on PHP_DEFAULT, records the
# package versions and checks all of it. It's bind-mounted, not copied in.
RUN --mount=type=bind,source=php-setup.sh,target=/sdrr/php-setup.sh \
    bash /sdrr/php-setup.sh install "$PHP_DEFAULT" $PHP_VERSIONS
COPY --from=fetch /out/composer /usr/local/bin/composer
COPY --from=fetch /out/wp /usr/local/bin/wp
# Coverage is off in every version. To turn it on for one run:
#   php -d zend_extension=xdebug.so -d xdebug.mode=coverage ...
#   php -d extension=pcov.so -d pcov.enabled=1 ...
ENV COMPOSER_HOME=/tmp/home/.composer \
    COMPOSER_NO_INTERACTION=1 \
    WP_CLI_CACHE_DIR=/tmp/home/.wp-cli/cache
RUN find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
LABEL org.saturdaydrive.sdrr.flavor="php" \
      org.saturdaydrive.sdrr.label="img-php" \
      org.saturdaydrive.sdrr.php-versions="${PHP_VERSIONS}" \
      org.saturdaydrive.sdrr.php-default="${PHP_DEFAULT}"
USER 61000:61000

# ---------------------------------------------------------------------------
# fetch-wp: WordPress core and the wordpress-develop test library for the wp
# flavor, each archive checked against OUR SHA-256 in images/wp/versions.txt
# (core also against wordpress.org's published SHA-1) before it is unpacked.
# wordpress.org signs no release archive we could check (WP-TESTING 2.5).
# A separate stage, so building the other flavors downloads none of it.
# ---------------------------------------------------------------------------
FROM fetch AS fetch-wp
COPY wp-pins.sh /fetch/wp-pins.sh
COPY wp/versions.txt /fetch/wp-versions.txt
# Modes are set here, so the copy below lands root-owned and read-only for the
# job without a chown/chmod layer (that would store every file twice).
RUN bash /fetch/wp-pins.sh fetch /fetch/wp-versions.txt /out/wordpress \
    && chown -R 0:0 /out/wordpress && chmod -R a+rX,go-w /out/wordpress

# ---------------------------------------------------------------------------
# wp: php + MariaDB + baked WordPress versions, for WordPress's own test
# suite (WP_UnitTestCase) with no Docker in the job (docs/WP-TESTING.md 2.5).
#   - MariaDB server from Ubuntu 24.04's own signed archive (no third-party
#     repository), run by the job user inside the job's container, socket
#     only (skip-networking), datadir on the job's SSD scratch, never tmpfs:
#     /usr/local/bin/wp-db, settings in /opt/wp/mariadb.cnf.
#   - WordPress latest, previous, minimum and the exact versions the Ninja
#     Forms golden E2E matrix pins (images/wp/versions.txt, golden rows) at
#     /opt/wp/<version>/core, the test library (tests/phpunit/includes and
#     data at the release's wordpress-develop tag commit) at
#     /opt/wp/<version>/tests with a generated wp-tests-config.php, and a
#     pre-installed database at /opt/wp/<version>/db.tar.zst, all read-only.
#   - A job runs `eval "$(wp-test-setup latest)"`, then its own phpunit.
# install-wp-tests.sh is never run: it downloads without checksums.
# The php flavor's labels (php-versions, php-default) carry over.
# ---------------------------------------------------------------------------
FROM php AS wp
USER root
# Only Ubuntu's own packages (no mariadb name is in the PPA's allow list in
# images/apt/ondrej-php.pref, so apt can't take one from there); the build
# fails unless the server is Ubuntu noble's build. Exact versions are kept in
# /opt/wp/packages.txt. mariadb-client-core has the `mariadb` client wp-db
# uses (no mariadb-admin, no Perl tools).
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends mariadb-server-core mariadb-client-core; \
    rm -rf /var/lib/apt/lists/*; \
    for p in mariadb-server-core mariadb-client-core mariadb-common libmariadb3; do \
      v="$(dpkg-query -W -f='${Version}' "$p")"; \
      echo "$v" | grep -qE '^1:10\.11\.[0-9]+-0ubuntu0\.24\.04\.[0-9]+$' || { echo "$p $v is not Ubuntu 24.04's"; exit 1; }; \
    done; \
    # And nothing but PHP carries a PHP PPA build (those versions say deb.sury.org).
    others="$(dpkg-query -W -f='${Package} ${Version}\n' | grep -F deb.sury.org | grep -vE '^php' || true)"; \
    [ -z "$others" ] || { echo "non-PHP packages from the PHP PPA: $others"; exit 1; }; \
    install -d -m 0755 /opt/wp; \
    dpkg-query -W -f='${Package}\t${Version}\n' mariadb-server-core mariadb-client-core mariadb-common libmariadb3 > /opt/wp/packages.txt
COPY --from=fetch-wp /out/wordpress/ /opt/wp/
COPY wp/mariadb.cnf /opt/wp/mariadb.cnf
COPY --chmod=0755 wp/wp-db wp/wp-test-setup wp/wp-tests-config /usr/local/bin/
# One wp-tests-config.php per version, where the test bootstrap looks for it.
# Everything under /opt/wp is root's and read-only for the job.
# Files identical across versions are hard links (wp-pins.sh link_identical):
# never write into an existing file under /opt/wp/<version> here (`>`, `>>`,
# a per-file chmod), it would change every linked version. Only new files.
RUN set -eux; \
    test -z "$(find /opt/wp -mindepth 3 -name wp-tests-config.php -print -quit)"; \
    while read -r role v _; do wp-tests-config > "/opt/wp/$v/tests/wp-tests-config.php"; done < /opt/wp/versions; \
    test -z "$(find /opt/wp -name wp-tests-config.php -links +1 -print -quit)"; \
    install -d -o 61000 -g 61000 -m 0700 /opt/wp-bake
# The pre-installed databases, made by the job user with the job's own
# settings (any failure fails the build), then handed to root read-only.
USER 61000:61000
RUN --mount=type=bind,source=wp/bake-db.sh,target=/sdrr/bake-db.sh \
    HOME=/tmp/home bash /sdrr/bake-db.sh /opt/wp /opt/wp-bake
USER root
RUN set -eux; \
    while read -r role v _; do \
      test -s "/opt/wp-bake/$v.tar.zst"; \
      mv "/opt/wp-bake/$v.tar.zst" "/opt/wp/$v/db.tar.zst"; \
    done < /opt/wp/versions; \
    rm -rf /opt/wp-bake /tmp/home /tmp/tmp.*; \
    chown 0:0 /opt/wp/*/db.tar.zst; chmod 0644 /opt/wp/*/db.tar.zst; \
    # Nothing under /opt/wp the job could change.
    test -z "$(find /opt/wp \( ! -user 0 -o ! -group 0 -o -perm /022 \) -print -quit)"
ENV SDRR_WP_DIR=/tmp/sdrr-wp
RUN find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
LABEL org.saturdaydrive.sdrr.flavor="wp" \
      org.saturdaydrive.sdrr.label="img-wp"
USER 61000:61000

# ---------------------------------------------------------------------------
# fetch-e2e: the Cypress binary and the browser for the wp-e2e flavor, each
# checked against OUR SHA-256 here and against the digest its own server
# publishes (images/wp-e2e/fetch-e2e.sh; neither upstream signs them).
# amd64 only: Chrome for Testing has no linux arm64 build.
# ---------------------------------------------------------------------------
FROM fetch AS fetch-e2e
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends unzip jq; \
    rm -rf /var/lib/apt/lists/*
COPY wp-e2e/fetch-e2e.sh /fetch/fetch-e2e.sh
ARG TARGETARCH
# Cypress 14.5.4 (2025-08-07, the last 14.x), the version the E2E toolkit's
# lockfile resolves `cypress ^14.0.2` to (images/wp-e2e/toolkit.package-lock.json;
# packages/mirrors/test/wp-e2e-flavor.test.ts keeps them equal). SHA-256 from our own
# download on 2026-11-20; the SHA-512 is the one cdn.cypress.io publishes
# (x-amz-meta-checksum, what Cypress's own installer checks), and our
# download matched it.
ARG CYPRESS_VERSION=14.5.4
ARG CYPRESS_SHA256_X64=9461fc54dadc6b2d018c428522d520882d057ed826cda40ebc9272aaceece4bb
ARG CYPRESS_SHA512_X64=a3ee6dda87fec955cf4c4aff8e26043ed19cbf94aeec5bce9ad6458833ad235ce8cb0f54c3022290d837c4b33f12f40e421f0029b67b8b877939d1e1211459e1
# Chrome for Testing 157.0.8103.78, the last 157 build. HELD below 158 on
# purpose: Chrome 158 rejects the CDP call Cypress makes between spec files
# (Storage.clearDataForOrigin with origin '*'; Chromium commit bdfe61c, first
# in 158.0.8108.0), so every Cypress before 16.3.0 stops at the second spec
# of a `cypress run` with "* is not a valid URL" (cypress-io/cypress#35195,
# fixed in 16.3.0). The toolkit asks for Cypress ^14, so Chrome moves past 157
# only after the toolkit moves to Cypress >= 16.3.0
# (packages/mirrors/test/wp-e2e-flavor.test.ts refuses 158+ with an older
# Cypress; images/test-wp-e2e-smoke.sh runs two specs in each browser). The
# cost: a Chrome major that no longer gets security fixes, online in a rack
# job (only LAN ranges are blocked), so third-party content a page loads
# could exploit it and run code as the job user in the job's sandbox, where
# the job's own code runs anyway (Cypress's Electron, Chromium 130, is older
# still). Accepted in docs/THREAT-MODEL.md; docs/WP-TESTING.md 2.5.
# Why Chrome for Testing, not the google-chrome-stable .deb: Google's
# repository serves only the current build (older pool files return 404,
# checked 2026-11-20), so an exact pin would break the build at every Chrome
# release; Chrome for Testing keeps each version at a fixed URL and is what
# Cypress recommends. Its trade-off: no signature, so this SHA-256 (our
# download, 2026-11-21; it matched the MD5 Google Cloud Storage publishes,
# n3ml73xVw0ZMdH0ruvsZVg==) is the control.
ARG CHROME_VERSION=157.0.8103.78
ARG CHROME_SHA256_X64=9223832977a13db3646201b1341c1f9cf08afa3ceae92540116d7b0c062364fb
RUN set -eux; \
    [ "${TARGETARCH:-amd64}" = amd64 ] || { echo "wp-e2e is amd64 only (no Chrome for Testing for ${TARGETARCH})"; exit 1; }; \
    bash /fetch/fetch-e2e.sh cypress "$CYPRESS_VERSION" "$CYPRESS_SHA256_X64" "$CYPRESS_SHA512_X64" /out/cypress-cache; \
    bash /fetch/fetch-e2e.sh chrome "$CHROME_VERSION" "$CHROME_SHA256_X64" /out/chrome; \
    chown -R 0:0 /out; chmod -R a+rX,go-w /out

# ---------------------------------------------------------------------------
# fetch-wp-plugins: the WordPress.org plugins the wp-e2e flavor bakes (Ninja
# Forms core for every add-on's E2E run; MailPoet, opt-in, for the mailpoet
# add-on), each zip checked against OUR SHA-256 in images/wp-e2e/plugins.txt
# before it is unpacked, every member a plain file or directory under
# <slug>/, and the main file's Version: header the pinned one
# (images/wp-e2e/plugin-pins.sh fetch). wordpress.org signs no plugin zip;
# its per-file checksums were cross-checked when the pin was made
# (plugin-pins.sh pin / verify, a person, docs/E2E-ADDONS.md).
# ---------------------------------------------------------------------------
FROM fetch AS fetch-wp-plugins
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends unzip; \
    rm -rf /var/lib/apt/lists/*
COPY wp-e2e/plugin-pins.sh /fetch/plugin-pins.sh
COPY wp-e2e/plugins.txt /fetch/plugins.txt
# Root-owned and read-only here, so the copy below needs no chown/chmod layer.
RUN bash /fetch/plugin-pins.sh fetch /fetch/plugins.txt /out/plugins \
    && chown -R 0:0 /out/plugins && chmod -R a+rX,go-w /out/plugins

# The reviewed E2E snapshots (wp/e2e/toolkit and wp/e2e/data, pinned by
# wp/e2e/*.lock.json) come in as named build contexts:
#   docker build ... --build-context wp-e2e-toolkit=wp/e2e/toolkit \
#                    --build-context wp-e2e-data=wp/e2e/data
# A context replaces the empty stage of the same name. Without it the build
# fails at the COPY below ("not found"); it never pulls an image by that name.
FROM scratch AS wp-e2e-toolkit
FROM scratch AS wp-e2e-data

# ---------------------------------------------------------------------------
# e2e-toolkit: the toolkit's npm dependencies, exactly as locked in
# images/wp-e2e/toolkit.package-lock.json (kept outside the snapshot, which
# stays byte-for-byte the source repo; made by images/wp-e2e/lock-toolkit.sh).
#   - `npm ci` refuses a lockfile that doesn't match package.json and checks
#     every tarball against its sha512 integrity (C9);
#   - --ignore-scripts: no install script runs, the toolkit's own postinstall
#     (it copies config into a project) included;
#   - --omit=dev (jest, eslint), --omit=optional, and --omit=peer: npm would
#     otherwise install the `node` package for the toolkit's peerDependency
#     on "node", whose bin would shadow the real node in node_modules/.bin;
#   - from the public registry: the rack's npm mirror doesn't exist at build
#     time (Corepack in the node stage is the only other npm download).
# templates/github-workflow.yml (tag-pinned actions) is deleted: it must never
# become a workflow (SECURITY.md). Nothing else in the snapshot changes.
# ---------------------------------------------------------------------------
FROM node AS e2e-toolkit
USER root
COPY --from=wp-e2e-toolkit / /build/toolkit/
COPY --from=wp-e2e-data / /build/data/
COPY wp-e2e/toolkit.package-lock.json /build/toolkit/package-lock.json
RUN set -eux; \
    test -f /build/toolkit/package.json; test -f /build/data/README.md; \
    rm -f /build/toolkit/templates/github-workflow.yml; \
    # npm settings come only from here: no .npmrc from the snapshot (a future
    # sync could bring one: scoped registries, `include=`, proxies), and empty
    # user and global configs.
    test ! -e /build/toolkit/.npmrc; \
    install -d /build/home; : > /build/home/user.npmrc; : > /build/home/global.npmrc; \
    cd /build/toolkit; \
    HOME=/build/home NPM_CONFIG_USERCONFIG=/build/home/user.npmrc NPM_CONFIG_GLOBALCONFIG=/build/home/global.npmrc \
      NPM_CONFIG_REGISTRY=https://registry.npmjs.org/ CYPRESS_INSTALL_BINARY=0 \
      npm ci --ignore-scripts --omit=dev --omit=optional --omit=peer --no-audit --no-fund; \
    rm -rf /build/home; \
    # wp-env's WordPress Playground runtime (@php-wasm, @wp-playground; about
    # 500 MB of the 667 MB): the toolkit only ever runs wp-env as a command
    # (npx), for hosted runs with Docker; a rack job uses wp-e2e-setup. The
    # only change to the locked tree, and only a deletion.
    find node_modules -type d \( -name @php-wasm -o -name @wp-playground \) -prune -exec rm -rf {} +; \
    # Neither the peer `node` package nor a dev tool landed.
    for p in node jest eslint; do test ! -e "node_modules/$p"; done; \
    test ! -e node_modules/.bin/node; \
    test "$(node -p 'require("./node_modules/cypress/package.json").version')" = 14.5.4; \
    chown -R 0:0 /build/toolkit /build/data; chmod -R a+rX,go-w /build/toolkit /build/data

# ---------------------------------------------------------------------------
# wp-e2e: wp + what a browser E2E run needs, with no Docker in the job
# (docs/WP-TESTING.md 2.5):
#   - the Cypress binary at a fixed, read-only CYPRESS_CACHE_FOLDER (job
#     installs get CYPRESS_INSTALL_BINARY=0, so `cypress` never downloads);
#   - Chrome for Testing at /opt/chrome (`chrome` on PATH: Cypress lists it as
#     `chrome-for-testing`, so runs use `--browser chrome-for-testing`);
#   - Xvfb (Cypress starts it itself when DISPLAY is unset);
#   - the E2E toolkit snapshot with its locked dependencies at
#     /opt/wp-e2e/toolkit, the test data snapshot at /opt/wp-e2e/data;
#   - the pinned WordPress.org plugins at /opt/wp-e2e/plugins (Ninja Forms
#     core, MailPoet; images/wp-e2e/plugins.txt), copied into a job's site
#     only by `wp-e2e-setup --plugin <slug>`;
#   - `wp-e2e-setup <wp-version> <php-version>`: a baked WordPress on the
#     job's scratch, its database (wp-test-setup) and PHP's built-in web
#     server on 127.0.0.1 only, as the job user.
# Every library comes from Ubuntu 24.04's own signed archive: Chrome's
# runtime dependencies (chrome-linux64/deb.deps, in noble's t64 names) and
# Cypress's Linux prerequisites (docs.cypress.io "Install Cypress", with the
# runtime libraries instead of -dev packages). Exact versions of the main
# ones, Chrome and Cypress are kept in /opt/wp-e2e/packages.txt.
# ---------------------------------------------------------------------------
FROM wp AS wp-e2e-libs
USER root
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
      libdbus-1-3 libexpat1 libgbm1 libglib2.0-0t64 libgtk-3-0t64 libnspr4 libnss3 libpango-1.0-0 \
      libudev1 libvulkan1 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
      libxkbcommon0 libxrandr2 libxss1 libxtst6 libnotify4 fonts-liberation xvfb xauth; \
    rm -rf /var/lib/apt/lists/*; \
    # Nothing new from the PHP PPA (only Ubuntu's archive serves these).
    others="$(dpkg-query -W -f='${Package} ${Version}\n' | grep -F deb.sury.org | grep -vE '^php' || true)"; \
    [ -z "$others" ] || { echo "non-PHP packages from the PHP PPA: $others"; exit 1; }; \
    install -d -m 0755 /opt/wp-e2e; \
    dpkg-query -W -f='${Package}\t${Version}\n' xvfb libgtk-3-0t64 libnss3 libgbm1 libasound2t64 fonts-liberation > /opt/wp-e2e/packages.txt
COPY --from=fetch-e2e /out/chrome/chrome-linux64 /opt/chrome
COPY --from=e2e-toolkit /build/toolkit /opt/wp-e2e/toolkit
RUN set -eux; \
    ln -s /opt/chrome/chrome /usr/local/bin/chrome; \
    /opt/chrome/chrome --version | grep -qE '^Google Chrome for Testing 157\.0\.8103\.78 *$'; \
    printf 'chrome-for-testing\t%s\ncypress\t%s\n' "$(/opt/chrome/chrome --version | sed 's/ *$//')" 14.5.4 >> /opt/wp-e2e/packages.txt

# `cypress verify` once, at build, as the job user, on a copy of the cache it
# owns (a stage of its own, so the copy never lands in the image). It records
# the result in binary_state.json, which goes into the read-only cache: a job
# then never needs to write there.
FROM wp-e2e-libs AS e2e-verify
COPY --from=fetch-e2e --chown=61000:61000 /out/cypress-cache /opt/cypress-verify
USER 61000:61000
RUN set -eux; \
    export HOME=/tmp/home CYPRESS_CACHE_FOLDER=/opt/cypress-verify; \
    /opt/wp-e2e/toolkit/node_modules/.bin/cypress verify; \
    test -f /opt/cypress-verify/14.5.4/binary_state.json

FROM wp-e2e-libs AS wp-e2e
COPY --from=fetch-e2e /out/cypress-cache /opt/cypress-cache
COPY --from=e2e-verify --chown=0:0 --chmod=0644 /opt/cypress-verify/14.5.4/binary_state.json /opt/cypress-cache/14.5.4/binary_state.json
COPY --from=e2e-toolkit /build/data /opt/wp-e2e/data
# The baked plugins, read-only; `wp-e2e-setup --plugin <slug>` copies one into a job's site.
COPY --from=fetch-wp-plugins /out/plugins /opt/wp-e2e/plugins
COPY wp-e2e/router.php /opt/wp-e2e/router.php
# wp-e2e-setup copies it into each job's WordPress (offline WordPress.org API: no update-check warnings).
COPY --chmod=0644 wp-e2e/sdrr-offline-wporg.php /opt/wp-e2e/sdrr-offline-wporg.php
COPY --chmod=0755 wp-e2e/wp-e2e-setup /usr/local/bin/wp-e2e-setup
ENV CYPRESS_CACHE_FOLDER=/opt/cypress-cache \
    CYPRESS_INSTALL_BINARY=0 \
    # No crash reports to api.cypress.io, no promotional messages in CI logs.
    CYPRESS_CRASH_REPORTS=0 \
    CYPRESS_COMMERCIAL_RECOMMENDATIONS=0 \
    SDRR_WP_E2E_TOOLKIT=/opt/wp-e2e/toolkit \
    SDRR_WP_E2E_DATA=/opt/wp-e2e/data
# Nothing under these the job could change (links show as 0777; their targets are checked).
RUN bad="$(find /opt/cypress-cache /opt/chrome /opt/wp-e2e ! -type l \( ! -user 0 -o ! -group 0 -o -perm /022 \) -print | head -n 5)"; \
    [ -z "$bad" ] || { echo "the job could change: $bad"; exit 1; }
RUN find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
LABEL org.saturdaydrive.sdrr.flavor="wp-e2e" \
      org.saturdaydrive.sdrr.label="img-wp-e2e"
USER 61000:61000
