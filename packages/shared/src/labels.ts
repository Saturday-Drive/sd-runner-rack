/**
 * Runner labels and runner names (docs/ARCHITECTURE.md "Labels",
 * docs/HARDWARE.md "Labels that help repos pick the right machine").
 *
 * The broker derives labels from the hardware facts recorded at enrollment;
 * a machine can never choose its own labels or name (ARCHITECTURE "Trust
 * boundaries").
 */

import { BASE_LABELS, FLAVORS, RACK_LABEL, RACK_LABEL_SMALL, RUNNER_NAME_PREFIX, type Flavor } from "./constants.ts";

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

/** The full, ordered label set for a machine. */
export function deriveLabels(f: HardwareFacts): string[] {
  const rackLabel = rackLabelFor(f.ram_gib);
  const rack = BASE_LABELS.map((l) => (l === RACK_LABEL ? rackLabel : l));
  const labels: string[] = [...rack, f.arch, `cpus-${f.cpus}`, `ram-${ramTierGb(f.ram_gib)}gb`];
  if (f.arch === "x64" && f.x64_level) labels.push(`x64-${f.x64_level}`);
  if (f.ssd) labels.push("ssd");
  // base is the default image: no label. Others only when present, in FLAVORS order.
  for (const fl of FLAVORS) {
    if (fl !== "base" && f.flavors.includes(fl)) labels.push(`img-${fl}`);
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
