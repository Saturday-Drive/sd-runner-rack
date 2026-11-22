/**
 * A fake rack host for job-lifecycle tests: answers the exact commands the
 * agent runs (nft, docker --host <rack socket> ...), with real behaviour
 * where it matters:
 *   - `nft list` returns a REAL listing captured from a kernel (so the real
 *     verifier runs), or a tampered one;
 *   - the self-test container runs the REAL probe logic (probe/selftest.ts)
 *     against a fake network that is isolated or leaky, reading the input
 *     the agent wrote and writing the output the agent then reads;
 *   - the job container "runs" like the real runner (#40): it reads its
 *     three config files from the _cfg mount when it starts (recorded in
 *     runnerConfigs, with their modes) and aborts with 134 if any is
 *     missing, as Runner.Listener does in HostContext's constructor; then it
 *     writes runner _diag logs to its scratch.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSelftest, type IO } from "../../isolation/probe/selftest.ts";
import { FIXTURE_BRIDGE, FIXTURE_INET } from "../../isolation/test/listing-fixtures.ts";
import { FOREIGN_FORWARD_DROP } from "../../isolation/src/ruleset.ts";
import type { Call } from "./helpers.ts";
import { fakeExec } from "./helpers.ts";
import { DEFAULT_NETWORK, mirrorCatalog } from "../../mirrors/src/index.ts";

export const BASE_IMAGE = `ghcr.io/saturday-drive/sdrr-base@sha256:${"b".repeat(64)}`;
/** The pinned mirror images (as `docker run` names them): present by default, as after enroll pulled them (#25). */
export const MIRROR_IMAGES = mirrorCatalog(DEFAULT_NETWORK).filter((m) => m.image.digest).map((m) => `${m.image.ref.replace(/:[^/]*$/, "")}@${m.image.digest}`);
export const NODE_IMAGE = `ghcr.io/saturday-drive/sdrr-node@sha256:${"c".repeat(64)}`;

export interface HostKnobs {
  nftLoadFails?: boolean;
  /** A fixed `nft list` answer. Unset: the captured listing, with or without the foreign-forward drop as last loaded. */
  listing?: { inet: string; bridge: string };
  /** `nft -j list chains` stdout (default: no chain but ours: nothing else drops forwarding). */
  chains?: string;
  /** `nft -j list chains` fails. */
  chainsFail?: boolean;
  /** The fake network the probe sees. */
  probeIO?: IO;
  jobExit?: number;
  dockerRunFails?: boolean;
  /** Only the JOB container's `docker run` fails (after /jit); the self-test's works. */
  jobRunFails?: boolean;
  /** `docker rm -f <name>` fails (the container stays listed by `ps`) while this says so. */
  rmFails?: (name: string) => boolean;
  /** Called on every `docker rm -f` (before it takes effect). */
  onRm?: (name: string) => void;
  /** `docker ps` itself fails (engine unreachable). */
  psFails?: boolean;
  /** The job container's `docker wait` hits the agent's time limit. */
  jobTimesOut?: boolean;
  /** Called while the job container "runs" (e.g. to fill the disk). */
  duringJob?: () => void | Promise<void>;
  diag?: Record<string, string>;
  presentImages?: string[];
  /** `docker pull <ref>` fails like a network error (the image never arrives). */
  pullFails?: (ref: string) => boolean;
  /** `docker kill <name>` fails (the container keeps running) while this says so. */
  killFails?: (name: string) => boolean;
  /** `docker info` output (runtimes TAB default runtime); default: runsc registered and default. */
  engineInfo?: string;
  /** `docker network inspect` answers by name (null = missing); default: both rack networks as created. */
  networks?: Record<string, unknown>;
}

/** A rack network as `docker network inspect` shows it after networkCreateArgs. */
export const rackNet = (name: string, subnet: string, over: Record<string, unknown> = {}) => ({
  // Gateway: what `docker network inspect` shows after networkCreateArgs (--gateway <subnet>.1).
  Driver: "bridge", EnableIPv6: false, IPAM: { Config: [{ Subnet: subnet, Gateway: subnet.replace(/\.0\/24$/, ".1") }] },
  Options: { "com.docker.network.bridge.name": name, "com.docker.network.bridge.enable_icc": "false" }, ...over,
});
export const RACK_NETWORKS = { "sdrr0": rackNet("sdrr0", "10.213.0.0/24"), "sdrr-svc": rackNet("sdrr-svc", "10.214.0.0/24") };
/** The captured inet listing (generated WITH the foreign-forward drop) without that rule: what nft lists after loading drop = false. */
export const FIXTURE_INET_NO_DROP = FIXTURE_INET.replace(/\t\tiifname != \{ "sdrr0", "sdrr-svc" \} oifname != \{ "sdrr0", "sdrr-svc" \} counter packets \d+ bytes \d+ drop\n/, "");

