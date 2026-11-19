/**
 * Which host OSes may join, per docs/HARDWARE.md "By current OS".
 *
 * v1 accepts Ubuntu 24.04 / 26.04 LTS only. A host OS that no longer gets
 * security updates is refused outright (THREAT-MODEL: "a host OS without
 * security updates would undermine every layer"), and Ubuntu is the answer
 * for old machines.
 *
 * End of standard support for each LTS, from Canonical's published release
 * cycle (ubuntu.com/about/release-cycle): April of the release year + 5
 * years. Update this table when a new LTS ships or Canonical changes a date.
 */

export const UBUNTU_LTS_STANDARD_SUPPORT_END: Readonly<Record<string, string>> = {
  "24.04": "2029-05-31",
  "26.04": "2031-05-31",
};

export type Status = "ok" | "warn" | "fail" | "info";

export interface OsVerdict {
  status: Status;
  name: string;
  detail: string;
  fix?: string;
}

export function ubuntuVerdict(versionId: string, pretty: string, now: Date): OsVerdict {
  const end = UBUNTU_LTS_STANDARD_SUPPORT_END[versionId];
  if (!end) {
    return {
      status: "fail",
      name: pretty,
      detail: "v1 hosts run Ubuntu 24.04 or 26.04 LTS.",
      fix: "Reinstall Ubuntu 24.04 LTS Server (or 26.04).",
    };
  }
  if (now.getTime() > Date.parse(`${end}T23:59:59Z`)) {
    return {
      status: "fail",
      name: pretty,
      detail: `Standard security support for Ubuntu ${versionId} ended on ${end}.`,
      fix: "Upgrade to a supported Ubuntu LTS (do-release-upgrade) or reinstall.",
    };
  }
  return { status: "ok", name: pretty, detail: `supported; security updates until ${end}.` };
}

export function otherLinuxVerdict(pretty: string): OsVerdict {
  return { status: "fail", name: pretty, detail: "v1 hosts run Ubuntu 24.04 or 26.04 LTS only.", fix: "Reinstall Ubuntu 24.04 LTS Server." };
}

export function wslVerdict(pretty: string): OsVerdict {
  return {
    status: "fail",
    name: `${pretty} (WSL)`,
    detail: "WSL isn't a rack host: the sandbox and firewall need a real Ubuntu machine.",
    fix: "Run doctor on the spare machine itself, with Ubuntu installed on it.",
  };
}

/** macOS: 14 Sonoma+ joins from v1.1 (rack VM); 13 and older get no security updates. */
export function macosVerdict(major: number | null): OsVerdict {
  if (major === null) return { status: "fail", name: "macOS (version unknown)", detail: "Can't read the macOS version.", fix: "Run `sw_vers` and check it's 14 or newer." };
  if (major >= 14) {
    return {
      status: "warn",
      name: `macOS ${major}`,
      detail: "macOS hosts join from v1.1, through the rack VM. v1 accepts Ubuntu only.",
      fix: "Wait for v1.1, or install Ubuntu now (Intel Macs run it well). 8 GB Macs are tight with a VM.",
    };
  }
  return {
    status: "fail",
    name: `macOS ${major}`,
    detail: "This macOS no longer gets security updates, so it can't be trusted to enforce isolation.",
    fix: "Install Ubuntu 24.04 LTS (some older Broadcom Wi-Fi chips need the bcmwl driver).",
  };
}

/** Windows: 11 joins from v1.1; 10 is out of support (Oct 2025; consumer extended updates ended Oct 2026). */
export function windowsVerdict(build: number | null): OsVerdict {
  if (build !== null && build >= 22000) {
    return {
      status: "warn",
      name: "Windows 11",
      detail: "Windows hosts join from v1.1, through the Hyper-V rack VM. v1 accepts Ubuntu only.",
      fix: "Wait for v1.1, or install Ubuntu now.",
    };
  }
  return {
    status: "fail",
    name: build === null ? "Windows (version unknown)" : "Windows 10",
    detail: "Windows 10 is out of support: no security updates.",
    fix: "Most PCs stuck on Windows 10 failed Windows 11's CPU/TPM checks. Install Ubuntu 24.04 LTS.",
  };
}
