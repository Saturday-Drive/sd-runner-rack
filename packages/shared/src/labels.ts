/**
 * Runner labels and runner names (docs/ARCHITECTURE.md "Labels",
 * docs/HARDWARE.md "Labels that help repos pick the right machine").
 *
 * The broker derives labels from the hardware facts recorded at enrollment;
 * a machine can never choose its own labels or name (ARCHITECTURE "Trust
 * boundaries").
 */

import { BASE_LABELS, FLAVOR_PARENT, FLAVORS, RACK_LABEL, RACK_LABEL_SMALL, RUNNER_NAME_PREFIX, type Flavor } from "./constants.ts";

export type Arch = "x64" | "arm64";
export type X64Level = "v2" | "v3";

/** What the agent measured at enrollment (and the broker stored). */
export interface HardwareFacts {
  arch: Arch;
  /** Logical CPUs (threads). */
  cpus: number;
  /** Total RAM as the OS reports it, GiB (e.g. 7.1 on an 8 GB laptop). */
  ram_gib: number;
  /** x86-64 microarchitecture level; null on arm64 or when below v2. */
  x64_level: X64Level | null;
  /** The work disk is solid-state. */
  ssd: boolean;
  /** Image flavors present locally (pre-pulled, digest verified). */
  flavors: Flavor[];
}

/**
 * RAM tier label value, as in deviceRack (`packages/cli/src/provision.ts`):
 * floor(log2(GiB × 1.2)) as a power of two. The 1.2 makes "8 GB" machines
 * that report 7.1 GiB (iGPU reservation) still count as 8gb, while 6 GiB
 * stays 4gb. Labels are exact matches in `runs-on`, so this rounding is
 * part of the contract.
 */
export function ramTierGb(ramGib: number): number {
  return 2 ** Math.floor(Math.log2(Math.max(1, ramGib * 1.2)));
}

/**
 * The lowest RAM (GiB, as the OS reports it) a machine may join with. With
 * the rack's default 1.5 GiB reserve for the OS, engine and DNS cache, that
 * leaves a 1.5 GiB hard cap for the one job (HARDWARE "Low-memory machines").
 */
export const MIN_RAM_GIB = 3;

/** The RAM class (ramTierGb) from which a machine is a standard rack machine. */
export const STANDARD_RAM_CLASS_GB = 4;

/**
 * standard: RAM class 4 GB and up, as before.
 * small:    MIN_RAM_GIB up to class 4. One slot, `sd-rack-small` instead of
 *           `sd-rack`, no package mirrors (the DNS cache stays: THREAT-MODEL
 *           rule 4). The agent, broker and doctor all decide it here.
 * too-small: below MIN_RAM_GIB. The broker refuses to enroll it and slotsFor
 *           gives it no slot.
 */
export type MemoryTier = "standard" | "small" | "too-small";

export function memoryTier(ramGib: number): MemoryTier {
  if (!(ramGib >= MIN_RAM_GIB)) return "too-small"; // NaN included
  return ramTierGb(ramGib) >= STANDARD_RAM_CLASS_GB ? "standard" : "small";
}

/** The rack label for this much RAM: sd-rack, or sd-rack-small below the standard class. */
export function rackLabelFor(ramGib: number): string {
  return memoryTier(ramGib) === "standard" ? RACK_LABEL : RACK_LABEL_SMALL;
}

/**
 * Per-flavor RAM floor (Nico, 2026-11-21; HARDWARE "Low-memory machines"):
 * the lowest RAM class (ramTierGb, the `ram-<n>gb` label) a machine must be
 * in to offer that flavor at all. wp-e2e (Chrome + Cypress + Xvfb + MariaDB +
 * a PHP server, a ~5 GB image) needs the 8 GB class. A flavor not listed has
 * no floor beyond the machine tier (memoryTier) itself.
 *
 * GitHub matches `runs-on` labels exactly, so "8 GB or more" can't be a job
 * label: a machine below the floor simply never carries `img-wp-e2e`. Every
 * place that decides which flavors a machine offers asks here: deriveLabels
 * (broker labels), the broker's /jit (labels minted) and /capacity (what
 * pick-runner is told), the agent (what it pulls, and the live-RAM check on
 * every JIT), `sdrr enroll` (what it pre-pulls; `update` pulls no image) and `sdrr doctor`.
 *
 * Boundary: the class uses ramTierGb's rounding, so an "8 GB" laptop that
 * reports 7.1 GiB is in the 8 GB class (from 6.7 GiB), while 6.6 GiB is in
 * the 4 GB class and refused. A Map, not an object, so a label like
 * `img-constructor` can never look up an inherited property.
 */