/** `nft -j list chains` output: our own tables plus `other` chains. */
export const nftChains = (other: Array<Record<string, unknown>> = []) => JSON.stringify({ nftables: [
  { metainfo: { version: "1.0.9", release_name: "Old Doc Yak #3", json_schema_version: 1 } },
  { chain: { family: "inet", table: "sdrr", name: "forward", handle: 3, type: "filter", hook: "forward", prio: 0, policy: "accept" } },
  { chain: { family: "bridge", table: "sdrr", name: "forward", handle: 1, type: "filter", hook: "forward", prio: -200, policy: "accept" } },
  ...other.map((c) => ({ chain: c })),
] });
/** What a running system Docker leaves (iptables-nft): ip filter FORWARD, policy drop. */
export const DOCKER_FORWARD_DROP = { family: "ip", table: "filter", name: "FORWARD", handle: 2, type: "filter", hook: "forward", prio: 0, policy: "drop" };

export const GOOD_ENGINE_INFO = '{"runsc":{"path":"/opt/sdrr/runtimes/gvisor/runsc"}}\t"runsc"\n';

/** A probe environment where everything is properly isolated. */
export const isolatedIO = (over: Partial<IO> = {}): IO => ({
  tcp: async () => "blocked",
  udp: async () => ({ sent: true, replies: [] }),
  ping: async () => ({ available: true, replies: [], errors: 0 }),
  tracepath: () => ({ ok: true, stdout: " 1:  10.213.0.1  0.1ms\n" }),
  lookup: async (n) => { if (n === "api.github.com") return ["140.82.112.6"]; throw new Error("ENOTFOUND"); }, // only the public control resolves (the rack DNS cache)
  fetchStatus: async (u) => (u.includes("api.github.com") ? 200 : 403),
  readFile: (p) => {
    if (p === "/proc/net/arp") return "IP address HW type Flags HW address Mask Device\n10.213.0.1 0x1 0x2 02:42:0a:d5:00:01 * eth0\n";
    throw new Error("ENOENT");
  },
  listDir: (p) => (p === "/sys/class/net" ? ["lo", "eth0"] : []),
  exists: () => false,
  addresses: () => [{ name: "eth0", family: "IPv4", address: "10.213.0.2" }],
  kernel: () => "4.4.0",
  ...over,
});

/** Host path of a container's mount for `dst`, from its `docker run` args. */
function mountSource(runArgs: string[], dst: string): string | null {
  for (let i = 0; i < runArgs.length - 1; i++) {
    if (runArgs[i] === "-v") {
      const [src, d] = runArgs[i + 1]!.split(":");
      if (d === dst) return src ?? null;
    }
  }
  return null;
}

