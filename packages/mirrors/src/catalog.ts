/**
 * The cache mirrors (docs/CACHING.md layer 3 and 4, plus the rack DNS cache).
 *
 * One record per mirror: its pinned image, the ports jobs may use (C6), the
 * only upstreams it may fetch from (C3, enforced by the sdrr-svc egress rules
 * in M4 as well as by its config), its data volume and quota, and whether it
 * runs by default. The agent and the isolation rules both read this table, so
 * a mirror can't be reachable on a port, or fetch from a host, that isn't here.
 *
 * Image choice:
 *   npm     Verdaccio: the official image (verdaccio/verdaccio) pinned by
 *           digest, rebuilt as ours (images/mirrors/verdaccio.Dockerfile) only
 *           to run as uid 61024 instead of upstream's 10001. Stores only what
 *           it fetched from registry.npmjs.org; nobody can publish to it.
 *           Verdaccio has no size limit and Docker local volumes have none
 *           either, so the agent's quota watchdog enforces its 15 GiB
 *           (eviction "agent", AGENT_ENFORCED_QUOTAS). On by default; still
 *           not runnable until its image digest is pinned.
 *   PyPI    proxpi (epicwink/proxpi, its author's image) over devpi: proxpi is
 *           a plain caching proxy of the simple index with a size-capped file
 *           cache and no database, user accounts or upload API, so it has far
 *           less that a job could misuse. devpi is a full index server.
 *   DNS     Unbound from Ubuntu's signed archive, in our own image
 *           (images/mirrors/unbound.Dockerfile), so no third-party image sits
 *           in the one path every job depends on.
 *   apt     apt-cacher-ng from Ubuntu, our own image. OFF: jobs run as uid
 *           61000 with no sudo and no-new-privileges, so they can't run
 *           apt-get install and an apt mirror has nothing to serve. Kept so
 *           the design in CACHING.md has a home if that changes.
 *   cache   The GitHub cache mirror: our own image
 *           (images/mirrors/cache-mirror.Dockerfile) running
 *           cache-mirror-server.ts around the logic in cache-mirror.ts. OFF
 *           until the CACHING.md spike settles how the runner's cache calls
 *           reach it. Its disk store has no eviction yet, so its quota is
 *           "agent" too (and not in AGENT_ENFORCED_QUOTAS: never on by default).
 *
 * Our own images (dns, npm, apt) are pinned to the digests images.yml
 * published and signed (OUR_IMAGE_DIGESTS); cache stays null until a person's
 * first pin PR (MANUAL-CHECKLIST 6.3).
 * A digest changes only by the reviewed PR that follows a publish.
 * `runnable()` refuses any mirror without a pinned digest (fail closed).
 */

import { DEFAULT_NETWORK, mirrorHost, type MirrorName, type NetworkPlan } from "./network.ts";

export interface PortSpec { port: number; proto: "tcp" | "udp" }
export interface Upstream { host: string; port: number }

export interface MirrorSpec {
  name: MirrorName;
  purpose: string;
  /** Fixed address on sdrr-svc (network.ts). */
  ip: string;
  image: {
    /** Repository:tag, for people. */
    ref: string;
    /** sha256:<64 hex>, or null while unbuilt/unpublished. */
    digest: string | null;
    /** Our own Dockerfile, when we build the image. */
    dockerfile?: string;
  };
  /** Ports jobs may reach (and nothing else on sdrr-svc). */
  ports: PortSpec[];
  /** The only hosts this mirror may connect to (and lan-deny always applies). */
  upstreams: Upstream[];
  /** Non-root identity inside the mirror container. */
  user: string;
  /** Path of the data volume inside the container (the only writable path besides /tmp). */
  dataPath: string;
  /** Where the generated config file is mounted read-only. */
  configPath: string;
  /** Disk quota in bytes, enforced by the software (lru) and checked by the agent. */
  quotaBytes: number;
  /**
   * Cap on files + directories in the data volume (inodes), checked by the
   * agent's quota watchdog for eviction "agent" mirrors alongside the bytes:
   * millions of tiny files can exhaust the filesystem's inodes while using
   * little space. Sized generously above what the mirror needs (npm:
   * Verdaccio keeps about two files per cached version).
   */
  quotaInodes: number;
  /**
   * "lru": the mirror software itself evicts to stay under the quota.
   * "agent": nothing in the software enforces it; the sdrr-agent's quota
   * watchdog does (packages/agent/src/mirrors.ts: measure the volume, purge
   * it when over, stop the mirror when it can't measure). Docker local
   * volumes have no size limit, so such a mirror may be enabled by default
   * ONLY if it's in AGENT_ENFORCED_QUOTAS (notRunnable refuses anything
   * else, fail closed).
   */
  eviction: "lru" | "agent";
  memory: string;
  enabledByDefault: boolean;
  disabledReason?: string;
  /** Extra environment (never secrets). */
  env: Record<string, string>;
  /** Optional sysctls (namespaced, per container). */
  sysctls: Record<string, string>;
}

