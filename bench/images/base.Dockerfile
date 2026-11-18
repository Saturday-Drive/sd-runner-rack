# sd-runner-rack M2 benchmark image.
#
# One image for every Saturday Drive workload in the M2 test plan, so the only
# thing that changes between runs is the runtime (runc / gVisor / Kata) and the
# cache state. Toolchains are baked in, as the rack's image flavors will be:
#   - Node 22 + pnpm 9.15.0 (nf-four)
#   - Node 20 + yarn 1.22.22 (ninja-forms JS build)
#   - PHP 8.2 + Composer (ninja-forms PHP)
#   - fio, git, tracepath, ping, dig, iproute2 (disk micro-benchmarks and the
#     isolation self-test)
#
# Supply chain: the base image is pinned by digest, and Node tarballs are
# checked against SHA-256 values copied from nodejs.org's SHASUMS256.txt on
# 2026-11-18 (fetched over TLS; the GPG signature was not verified — the rack's
# real image flavors in M5 must verify it).

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc

ARG NODE20_VERSION=20.20.2
ARG NODE20_SHA256=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
ARG NODE22_VERSION=22.23.5
ARG NODE22_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8

# Debian packages: build tools, PHP + Composer, and the probe/benchmark tools.
# iputils-ping: the self-test (selftest.ts) does its ICMP sweep with `ping`,
# since Node has no ICMP sockets.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates curl git xz-utils zstd unzip python3 build-essential \
        php-cli php-xml php-mbstring php-curl php-zip php-xdebug composer \
        fio iproute2 iputils-tracepath iputils-ping dnsutils procps; \
    # ping ships with the file capability cap_net_raw, which a job container
    # (--cap-drop ALL + no-new-privileges) refuses to exec. A plain copy drops
    # the capability, and ping then uses an unprivileged ICMP datagram socket
    # (allowed by the container's net.ipv4.ping_group_range).
    cp /usr/bin/ping /usr/bin/ping.nocap; mv -f /usr/bin/ping.nocap /usr/bin/ping; \
    rm -rf /var/lib/apt/lists/*

# Node 20 and 22 side by side under /opt/node20 and /opt/node22; a workload
# picks one by putting its bin directory first on PATH.
RUN set -eux; \
    for spec in "${NODE20_VERSION} ${NODE20_SHA256} 20" "${NODE22_VERSION} ${NODE22_SHA256} 22"; do \
        set -- $spec; \
        f="node-v$1-linux-x64.tar.xz"; \
        curl -fsSLo "/tmp/$f" "https://nodejs.org/dist/v$1/$f"; \
        echo "$2  /tmp/$f" | sha256sum -c -; \
        mkdir -p "/opt/node$3"; \
        tar -xJf "/tmp/$f" -C "/opt/node$3" --strip-components=1; \
        rm "/tmp/$f"; \
    done

# Bake the package managers so jobs never download them (Corepack keeps them
# in COREPACK_HOME, read-only at run time).
ENV COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN set -eux; \
    PATH=/opt/node22/bin:$PATH corepack enable pnpm; \
    PATH=/opt/node22/bin:$PATH corepack install -g pnpm@9.15.0; \
    PATH=/opt/node20/bin:$PATH corepack enable yarn; \
    PATH=/opt/node20/bin:$PATH corepack install -g yarn@1.22.22; \
    chmod -R a+rX /opt/corepack

# The unprivileged job user. HOME is /work/home at run time (the fresh per-job
# scratch volume), so no home is created here. uid/gid 61000: no host account
# has it, unlike 1000, which is usually the machine owner (often in the docker
# group), so files a job leaves in scratch, or a runc escape, map to nobody.
# Steps run through `bash -c` explicitly, so no login shell is needed.
RUN useradd --uid 61000 --user-group --no-create-home --home-dir /work/home \
        --shell /usr/sbin/nologin bench

USER 61000:61000
WORKDIR /work