export const FLAVOR_MIN_RAM_CLASS_GB: ReadonlyMap<string, number> = new Map<Flavor, number>([["wp-e2e", 8]]);

/** The flavor an `img-<flavor>` label names (any text after the prefix), or null for any other label. */
export function labelFlavor(label: string): string | null {
  return label.startsWith("img-") ? label.slice(4) : null;
}

/**
 * Why a machine with this much RAM (GiB, as the OS reports it) may not offer
 * `flavor`, or null if it may. Fails closed: a RAM value that isn't a finite
 * number is in no class, so a flavor with a floor is refused.
 */
export function flavorRamProblem(flavor: string, ramGib: number): string | null {
  const min = FLAVOR_MIN_RAM_CLASS_GB.get(flavor);
  if (min === undefined) return null;
  const cls = Number.isFinite(ramGib) ? ramTierGb(ramGib) : 0;
  if (cls >= min) return null;
  return `the ${flavor} flavor (img-${flavor}) needs the ${min} GB RAM class; this machine (${ramGib} GiB) is in the ${cls} GB class`;
}

/** May a machine with this much RAM offer `flavor`? */
export function flavorAllowed(flavor: string, ramGib: number): boolean {
  return flavorRamProblem(flavor, ramGib) === null;
}

/** The image map without every flavor this RAM may not offer (so it is never pulled). */
export function imagesFor<T extends Partial<Record<Flavor, string>>>(images: T, ramGib: number): T {
  return Object.fromEntries(Object.entries(images).filter(([f]) => flavorAllowed(f, ramGib))) as T;
}

/** One problem per `img-*` label this RAM may not carry ([] = all fine). */
export function labelRamProblems(labels: readonly string[], ramGib: number): string[] {
  const out: string[] = [];
  for (const l of labels) {
    const f = labelFlavor(l);
    const p = f === null ? null : flavorRamProblem(f, ramGib);
    if (p) out.push(p);
  }
  return out;
}

/** The labels without any `img-*` label this RAM may not carry (order kept). */
export function labelsAllowedFor(labels: readonly string[], ramGib: number): string[] {
  return labels.filter((l) => { const f = labelFlavor(l); return f === null || flavorAllowed(f, ramGib); });
}

/**
 * A flavor and everything it is built on, richest first, ending at base
 * (constants.ts FLAVOR_PARENT), or null for a name that isn't a known
 * flavor or whose chain is broken (a loop, an unknown parent): fail closed.
 */
export function flavorAncestry(flavor: string, parent: ReadonlyMap<string, string | null> = FLAVOR_PARENT): Flavor[] | null {
  const out: Flavor[] = [];
  let cur: string | null = flavor;
  while (cur !== null) {
    if (!parent.has(cur) || out.includes(cur as Flavor) || out.length > parent.size) return null;
    out.push(cur as Flavor);
    cur = parent.get(cur)!;
  }
  return out;
}

/**
 * The one flavor that serves all of `flavors` (the img-* flavors on one
 * runner): the richest, when every other one is in its ancestry, so its
 * image contains all of them. An empty list is base (no img-* label). Refused
 * (fail closed) when a name isn't a known flavor or the flavors don't lie on
 * one path of the chain: one container can't provide both, and a runner must
 * never serve a job with an image that lacks what it was labelled for.
 * `parent` is only for tests (a chain with a branch); callers use the default.
 */
