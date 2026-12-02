# The GitHub cache mirror (docs/CACHING.md layer 4): Node running
# packages/mirrors/src/cache-mirror-server.ts, which serves a job only bytes
# GitHub authorized for that job's request (C1, C5), never stores or logs a
# token (C8), and fetches only from GitHub's results host and storage domain
# over https (C3). OFF by default and unpinned (catalog.ts): building and
# publishing it doesn't make it run anywhere.
#
# Build context is the repo root, kept to exactly the files COPYed below by
# images/mirrors/cache-mirror.Dockerfile.dockerignore:
#   docker build -f images/mirrors/cache-mirror.Dockerfile -t sdrr-cache-mirror .
# BuildKit is required (the default since Docker 23): the legacy builder
# ignores a Dockerfile-specific .dockerignore and would send the whole repo
# as context (the image would still hold only the COPYed files).
#
# Node is fetched and verified exactly as for the job images (fetch-toolchains.sh:
# the GPG-signed SHASUMS256.txt from a pinned release key, plus our pinned
# SHA-256). The version and checksums must equal NODE22_* in
# images/flavors.Dockerfile (packages/mirrors/test/flavors-dockerfiles.test.ts
# checks it). Only the `node` binary reaches the final image: no npm, no
# corepack, no shell tools beyond the Ubuntu base.
ARG BASE_IMAGE=ubuntu:noble-20261110@sha256:73b999393d07f2bf65a40373778a44dc9a6d54ad7718d29247d8ff9413c4d6a8

FROM ${BASE_IMAGE} AS fetch
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg xz-utils; \
    rm -rf /var/lib/apt/lists/*
COPY images/fetch-toolchains.sh /fetch/fetch-toolchains.sh
COPY images/keys/nodejs-release-keys.asc images/keys/nodejs-release-keys.fingerprints /fetch/keys/
ARG TARGETARCH
ARG NODE22_VERSION=v22.23.5
ARG NODE22_SHA256_X64=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
ARG NODE22_SHA256_ARM64=2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64;   s22="$NODE22_SHA256_X64" ;; \
      arm64) arch=arm64; s22="$NODE22_SHA256_ARM64" ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    bash /fetch/fetch-toolchains.sh node "$NODE22_VERSION" "$arch" "$s22" \
      /fetch/keys/nodejs-release-keys.asc /fetch/keys/nodejs-release-keys.fingerprints /out/node22

FROM ${BASE_IMAGE}
# Root-owned and not writable by the mirror's uid (set on COPY, so the
# 120 MB binary isn't duplicated by a later chmod layer).
COPY --from=fetch --chown=0:0 --chmod=0755 /out/node22/bin/node /usr/local/bin/node
# The server and the two files it imports, nothing else (it must not import
# configs.ts, catalog.ts or @sdrr/shared; the image test runs it here).
COPY --chown=0:0 --chmod=0644 packages/mirrors/src/cache-mirror-server.ts packages/mirrors/src/cache-mirror.ts packages/mirrors/src/network.ts /opt/sdrr/cache-mirror/
RUN set -eux; \
    printf '{ "type": "module" }\n' > /opt/sdrr/cache-mirror/package.json; \
    chmod 0755 /opt/sdrr /opt/sdrr/cache-mirror; \
    chmod 0644 /opt/sdrr/cache-mirror/package.json; \
    groupadd -g 61023 sdrr-cache; \
    useradd -u 61023 -g 61023 -M -d /data -s /usr/sbin/nologin sdrr-cache; \
    # A fresh named volume mounted here starts owned by 61023 (Docker copies
    # the image directory's owner into an empty volume): no chown at run time.
    install -d -o 61023 -g 61023 -m 0700 /data; \
    find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +; \
    node --version
# The notice (images/NOTICE) and its labels, as in every rack image (image-notice.test.ts).
# The directory first: a COPY --chmod would give a directory it creates the
# file's 0644 too (no x bit: nobody but root could read the notice).
RUN install -d -m 0755 -o 0 -g 0 /usr/share/doc/sdrr
COPY --chown=0:0 --chmod=0644 images/NOTICE /usr/share/doc/sdrr/NOTICE
LABEL org.opencontainers.image.vendor="Saturday Drive" \
      org.opencontainers.image.licenses="LicenseRef-SaturdayDrive-SeeNotice"
USER 61023:61023
EXPOSE 8088/tcp
ENTRYPOINT []
CMD ["node", "--disable-warning=ExperimentalWarning", "/opt/sdrr/cache-mirror/cache-mirror-server.ts", "/etc/sdrr/cache-mirror.json"]
