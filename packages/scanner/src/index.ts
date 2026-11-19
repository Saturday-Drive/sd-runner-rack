/**
 * @sdrr/scanner: `sdrr scan`, read-only discovery of candidate machines on
 * the person's own network (docs/ARCHITECTURE.md "Scanning"). Ported from
 * New0/deviceRack packages/scanner. Reports only; never connects with
 * credentials or changes anything; refuses unless a person is running it.
 */

export { realDeps, type ScanDeps } from "./deps.ts";
export { detectEnv, isWsl, parseDefaultGateways, parseWslNetworkingMode } from "./env.ts";
export { formatReport } from "./format.ts";
export { personOnlyRefusal, requirePerson, RefusedError, SANDBOX_HOSTNAME, SANDBOX_UIDS } from "./guards.ts";
export { discoverLan, listLanInterfaces, parseIpNeigh, VIRTUAL_IFACE } from "./lan.ts";
export { buildPtrQuery, mdnsReverse, parsePtrResponse, readName, reverseName } from "./mdns.ts";
export * from "./net.ts";
export { run, which, type ExecResult, type Run } from "./exec.ts";
export { assess, cleanName, compareCandidates, mergeCandidates, scan, type ScanOptions } from "./scan.ts";
export * from "./types.ts";
export { discoverWindowsLan, parseArpExe, parseIpconfig } from "./windows.ts";
