/**
 * Names and paths every component must agree on. Sources: docs/ARCHITECTURE.md,
 * docs/SANDBOX.md, docs/NETWORK-ISOLATION.md, docs/CACHING.md. Change a value
 * here and in those docs together (sdrr-docs skill, change map).
 */

export const ORG = "Saturday-Drive";

/** The org runner group the broker always registers into (rule 2). */
export const RUNNER_GROUP_NAME = "sd-runner-rack";

/** Every rack runner's name starts with this; the broker deletes only these. */
export const RUNNER_NAME_PREFIX = "sdrr-";

/** GitHub team whose members may approve machines. */
export const ADMIN_TEAM = "runner-rack-admins";

export const PATHS = {
  /** Agent config and the machine key: root-only (ARCHITECTURE "Trust boundaries"). */
  configDir: "/etc/sd-runner-rack",
  /** The rack's own Docker Engine socket, root-only, no TCP (SANDBOX "The rack's Docker Engine"). */
  dockerSocket: "/run/sdrr/docker.sock",
  /** Rack state root: engine data, scratch volumes, mirrors, log spool. */
  stateDir: "/var/lib/sdrr",
  dockerDataDir: "/var/lib/sdrr/docker",
  scratchDir: "/var/lib/sdrr/scratch",
  /** Root writes redacted runner logs here; the net process (group sdrr-agent) may read, never write: root:sdrr-agent 0750. Outside /var/lib/sdrr (root-only, 0700). */
  logSpoolDir: "/var/lib/sdrr-spool",
} as const;

export const NETWORK = {
  /** Bridge for job containers. */
  jobBridge: "sdrr0",
  /** Bridge for cache mirrors and the rack DNS cache. */
  serviceBridge: "sdrr-svc",
  /** nftables table for layer-1 rules (NETWORK-ISOLATION "Layer 1"). */
  nftFamily: "inet",
  nftTable: "sdrr",
  /** The only upstream resolvers the rack DNS cache forwards to (malware-filtering). */
  upstreamResolvers: ["9.9.9.9", "1.1.1.2"],
} as const;

/** lan-deny: IPv4 ranges a job may never reach (NETWORK-ISOLATION "The policy"). */
export const BLOCKED_IPV4 = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4", // includes 255.255.255.255
] as const;

/**
 * Rack image flavors (CACHING "Toolchains baked into images"). `base` is the
 * default and carries no label; the others advertise `img-<flavor>` only
 * when the machine has that image locally. v1 ships base, node, php, wp and
 * wp-e2e (wp and wp-e2e stay unrunnable until their digests are pinned:
 * images/flavors.json).
 */
export const FLAVORS = ["base", "node", "php", "wp", "wp-e2e"] as const;
export type Flavor = (typeof FLAVORS)[number];

/**
 * The flavor chain (images/flavors.Dockerfile): each flavor is built FROM the
 * one before it, so it contains everything below it:
 *   base -> node -> php -> wp -> wp-e2e (wp-e2e via its wp-e2e-libs stage).
 * A runner whose labels name several flavors on ONE path of this chain is
 * served by the richest of them (labels.ts richestFlavor): any job that asked
 * for a lower one gets a superset image. Labels naming flavors that are not
 * on one path are refused (fail closed), so a future flavor that is not built
 * on this chain (an android image, say) is never served by the wrong image:
 * such a flavor needs per-flavor runners. packages/mirrors/test/flavors-chain.test.ts
 * parses the Dockerfile and fails CI if a FROM line breaks this chain.
 * A Map, not an object, so a label like `img-constructor` never finds an
 * inherited property.
 */
export const FLAVOR_PARENT: ReadonlyMap<string, Flavor | null> = new Map<Flavor, Flavor | null>([
  ["base", null],
  ["node", "base"],
  ["php", "node"],
  ["wp", "php"],
  ["wp-e2e", "wp"],
]);

/**
 * Labels every rack runner has. A low-memory machine (labels.ts memoryTier)
 * carries RACK_LABEL_SMALL in place of RACK_LABEL: GitHub gives a job any
 * runner that has ALL of its labels, so only swapping a label normal jobs
 * always ask for keeps them off a small machine (HARDWARE "Low-memory machines").
 */
export const RACK_LABEL = "sd-rack";
export const RACK_LABEL_SMALL = "sd-rack-small";
/**
 * A rented server (a VPS) carries one of these INSTEAD of sd-rack /
 * sd-rack-small (Nico, 2026-12-01; HARDWARE "VPS hosts"): the same reason
 * as the small tier. A job that asks for sd-rack never lands on a VPS; a
 * workflow opts in by asking for sd-rack-vps.
 */
export const RACK_LABEL_VPS = "sd-rack-vps";
export const RACK_LABEL_VPS_SMALL = "sd-rack-vps-small";
/** Every rack label. A runner carries exactly one of them. */
export const RACK_LABELS = [RACK_LABEL, RACK_LABEL_SMALL, RACK_LABEL_VPS, RACK_LABEL_VPS_SMALL] as const;
export const BASE_LABELS = ["self-hosted", RACK_LABEL, "linux"] as const;

/** Job container identities: never a uid that could be a host account (> Ubuntu UID_MAX 60000). */
export const JOB_USER = "61000:61000";
export const RUNNER_USER = "61001:61001";

/** Signed machine requests are accepted within this clock window (seconds). */
export const SIGNATURE_WINDOW_S = 300;

/**
 * The environment variable that USED to carry a JIT config into the job
 * container (until #40). Nothing passes it any more: the agent writes the
 * runner's config files into the job's `_cfg` scratch (the net side decodes them,
 * docs/ARCHITECTURE.md "Job lifecycle" step 4). Kept so the container
 * checker refuses it by name and the redaction still catches the old form.
 */
export const JIT_CONFIG_ENV = "SDRR_JIT_CONFIG";