const GiB = 1024 ** 3;

export const VERDACCIO_IMAGE = {
  ref: "verdaccio/verdaccio:7.0.2",
  // 7.0.2 released 2026-10-26 (github.com/verdaccio/verdaccio/releases); index
  // digest from `docker buildx imagetools inspect verdaccio/verdaccio:7.0.2`.
  digest: "sha256:5623458a61100ff2c89526752e8ea2db58ae2d494fa202c18bf4a508ec46892c",
};
export const PROXPI_IMAGE = {
  ref: "epicwink/proxpi:1.3.1",
  // 1.3.1 pushed 2026-10-21; index digest from `docker buildx imagetools inspect`.
  digest: "sha256:c1c21a5dba50385918116bea30a96fd7227193deef85fdde2d015897dcf4eb5c",
};

/**
 * Our own mirror images, pinned by the index digest images.yml pushed on main
 * and passed to `cosign sign` (provenance + SBOM make each push an index).
 * The first pins (run 44639545571, commit 51c1e37) were read from that run's
 * logs; later ones arrive in the `bot/image-digests` PR that images.yml's
 * pin-digests job opens from the publish job's outputs (config/bump-pins.ts
 * rewrites the lines below, one `"<name>": "sha256:<hex>",` each: keep that
 * shape). Pins move only by that reviewed PR, after the reviewer runs the
 * `cosign verify` loop in docs/MANUAL-CHECKLIST.md step 6.3 (and on s5 before
 * enroll). An image published but never pinned (sdrr-cache-mirror) is a
 * `null` line: not runnable, and the bot never pins it (bump-pins only moves
 * pins that exist; the first pin is a person's reviewed PR, MANUAL-CHECKLIST
 * 6.3). The cache mirror is off by default anyway, so pinning it alone
 * doesn't start it.
 */
export const OUR_IMAGE_DIGESTS = Object.freeze({
  "sdrr-unbound": "sha256:753cc28ef75d56363a0d5da8ce3f086384e54db4cac40f664ef68a164ae9df92",
  "sdrr-verdaccio": "sha256:0b5cb68ee16a2bfdb652bd01dbfb7325898fbbe8d29fe5ed22cd50327e00aafd",
  "sdrr-apt-cacher-ng": "sha256:a560ce9216bf7ea589da836045cba5ffb53ff879432a0ddfea12e90cad537ebc",
  "sdrr-cache-mirror": "sha256:d40350a4cc9dc5b6703d6bfef2b3d55230c25454444926bda6379542ea244e29",
} as const);

