/**
 * Types for `sdrr scan` (docs/ARCHITECTURE.md "Scanning").
 *
 * Scan answers one question for a person on their own network: "which of
 * these machines could become rack runners, and what should I run on them?"
 * It only reports. It never logs in, never sends credentials, never changes
 * anything (THREAT-MODEL rule 6).
 *
 * Ported from New0/deviceRack packages/scanner (LAN + WSL/Windows paths).
 * ADB and USB-network discovery are left out: phones aren't v1 hosts
 * (HARDWARE.md "Out of scope for v1").
 */

/** Result of one TCP connect attempt (no data is ever sent). */
export type PortState =
  | "open" // handshake completed
  | "closed" // RST: the host is alive, nothing listening
  | "timeout" // no answer: host down, or a firewall dropping packets
  | "unreachable"; // the network stack refused (no route, host unreachable)

/** The ports scan checks: they say what kind of machine it probably is. */
export const PROBE_PORTS = { ssh: 22, smb: 445, rdp: 3389 } as const;
export type PortName = keyof typeof PROBE_PORTS;

export interface Candidate {
  /** "mac:<mac>" when known, else "ip:<ip>". */
  id: string;
  address: string;
  mac?: string;
  hostname?: string;
  /** Linux interface, or "windows:<ip>" for the WSL path. */
  interface?: string;
  /** How it was found: "neigh", "sweep", "windows-arp". */
  sources: string[];
  ports: Partial<Record<PortName, PortState>>;
  role?: "gateway";
}

export interface ScanWarning {
  source: "env" | "lan" | "windows" | "names";
  message: string;
  fix?: string;
}

export interface MethodOutput {
  ran: boolean;
  candidates: Candidate[];
  warnings: ScanWarning[];
  note: string;
}

export interface HostEnv {
  hostname: string;
  wsl: boolean;
  wslNetworking?: "nat" | "mirrored" | "virtioproxy" | "unknown";
  selfIps: string[];
  gateways: string[];
  tools: {
    ip: boolean;
    arpExe: string | null;
    ipconfigExe: string | null;
  };
}

/** What a candidate probably is, and what the person should do with it. */
export type Verdict =
  | "router" // the default gateway: never a candidate
  | "ssh" // Linux or macOS with SSH: run doctor on it
  | "windows" // RDP (and usually SMB): Windows, v1 needs Ubuntu
  | "file-share" // SMB only: a NAS, or Windows with RDP off
  | "unknown"; // nothing we check is open: phone, TV, IoT, or a firewalled PC

export interface Assessed extends Candidate {
  verdict: Verdict;
  /** One line telling the person what to run, and where. */
  next: string;
}

export interface ScanReport {
  env: HostEnv;
  candidates: Assessed[];
  warnings: ScanWarning[];
  methods: Record<string, { ran: boolean; found: number; note: string }>;
  duration_ms: number;
}