export function fakeHost(k: HostKnobs = {}) {
  const containers = new Map<string, string[]>(); // name -> run args
  /** What each job container's runner found in _cfg when it started (file -> text, mode). */
  const runnerConfigs = new Map<string, Record<string, { text: string; mode: number; bytes: Buffer }>>();
  const killed: string[] = [];
  const alive = new Set<string>(); // containers `docker ps -a` would list
  const present = new Set(k.presentImages ?? [BASE_IMAGE, NODE_IMAGE, ...MIRROR_IMAGES]);
  // What `nft list table inet sdrr` shows: the capture, with or without the
  // foreign-forward drop as the last loaded ruleset said (null = nothing loaded yet: the capture).
  let loadedInet: string | null = null;
  const loadRules = (text: string) => { loadedInet = text.includes(FOREIGN_FORWARD_DROP) ? FIXTURE_INET : FIXTURE_INET_NO_DROP; };
  const exec = fakeExec((c: Call) => {
    if (c.cmd === "nft") {
      if (c.args[0] === "-f") {
        if (k.nftLoadFails) return { code: 1, stderr: "Error: Could not process rule: Operation not supported" };
        try { loadRules(readFileSync(c.args[1]!, "utf8")); } catch { /* a path the test didn't write: keep the capture */ }
        return {};
      }
      if (c.args.join(" ") === "-j list chains") return k.chainsFail ? { code: 1, stderr: "Error: Operation not permitted" } : { stdout: k.chains ?? nftChains() };
      if (c.args.join(" ") === "list table inet sdrr") return { stdout: (k.listing ?? { inet: loadedInet ?? FIXTURE_INET }).inet };
      if (c.args.join(" ") === "list table bridge sdrr") return { stdout: (k.listing ?? { bridge: FIXTURE_BRIDGE }).bridge };
      return { code: 1, stderr: "unexpected nft call" };
    }
    if (c.cmd !== "docker") return { code: 127, stderr: `unexpected ${c.cmd}` };
    const a = c.args.slice(2); // drop --host <socket>
    if (a[0] === "run") {
      if (k.dockerRunFails) return { code: 125, stderr: "docker: Error response from daemon: unknown runtime" };
      const name = a[a.indexOf("--name") + 1]!;
      containers.set(name, a);
      alive.add(name); // created even if starting it fails, like the real CLI
      if (k.jobRunFails && !name.startsWith("sdrr-job-st-")) return { code: 125, stderr: "docker: Error response from daemon: failed to create task" };
      return { stdout: "cid\n" };
    }
    if (a[0] === "info") return { stdout: k.engineInfo ?? GOOD_ENGINE_INFO };
    if (a[0] === "network" && a[1] === "inspect") {
      const n = (k.networks ?? RACK_NETWORKS)[a[2]! as keyof typeof RACK_NETWORKS];
      return n ? { stdout: JSON.stringify([n]) } : { code: 1, stderr: "network not found" };
    }
    if (a[0] === "image" && a[1] === "inspect") {
      const ref = a[a.length - 1]!;
      return present.has(ref) ? { stdout: JSON.stringify([`${ref.split("@")[0]}@${ref.split("@")[1]}`]) } : { code: 1 };
    }
    if (a[0] === "rm") {
      const name = a[2]!;
      k.onRm?.(name);
      if (k.rmFails?.(name)) return { code: 1, stderr: `Error response from daemon: cannot remove container "${name}": could not kill: device or resource busy` };
      alive.delete(name);
      return {};
    }
    if (a[0] === "ps") {
      if (k.psFails) return { code: 1, stderr: "Cannot connect to the Docker daemon at unix:///run/sdrr/docker.sock" };
      const f = a[a.indexOf("--filter") + 1] ?? "";
      const exact = /^name=\^(.+)\$$/.exec(f)?.[1];
      const names = [...alive].filter((n) => (exact ? n === exact : n.startsWith("sdrr-job-")));
      return { stdout: names.map((n) => `${n}\n`).join("") };
    }
    if (a[0] === "container" && a[1] === "inspect") {
      // Mirrors (#25): "<running> <sdrr.spec label>", as the agent's runningSpec asks.
      const name = a[a.length - 1]!;
      const args = containers.get(name);
      if (!args || !alive.has(name)) return { code: 1, stderr: `Error: No such container: ${name}` };
      const label = args.find((x) => x.startsWith("sdrr.spec="))?.slice("sdrr.spec=".length) ?? "<no value>";
      return { stdout: `true ${label}\n` };
    }
    if (a[0] === "pull" && MIRROR_IMAGES.includes(a[a.length - 1]!)) { present.add(a[a.length - 1]!); return {}; } // job images: the tests decide
    if (a[0] === "pull" && k.pullFails?.(a[a.length - 1]!)) return { code: 1, stderr: 'Error response from daemon: Get "https://ghcr.io/v2/": net/http: TLS handshake timeout' };
    if (a[0] === "kill" && k.killFails?.(a[1]!)) return { code: 1, stderr: "Error response from daemon: cannot kill container: tried to kill container, but did not receive an exit event" };
    if (a[0] === "kill" || a[0] === "pull") {
      if (a[0] === "kill") killed.push(a[1]!);
      return {};
    }
    if (a[0] === "wait") return { stdout: "__WAIT__" }; // replaced asynchronously below
    return { code: 1, stderr: `unexpected docker ${a[0]}` };
  });
  // `docker wait` needs async work (the probe), so wrap run() for it.
  const inner = exec.run.bind(exec);
  exec.run = async (cmd, args, opts) => {
    const r = await inner(cmd, args, opts);
    if (cmd === "docker" && args[2] === "wait") {
      const name = args[3]!;
      const runArgs = containers.get(name);
      if (!runArgs) return { code: 1, stdout: "", stderr: "No such container" };
      const tmp = mountSource(runArgs, "/tmp")!;
      if (name.startsWith("sdrr-job-st-")) {
        const input = JSON.parse(readFileSync(join(tmp, "sdrr-selftest", "input.json"), "utf8"));
        const out = await runSelftest(input, k.probeIO ?? isolatedIO());
        writeFileSync(join(tmp, "sdrr-selftest", "output.json"), JSON.stringify(out));
        return { code: 0, stdout: "0\n", stderr: "" };
      }
      // Like Runner.Listener at start (#40): the three config files from the
      // _cfg mount, or abort with 134 before anything else (HostContext).
      const cfg = mountSource(runArgs, "/home/runner/_cfg");
      const files: Record<string, { text: string; mode: number; bytes: Buffer }> = {};
      for (const f of [".runner", ".credentials", ".credentials_rsaparams"]) {
        const p = cfg ? join(cfg, f) : null;
        if (p && existsSync(p)) files[f] = { text: readFileSync(p, "utf8"), mode: statSync(p).mode & 0o7777, bytes: readFileSync(p) };
      }
      runnerConfigs.set(name, files);
      if (Object.keys(files).length !== 3) return { code: 0, stdout: "134\n", stderr: "" };
      const diag = mountSource(runArgs, "/home/runner/_diag")!;
      mkdirSync(diag, { recursive: true });
      for (const [f, text] of Object.entries(k.diag ?? { "Runner_20261119-000000.log": "runner ok\n" })) writeFileSync(join(diag, f), text);
      await k.duringJob?.();
      if (killed.includes(name)) return { code: 0, stdout: "137\n", stderr: "" };
      if (k.jobTimesOut) return { code: 124, stdout: "", stderr: "" };
      return { code: 0, stdout: `${k.jobExit ?? 0}\n`, stderr: "" };
    }
    return r;
  };
  return { exec, containers, runnerConfigs, killed, present, alive, loadRules };
}
