/**
 * The NET process's entry point (ExecStart of sdrr-agent-net.service), run
 * as the locked system user `sdrr-agent` under a hardened unit (no
 * capabilities, read-only system, no home, AF_UNIX/AF_INET/AF_INET6 only).
 *
 * It holds what root no longer needs: the machine key (0600, its own) and
 * the signed broker client. It connects to root's agent socket, proves the
 * key, and answers root's requests: /jit, /heartbeat, uploads of spool
 * entries root names, and writing the status file. It has no say over
 * nft, Docker or any job: a compromise of this process gets the machine
 * key's powers (ask JIT configs for this machine's own slots, heartbeat,
 * upload its logs) and nothing on the host (docs/THREAT-MODEL.md).
 *
 * The broker URL comes from the rack.json installed next to this code,
 * validated like the root agent validates it; never from a local file.
 */

import { readFileSync } from "node:fs";
import { printable } from "@sdrr/isolation";
import { AGENT_STATUS_FILE, IPC_SOCKET, PATHS } from "@sdrr/shared";
import { BrokerClient, type FetchLike } from "./broker.ts";
import { AGENT_RACK_FILE, KEY_FILE, buildAgentConfig, loadMachineKey, type MachineKey } from "./config.ts";
import { runNetSide, type NetSideDeps } from "./ipc.ts";
import { readSpoolEntry } from "./spool.ts";
import { writeStatus } from "./state.ts";
import { logSink } from "./sys.ts";

/** The broker URL from the installed rack.json (validated as a whole: a broken file stops the process). */
export async function brokerUrlFrom(rackText: string | null): Promise<string> {
  // The machine's own values don't matter here: only the rack part is read.
  const r = await buildAgentConfig(rackText, { slots: 1, lan: { hosts: [], names: [] } });
  if (!r.ok) throw new Error(r.error);
  return r.value.config.broker_url;
}

/** The net side's dependencies, from the machine key and the broker URL. */
export function netSideDeps(key: MachineKey, brokerUrl: string, o: { socketPath?: string; spoolDir?: string; statusFile?: string; fetch?: FetchLike; log?: (m: string) => void } = {}): NetSideDeps {
  const broker = new BrokerClient({ baseUrl: brokerUrl, fetch: o.fetch, identity: { machineId: key.machine_id, privateKey: key.private_key } });
  const spoolDir = o.spoolDir ?? PATHS.logSpoolDir;
  const statusFile = o.statusFile ?? AGENT_STATUS_FILE;
  return {
    socketPath: o.socketPath ?? IPC_SOCKET,
    key,
    broker: { jit: (slot) => broker.jit(slot), heartbeat: (r) => broker.heartbeat(r), logs: (r) => broker.logs(r) },
    readEntry: (name) => readSpoolEntry(spoolDir, name),
    writeStatus: (s) => writeStatus(statusFile, s),
    log: o.log ?? ((m: string) => logSink.write(`${printable(m, 2000)}\n`)),
  };
}

export async function netMain(): Promise<number> {
  // Never as root: the point of this process is that it isn't.
  if (process.getuid?.() === 0) { process.stderr.write("sdrr-agent-net must not run as root: it runs as the locked sdrr-agent user (sdrr-agent-net.service)\n"); return 1; }
  let rackText: string | null;
  try { rackText = readFileSync(AGENT_RACK_FILE, "utf8"); } catch { rackText = null; }
  const url = await brokerUrlFrom(rackText);
  // The key must be this user's own, 0600 (loadMachineKey's default owner is the current uid).
  const key = loadMachineKey(KEY_FILE);
  let stopped = false;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { stopped = true; process.exit(0); });
  await runNetSide(netSideDeps(key, url), { stopped: () => stopped, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  return 0;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  netMain().then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`sdrr-agent-net: ${printable(String((e as Error).message ?? e), 2000)}\n`); process.exitCode = 1; });
}
