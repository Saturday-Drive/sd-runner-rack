/**
 * The job sandbox runtimes the rack may use (docs/SANDBOX.md "The runtime:
 * gVisor or a micro-VM, chosen in M2").
 *
 * Plain runc shares the host kernel, so one kernel bug turns a container
 * escape into root on a teammate's machine: it is NEVER a rack runtime. It
 * isn't in this list, and every function that takes a runtime refuses it, so
 * no config typo or default can select it (CLAUDE.md "Never plain runc").
 *
 * Which of these is the default is decided by the M2 benchmark; until then
 * the agent config must name one explicitly.
 */

export const RACK_RUNTIMES = ["gvisor", "kata-qemu", "kata-clh"] as const;
export type RackRuntime = (typeof RACK_RUNTIMES)[number];

/** Docker runtime name registered in the rack engine's daemon.json for each. */
export const DOCKER_RUNTIME_NAME: Record<RackRuntime, string> = {
  "gvisor": "runsc",
  "kata-qemu": "kata-qemu",
  "kata-clh": "kata-clh",
};

/** Runtimes that need hardware virtualization (VT-x/AMD-V, /dev/kvm). */
export const NEEDS_KVM: ReadonlySet<RackRuntime> = new Set(["kata-qemu", "kata-clh"]);

/** Names that mean "plain runc" in any spelling Docker accepts. */
const RUNC_NAMES = new Set(["runc", "io.containerd.runc.v2", "io.containerd.runc.v1", "io.containerd.runtime.v1.linux", ""]);

export class RuntimeRefused extends Error {}

/** `s` as a rack runtime, or a thrown RuntimeRefused (runc, unknown, empty). */
export function assertRackRuntime(s: unknown): RackRuntime {
  if (typeof s !== "string") throw new RuntimeRefused("runtime must be a string");
  if (RUNC_NAMES.has(s.trim().toLowerCase())) {
    throw new RuntimeRefused("plain runc is never a rack runtime (it shares the host kernel): use gvisor, kata-qemu or kata-clh");
  }
  if (!(RACK_RUNTIMES as readonly string[]).includes(s)) {
    throw new RuntimeRefused(`unknown runtime ${JSON.stringify(s)}: expected one of ${RACK_RUNTIMES.join(", ")}`);
  }
  return s as RackRuntime;
}

/** True if a Docker runtime name (as in `docker run --runtime X`) is plain runc. */
export function isRuncName(dockerRuntime: string): boolean {
  return RUNC_NAMES.has(dockerRuntime.trim().toLowerCase());
}