export function mirrorCatalog(net: NetworkPlan = DEFAULT_NETWORK): MirrorSpec[] {
  return [
    {
      name: "dns",
      purpose: "rack DNS cache: the only resolver jobs can reach; forwards to Quad9 and Cloudflare's malware-blocking resolver over TLS, validates DNSSEC, refuses private answers",
      image: { ref: "ghcr.io/saturday-drive/sdrr-unbound", digest: OUR_IMAGE_DIGESTS["sdrr-unbound"], dockerfile: "images/mirrors/unbound.Dockerfile" },
      ports: [{ port: 53, proto: "udp" }, { port: 53, proto: "tcp" }],
      // DNS-over-TLS to the two pinned filtering resolvers (NETWORK-ISOLATION "Allowed").
      upstreams: [{ host: "9.9.9.9", port: 853 }, { host: "1.1.1.2", port: 853 }],
      user: "61020:61020",
      dataPath: "/var/lib/unbound",
      configPath: "/etc/unbound/unbound.conf",
      quotaBytes: 64 * 1024 ** 2,
      quotaInodes: 10_000,
      eviction: "lru",
      memory: "128m",
      enabledByDefault: true,
      env: {},
      // Lets the non-root, capability-less process bind port 53 inside its own
      // network namespace only (a per-container, namespaced sysctl).
      sysctls: { "net.ipv4.ip_unprivileged_port_start": "53" },
    },
    {
      name: "npm",
      purpose: "npm / pnpm / yarn pull-through mirror of registry.npmjs.org (read-only for jobs)",
      image: { ref: "ghcr.io/saturday-drive/sdrr-verdaccio", digest: OUR_IMAGE_DIGESTS["sdrr-verdaccio"], dockerfile: "images/mirrors/verdaccio.Dockerfile" },
      ports: [{ port: 4873, proto: "tcp" }],
      upstreams: [{ host: "registry.npmjs.org", port: 443 }],
      user: "61024:61024",
      dataPath: "/verdaccio/storage",
      configPath: "/verdaccio/conf/config.yaml",
      quotaBytes: 15 * GiB,
      quotaInodes: 2_000_000,
      // Verdaccio has no size limit: the agent's quota watchdog enforces it (AGENT_ENFORCED_QUOTAS).
      eviction: "agent",
      memory: "512m",
      enabledByDefault: true,
      env: { VERDACCIO_PORT: "4873" },
      sysctls: {},
    },
    {
      name: "pypi",
      purpose: "PyPI pull-through mirror of the simple index and files (read-only for jobs)",
      image: { ...PROXPI_IMAGE },
      ports: [{ port: 5000, proto: "tcp" }],
      upstreams: [{ host: "pypi.org", port: 443 }, { host: "files.pythonhosted.org", port: 443 }],
      user: "61021:61021",
      dataPath: "/data",
      configPath: "/etc/sdrr/proxpi.env",
      quotaBytes: 5 * GiB,
      quotaInodes: 500_000,
      eviction: "lru",
      memory: "384m",
      enabledByDefault: true,
      env: {
        PROXPI_INDEX_URL: "https://pypi.org/simple/",
        PROXPI_EXTRA_INDEX_URLS: "",
        PROXPI_CACHE_DIR: "/data",
        PROXPI_CACHE_SIZE: String(5 * GiB),
        PROXPI_INDEX_TTL: "1800",
        PROXPI_DOWNLOAD_TIMEOUT: "30",
        // Writable home for gunicorn's worker temp files.
        HOME: "/tmp",
      },
      sysctls: {},
    },
    {
      name: "apt",
      purpose: "apt pull-through mirror of archive/security.ubuntu.com",
      image: { ref: "ghcr.io/saturday-drive/sdrr-apt-cacher-ng", digest: OUR_IMAGE_DIGESTS["sdrr-apt-cacher-ng"], dockerfile: "images/mirrors/apt-cacher-ng.Dockerfile" },
      ports: [{ port: 3142, proto: "tcp" }],
      upstreams: [{ host: "archive.ubuntu.com", port: 80 }, { host: "security.ubuntu.com", port: 80 }],
      user: "61022:61022",
      dataPath: "/var/cache/apt-cacher-ng",
      configPath: "/etc/apt-cacher-ng/acng.conf",
      quotaBytes: 5 * GiB,
      quotaInodes: 500_000,
      eviction: "agent",
      memory: "256m",
      enabledByDefault: false,
      disabledReason: "jobs run as uid 61000 with no sudo and no-new-privileges, so they can't apt-get install; nothing would use it",
      env: {},
      sysctls: {},
    },
    {
      name: "cache",
      purpose: "GitHub cache mirror: serves locally only bytes GitHub authorized for that request (CACHING.md layer 4)",
      image: { ref: "ghcr.io/saturday-drive/sdrr-cache-mirror", digest: OUR_IMAGE_DIGESTS["sdrr-cache-mirror"], dockerfile: "images/mirrors/cache-mirror.Dockerfile" },
      ports: [{ port: 8088, proto: "tcp" }],
      // Lookups always go to GitHub; bytes come from Azure blob storage via the signed URL GitHub returns.
      upstreams: [{ host: "results-receiver.actions.githubusercontent.com", port: 443 }, { host: "*.blob.core.windows.net", port: 443 }],
      user: "61023:61023",
      dataPath: "/data",
      configPath: "/etc/sdrr/cache-mirror.json",
      quotaBytes: 20 * GiB,
      quotaInodes: 200_000,
      eviction: "agent",
      memory: "256m",
      enabledByDefault: false,
      disabledReason: "🔶 the CACHING.md spike: how the runner's cache calls reach the mirror is not settled",
      env: {},
      sysctls: {},
    },
  ].map((m) => ({ ...m, ip: net.ips[m.name as MirrorName] })) as MirrorSpec[];
}

