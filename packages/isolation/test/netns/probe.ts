/**
 * Packet-test helper, run inside a test network namespace (see topology.sh).
 *
 *   node probe.ts listen <ip:port> [<ip:port> ...]
 *       TCP listeners that answer every connection with the peer's address
 *       (so the test can see whether NAT rewrote the source), then close.
 *   node probe.ts connect <ip> <port> [timeoutMs]
 *       prints "connected <peer-seen-as>", "refused" or "blocked".
 */

import { createServer, Socket } from "node:net";

const [mode, ...args] = process.argv.slice(2);

if (mode === "listen") {
  for (const spec of args) {
    const i = spec.lastIndexOf(":");
    const host = spec.slice(0, i), port = Number(spec.slice(i + 1));
    createServer((s) => s.end(`${s.remoteAddress}\n`)).listen(port, host);
  }
  process.stdout.write("ready\n");
} else if (mode === "connect") {
  const [ip, port, timeout] = args;
  const s = new Socket();
  let out = "";
  const done = (r: string) => { process.stdout.write(`${r}\n`); s.destroy(); process.exit(0); };
  s.setTimeout(Number(timeout ?? 1500), () => done("blocked"));
  s.on("data", (d) => { out += d; });
  s.on("end", () => done(`connected ${out.trim()}`));
  s.on("error", (e: NodeJS.ErrnoException) => done(e.code === "ECONNREFUSED" || e.code === "ECONNRESET" ? "refused" : "blocked"));
  s.connect({ host: ip!, port: Number(port) });
} else {
  process.stderr.write("usage: probe.ts listen <ip:port>... | connect <ip> <port> [timeoutMs]\n");
  process.exit(2);
}