export function richestFlavor(flavors: readonly string[], parent: ReadonlyMap<string, string | null> = FLAVOR_PARENT): { flavor: Flavor } | { error: string } {
  if (!flavors.length) return { flavor: "base" };
  let best: Flavor[] | null = null;
  for (const f of flavors) {
    const a = flavorAncestry(f, parent);
    if (!a) return { error: `img-${f} is not a rack image flavor` };
    if (!best || a.length > best.length) best = a;
  }
  const off = flavors.filter((f) => !best!.includes(f as Flavor));
  if (off.length) {
    return { error: `runner labels advertise image flavors that are not on one chain (${flavors.join(", ")}): img-${best![0]} doesn't contain ${off.map((f) => `img-${f}`).join(", ")}, and one container can't provide both` };
  }
  return { flavor: best![0]! };
}

/** The full, ordered label set for a machine. */
export function deriveLabels(f: HardwareFacts): string[] {
  const rackLabel = rackLabelFor(f.ram_gib);
  const rack = BASE_LABELS.map((l) => (l === RACK_LABEL ? rackLabel : l));
  const labels: string[] = [...rack, f.arch, `cpus-${f.cpus}`, `ram-${ramTierGb(f.ram_gib)}gb`];
  if (f.arch === "x64" && f.x64_level) labels.push(`x64-${f.x64_level}`);
  if (f.ssd) labels.push("ssd");
  // base is the default image: no label. Others only when present and allowed
  // by their RAM floor (FLAVOR_MIN_RAM_CLASS_GB), in FLAVORS order.
  for (const fl of FLAVORS) {
    if (fl !== "base" && f.flavors.includes(fl) && flavorAllowed(fl, f.ram_gib)) labels.push(`img-${fl}`);
  }
  return labels;
}

/** Job slots per machine in v1: at most 2 (HARDWARE "Recommended"). */
export const MAX_SLOTS_V1 = 2;

/**
 * Job slots a machine may use: 2 from 16 GB RAM (HARDWARE "Recommended"),
 * else 1. "16 GB" machines report about 15.x GiB, hence the 15. The broker
 * refuses /jit for a slot >= slotsFor(facts); the agent runs exactly that
 * many slot loops, so both must use this one function. Below MIN_RAM_GIB:
 * 0 (the broker then refuses every /jit, the agent runs no slot).
 */
export function slotsFor(f: Pick<HardwareFacts, "ram_gib">): number {
  const tier = memoryTier(f.ram_gib);
  if (tier === "too-small") return 0;
  return tier === "standard" && f.ram_gib >= 15 ? MAX_SLOTS_V1 : 1;
}

/** Machine ids are broker-assigned: 10 chars of lowercase base32 (a-z, 2-7). */
export const MACHINE_ID_RE = /^[a-z2-7]{10}$/;
export const MAX_SLOTS = 16;

/** GitHub's runner name limit. */
const RUNNER_NAME_MAX = 64;

/**
 * `sdrr-<machine>-<slot>-<n>`: never the host's real hostname (SANDBOX "What
 * the job can still see"). The broker creates names only through this.
 */
export function runnerName(machineId: string, slot: number, n: number): string {
  if (!MACHINE_ID_RE.test(machineId)) throw new Error(`bad machine id: ${machineId}`);
  if (!Number.isInteger(slot) || slot < 0 || slot >= MAX_SLOTS) throw new Error(`bad slot: ${slot}`);
  if (!Number.isInteger(n) || n < 1 || n > 999_999_999) throw new Error(`bad runner number: ${n}`);
  return `${RUNNER_NAME_PREFIX}${machineId}-${slot}-${n}`;
}

const RUNNER_NAME_RE = /^sdrr-([a-z2-7]{10})-(\d{1,2})-([1-9]\d{0,8})$/;

/** Parse a runner name; null if it isn't exactly one of ours. */
export function parseRunnerName(name: string): { machineId: string; slot: number; n: number } | null {
  if (name.length > RUNNER_NAME_MAX) return null;
  const m = RUNNER_NAME_RE.exec(name);
  if (!m) return null;
  const slot = Number(m[2]);
  if (slot >= MAX_SLOTS || String(slot) !== m[2]) return null;
  return { machineId: m[1]!, slot, n: Number(m[3]) };
}

/**
 * The broker's only delete rule (ARCHITECTURE "Broker hardening"): it may
 * delete a runner only if the name is one of ours. Stricter than a prefix
 * check, so `sdrr-anything` typed by a person isn't caught.
 */
export function isRackRunnerName(name: string): boolean {
  return parseRunnerName(name) !== null;
}
