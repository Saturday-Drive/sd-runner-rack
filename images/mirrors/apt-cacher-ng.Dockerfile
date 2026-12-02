# apt pull-through mirror (docs/CACHING.md layer 3). OFF by default: jobs run
# as uid 61000 with no sudo and no-new-privileges, so they can't install
# packages and nothing would use it (packages/mirrors catalog.ts). Kept
# buildable so the design has a home if that ever changes.
# Build (context images/, for the NOTICE): docker build -f images/mirrors/apt-cacher-ng.Dockerfile -t sdrr-apt-cacher-ng images
ARG BASE_IMAGE=ubuntu:noble-20261110@sha256:73b999393d07f2bf65a40373778a44dc9a6d54ad7718d29247d8ff9413c4d6a8
FROM ${BASE_IMAGE}
RUN set -eux; \
    export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends apt-cacher-ng; \
    rm -rf /var/lib/apt/lists/*; \
    groupadd -g 61022 sdrr-apt; \
    useradd -u 61022 -g 61022 -M -d /var/cache/apt-cacher-ng -s /usr/sbin/nologin sdrr-apt; \
    install -d -o 61022 -g 61022 -m 0700 /var/cache/apt-cacher-ng; \
    find / -xdev \( -perm -4000 -o -perm -2000 \) -type f -exec chmod ug-s {} +
# The notice (images/NOTICE) and its labels, as in every rack image (image-notice.test.ts).
# The directory first: a COPY --chmod would give a directory it creates the
# file's 0644 too (no x bit: nobody but root could read the notice).
RUN install -d -m 0755 -o 0 -g 0 /usr/share/doc/sdrr
COPY --chown=0:0 --chmod=0644 NOTICE /usr/share/doc/sdrr/NOTICE
LABEL org.opencontainers.image.vendor="Saturday Drive" \
      org.opencontainers.image.licenses="LicenseRef-SaturdayDrive-SeeNotice"
USER 61022:61022
EXPOSE 3142/tcp
ENTRYPOINT []
CMD ["apt-cacher-ng", "-c", "/etc/apt-cacher-ng", "ForeGround=1"]