export const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The "agent"-eviction mirrors whose quota the sdrr-agent enforces (its quota
 * watchdog, packages/agent/src/mirrors.ts). The agent's tests check that the
 * watchdog covers every name here, with its under/over/unmeasurable cases;
 * a name added here without that fails them. Only these may be enabled by
 * default with eviction "agent".
 */
export const AGENT_ENFORCED_QUOTAS: ReadonlySet<MirrorName> = new Set<MirrorName>(["npm"]);

/**
 * Why a mirror can't be started as configured, or null if it can.
 * A mirror whose quota nothing enforces (eviction "agent", and not in
 * AGENT_ENFORCED_QUOTAS) that is marked enabled by default is refused
 * outright, whatever `enabled` says: that's a catalog error, not a choice.
 * Turning such a mirror on explicitly (`enabled` true) stays possible for
 * tests and deliberate operator use.
 */
export function notRunnable(m: MirrorSpec, enabled = m.enabledByDefault): string | null {
  if (m.eviction === "agent" && m.enabledByDefault && !AGENT_ENFORCED_QUOTAS.has(m.name)) {
    return `${m.name}: its quota isn't enforced by the software (eviction "agent") nor by the agent's quota watchdog (AGENT_ENFORCED_QUOTAS), so it must not be enabled by default`;
  }
  if (!enabled) return m.disabledReason ?? "disabled";
  if (!m.image.digest || !DIGEST.test(m.image.digest)) return `${m.name}: image ${m.image.ref} has no pinned digest yet (build and publish it, then pin by reviewed PR)`;
  return null;
}

/** Fail closed: throws unless the mirror has a pinned digest and is enabled. */
export function runnable(m: MirrorSpec, enabled = m.enabledByDefault): MirrorSpec {
  const why = notRunnable(m, enabled);
  if (why) throw new Error(`mirror ${m.name} can't run: ${why}`);
  return m;
}

/** The shape the agent and the isolation rules use (M4): what jobs may reach, and where each mirror may go. */
export interface MirrorEndpoint {
  name: MirrorName;
  ip: string;
  host: string | null;
  ports: PortSpec[];
  upstreams: Upstream[];
  enabled: boolean;
}

export function mirrorEndpoints(net: NetworkPlan = DEFAULT_NETWORK): MirrorEndpoint[] {
  return mirrorCatalog(net).map((m) => ({
    name: m.name,
    ip: net.ips[m.name],
    host: m.name === "dns" ? null : mirrorHost(m.name),
    ports: m.ports.map((p) => ({ ...p })),
    upstreams: m.upstreams.map((u) => ({ ...u })),
    enabled: m.enabledByDefault,
  }));
}

/**
 * Environment for a job container when a mirror is NOT running: points the
 * package managers straight at the mirror's public upstream, overriding the
 * mirror URLs baked into the image (JOB_ENV). The agent (M4) passes these as
 * `-e` flags; without them, a job's npm/pip would try a mirror that isn't
 * there. Jobs may reach these public hosts (lan-deny only blocks private ones).
 */
export function jobEnvOverrides(mirrors: MirrorSpec[], isRunning: (m: MirrorSpec) => boolean = (m) => notRunnable(m) === null): Record<string, string> {
  const env: Record<string, string> = {};
  const running = new Set(mirrors.filter(isRunning).map((m) => m.name));
  if (!running.has("npm")) {
    for (const k of ["NPM_CONFIG_REGISTRY", "YARN_REGISTRY", "YARN_NPM_REGISTRY_SERVER", "COREPACK_NPM_REGISTRY"]) env[k] = "https://registry.npmjs.org/";
  }
  if (!running.has("pypi")) {
    env.PIP_INDEX_URL = "https://pypi.org/simple/";
    env.PIP_TRUSTED_HOST = ""; // TLS again: no host is exempt from verification
  }
  return env;
}

/** The URLs baked into the image flavors (images/flavors.Dockerfile ENV) must equal these. */
export const JOB_ENV: Readonly<Record<string, string>> = Object.freeze({
  NPM_CONFIG_REGISTRY: `http://${mirrorHost("npm")}:4873/`,
  YARN_REGISTRY: `http://${mirrorHost("npm")}:4873/`,
  YARN_NPM_REGISTRY_SERVER: `http://${mirrorHost("npm")}:4873/`,
  COREPACK_NPM_REGISTRY: `http://${mirrorHost("npm")}:4873/`,
  PIP_INDEX_URL: `http://${mirrorHost("pypi")}:5000/index/`,
  PIP_TRUSTED_HOST: mirrorHost("pypi"),
});
