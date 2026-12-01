/**
 * Denying service starts while enroll installs packages.
 *
 * A freshly installed docker-ce starts the system docker.service from its
 * postinst. That dockerd turns ip_forward on and sets iptables' FORWARD
 * policy to drop, and both outlive it (s5, 2026-12-01). Debian's hook for
 * this is /usr/sbin/policy-rc.d, which invoke-rc.d and deb-systemd-invoke
 * ask before starting a service: exit 101 = "action forbidden", 0 = allowed.
 *
 * Our hook denies starts ONLY while the enroll process that wrote it is
 * alive. If enroll is killed hard (SIGKILL, power cut: no `finally` runs),
 * the file left behind allows everything again, so it can never stop the
 * restarts that security updates need. A re-run of enroll and `sdrr remove`
 * both delete such a leftover; they recognise it by its exact shape, and
 * never touch an owner's own policy-rc.d.
 */

import { fsx, type InstallCtx } from "./ctx.ts";

export const POLICY_RC_D = "/usr/sbin/policy-rc.d";

/** The hook for the enroll process `pid`. */
export function policyRcText(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`not a process id: ${pid}`);
  return `#!/bin/sh\n# sd-runner-rack enroll (pid ${pid}): no service starts while it installs packages. Removed right after; allows everything once that process is gone.\n[ -d /proc/${pid} ] && exit 101\nexit 0\n`;
}

const OURS = /^#!\/bin\/sh\n# sd-runner-rack enroll \(pid (\d+)\): no service starts while it installs packages\. Removed right after; allows everything once that process is gone\.\n\[ -d \/proc\/(\d+) \] && exit 101\nexit 0\n$/;

/** True only for a hook policyRcText() wrote (same pid in both places), byte for byte. */
export function isOurPolicyRc(text: string | null): boolean {
  if (text === null) return false;
  const m = OURS.exec(text);
  return m !== null && m[1] === m[2] && text === policyRcText(Number(m[1]));
}

/** Delete our hook if one is there (a plain file with exactly our text); anything else is left alone. True = removed. */
export function removeOurPolicyRc(ctx: InstallCtx): boolean {
  if (fsx.isSymlink(ctx, POLICY_RC_D)) return false;
  if (!isOurPolicyRc(fsx.read(ctx, POLICY_RC_D)?.toString() ?? null)) return false;
  fsx.rm(ctx, POLICY_RC_D);
  return true;
}

/**
 * Run `fn` with service starts denied, if no policy-rc.d is there (not even a
 * dangling symlink: an owner's hook, of any kind, is never touched). Returns
 * whether starts were held.
 */
export async function withServicesHeld<T>(ctx: InstallCtx, pid: number, fn: () => Promise<T>): Promise<{ held: boolean; result: T }> {
  const held = !fsx.exists(ctx, POLICY_RC_D) && !fsx.isSymlink(ctx, POLICY_RC_D);
  if (held) fsx.write(ctx, POLICY_RC_D, policyRcText(pid), 0o755);
  try {
    return { held, result: await fn() };
  } finally {
    if (held) removeOurPolicyRc(ctx);
  }
}
