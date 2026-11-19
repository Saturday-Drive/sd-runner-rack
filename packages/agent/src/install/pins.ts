/**
 * Everything `sdrr enroll` downloads, pinned. Change a value only together
 * with its hash, in a reviewed PR, after checking the new hash against the
 * vendor yourself (THREAT-MODEL "Supply chain").
 */

/**
 * Docker's apt repository signing key ("Docker Release (CE deb)
 * <docker@docker.com>"). Fingerprint computed with `gpg --show-keys` from
 * https://download.docker.com/linux/ubuntu/gpg on 2026-11-19 (subkey
 * D3306A018370199E527AE7997EA0A9C3F273FCD8). Docker's install page
 * (https://docs.docker.com/engine/install/ubuntu/) gives the key URL and the
 * deb822 source layout used here; it doesn't print the fingerprint itself,
 * so enroll checks the downloaded key against this pin before trusting it.
 */
export const DOCKER_APT = {
  keyUrl: "https://download.docker.com/linux/ubuntu/gpg",
  fingerprint: "9DC858229FC7DD38854AE2D88D81803C0EBFCD88",
  repoUrl: "https://download.docker.com/linux/ubuntu",
  /** Ours, so they never collide with an owner's own Docker repo files. */
  keyring: "/etc/apt/keyrings/sdrr-docker.asc",
  sources: "/etc/apt/sources.list.d/sdrr-docker.sources",
  packages: ["docker-ce", "docker-ce-cli", "containerd.io"],
} as const;

/**
 * gVisor and Kata: the same pins as bench/setup/install-runtimes.sh (hashes
 * verified there on 2026-11-18 and again 2026-11-19 against gVisor's .sha512
 * file and GitHub's release-asset digest for Kata). New releases are taken
 * only after a 14-day soak (20261116 is pending until 2026-11-30).
 * test/pins.test.ts checks the two files agree. x86_64 only for now.
 */
export const GVISOR = {
  release: "20261102",
  url: "https://storage.googleapis.com/gvisor/releases/release/20261102/x86_64/gvisor.tar.bz2",
  sha512: "2e6671bb2d033b871c5811ab57e16ac570988b0e0054c525f911cfaf191bab3ca4efb08e0a98daa4b9e7d248f9e5776ef2ef2f8a6b82d829646a42924c98bb05",
} as const;

export const KATA = {
  version: "3.32.0",
  url: "https://github.com/kata-containers/kata-containers/releases/download/3.32.0/kata-static-3.32.0-amd64.tar.zst",
  sha256: "1449ecea50bd91fa73a94648db195d18950fe869ba4b1f12d05f55f1fa7c1b01",
  /** Kata's static build has /opt/kata compiled in; we link it to our dir. */
  link: "/opt/kata",
} as const;

/** All pins together; install steps read them through the context (tests swap in their own). */
export const PINS = { docker: DOCKER_APT, gvisor: GVISOR, kata: KATA };
export type Pins = {
  docker: { -readonly [K in keyof typeof DOCKER_APT]: (typeof DOCKER_APT)[K] extends readonly string[] ? readonly string[] : string };
  gvisor: { release: string; url: string; sha512: string };
  kata: { version: string; url: string; sha256: string; link: string };
};

export const RUNTIME_ROOT = "/opt/sdrr/runtimes";
export const gvisorDir = () => `${RUNTIME_ROOT}/gvisor-${GVISOR.release}`;
export const kataDir = () => `${RUNTIME_ROOT}/kata-${KATA.version}`;

/** Host packages enroll needs besides Docker (installed only if missing; removed only if we added them). */
export const HOST_PACKAGES = ["nftables", "curl", "gnupg", "bzip2", "unattended-upgrades"] as const;
