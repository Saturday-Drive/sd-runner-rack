/**
 * Machine status (ARCHITECTURE "Enrollment flow", "Job lifecycle", "State").
 *
 *   pending    enrolled, waiting for a rack admin; gets no JIT configs
 *   approved   may request JIT configs
 *   unhealthy  approved, but its last check failed (isolation, self-test,
 *              runner image deadline); gets no JIT configs until healthy
 *   revoked    removed for good; terminal
 */

export const MACHINE_STATUSES = ["pending", "approved", "unhealthy", "revoked"] as const;
export type MachineStatus = (typeof MACHINE_STATUSES)[number];

const TRANSITIONS: Record<MachineStatus, readonly MachineStatus[]> = {
  pending: ["approved", "revoked"],
  approved: ["unhealthy", "revoked"],
  unhealthy: ["approved", "revoked"], // back to approved only when healthy again
  revoked: [],
};

export function canTransition(from: MachineStatus, to: MachineStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Only approved machines get JIT configs (fail closed for every other status). */
export function mayRequestJit(status: MachineStatus): boolean {
  return status === "approved";
}
