/**
 * A fake machine for the machine commands (enroll, status, pause, resume,
 * remove, isolate --test, cache purge): a temp dir as the filesystem root,
 * the agent's fake rack host for nft/docker (real verifier, real probe logic
 * on an isolated fake network: packages/agent/test/fakehost.ts), and
 * scripted answers for everything else. Nothing touches the real system.
 *
 * The install steps are the REAL dirs, probe and agent steps plus a small
 * engine step that writes the rack engine's daemon.json, so remove has real
 * undo actions to replay; the heavy apt/runtime steps are covered by the
 * agent's install.test.ts.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_CONFIG_FILE, rackDaemonConfig, type HostFacts } from "@sdrr/isolation";
import { agentCodeStep, agentStep, dirsStep, nftStep, pathsUnder, probeStep, readRegularFileNoFollow, sysctlStep, userStep, type EnrollProbes, type Exec, type FetchLike, type Step } from "@sdrr/agent";
import { PROBE_DIR } from "@sdrr/isolation";
import { BASE_IMAGE, NODE_IMAGE, fakeHost, type HostKnobs } from "../../agent/test/fakehost.ts";
import { fakeAccounts, type Call } from "../../agent/test/helpers.ts";
import { REPO_ROOT, type Machine } from "../src/machine.ts";
import { MIRRORS } from "../../isolation/test/fixtures.ts";

/** A person at a terminal, as root, outside CI. */
export const PERSON: EnrollProbes = { stdinIsTTY: true, stdoutIsTTY: true, env: { HOME: "/root" }, uid: 0 };

export const BROKER = "https://broker.test";

/** config/rack.json for tests: the isolation fixtures' networks (so the captured nft listing verifies). */
export function rackSettings(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    rack_config_version: 3, min_agent_version: "0.0.0",
    broker_url: BROKER, runtime: "gvisor", images: { base: BASE_IMAGE, node: NODE_IMAGE },
    runner_version: "2.338.2", runner_deadline: null, probe_node: "/usr/local/bin/node",
    network: { job_subnet: "10.213.0.0/24", svc_subnet: "10.214.0.0/24", dns_cache_ip: "10.214.0.53", resolvers: ["9.9.9.9", "1.1.1.2"], wan4: ["203.0.113.99"] },
    mirrors: MIRRORS, limits: { memory: "auto", cpus: "auto", pids: 4096, reserve_gib: 1.5 }, disk_floor_gib: 10, job_max_hours: 6,
    ...over,
  });
}

export const HOST_FACTS: HostFacts = {
  gatewayIp: "10.213.0.1", router: "192.168.77.1", hostLanIp: "192.168.77.20", lanHosts: [], sweep: [], hostMacs: [],
  hostIps: ["192.168.77.20"], hostKernel: "6.18.0-host", lanNames: ["s5"], wan4: ["203.0.113.99"],
};

/** The rack engine step, cut down: its daemon.json (what preflight's engine check reads), undone by remove. */
export const engineStep: Step = {
  id: "engine", title: "Start the rack's own Docker Engine (test: daemon.json only)",
  async apply(ctx) {
    const p = join(ctx.root, ENGINE_CONFIG_FILE);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(rackDaemonConfig({ runtime: "gvisor", paths: { runsc: "/opt/sdrr/runtimes/gvisor/runsc" } })));
    // Undone like the real engine step: its run dir too (where the mirrors lock lives, #27).
    return [{ op: "rm-tree", path: "/run/sdrr" }, { op: "rm", path: ENGINE_CONFIG_FILE }, { op: "cmd", cmd: "systemctl", args: ["disable", "--now", "sdrr-docker.service"], tolerate: true }];
  },
};

export const TEST_STEPS: readonly Step[] = [userStep, dirsStep, engineStep, probeStep, agentCodeStep, agentStep];
/** The same with the REAL sysctl and nft steps in their install order (fake sysctl/nft/systemctl). */
export const TEST_STEPS_WITH_NFT: readonly Step[] = [userStep, dirsStep, sysctlStep, nftStep, engineStep, probeStep, agentCodeStep, agentStep];

/** The machine as the sysctl and nft install steps see it (only with those steps in the plan). */
export interface MachineState {
  /** The filesystem root: `systemctl enable --now sdrr-nft.service` loads <root>/etc/sd-runner-rack/sdrr.nft into the fake nft. */
  root?: string;
  /** `sysctl -n net.ipv4.ip_forward` before enroll (default "0"); `sysctl -w` changes it. */
  ipForward?: string;
}

/**
 * The fake rack host (nft + docker, from the agent's tests) plus systemctl,
 * which always succeeds, and sysctl. Starting the nft unit loads the rules
 * file the nft step wrote, as the real unit's ExecStart does. Every call is
 * recorded in `calls`.
 */
export function machineExec(k: HostKnobs = {}, extra: (c: Call) => { code?: number; stdout?: string; stderr?: string } | undefined = () => undefined, st: MachineState = {}) {
  const host = fakeHost(k);
  const inner = host.exec.run.bind(host.exec);
  const sysctl = { forward: st.ipForward ?? "0" };
  /** Units started (enable --now) and not stopped since, on THIS fake machine. */
  const active = new Set<string>();
  // A machine that already has a rules file: it was loaded at boot (sdrr-nft.service).
  const rulesFile = st.root !== undefined ? join(st.root, "etc/sd-runner-rack/sdrr.nft") : null;
  if (rulesFile && existsSync(rulesFile)) host.loadRules(readFileSync(rulesFile, "utf8"));
  const exec: Exec & { calls: Call[] } = {
    calls: host.exec.calls,
    async run(cmd, args, opts) {
      const x = extra({ cmd, args: [...args], opts });
      if (x) { host.exec.calls.push({ cmd, args: [...args], opts }); return { code: x.code ?? 0, stdout: x.stdout ?? "", stderr: x.stderr ?? "" }; }
      // The locked sdrr-agent user (useradd/usermod/userdel/groupdel edit <root>/etc/{passwd,group,shadow}), chown, chmod.
      const acct = st.root !== undefined ? fakeAccounts(st.root, { cmd, args: [...args] }) : undefined;
      if (acct) { host.exec.calls.push({ cmd, args: [...args], opts }); return { code: acct.code ?? 0, stdout: acct.stdout ?? "", stderr: acct.stderr ?? "" }; }
      if (cmd === "systemctl") {
        host.exec.calls.push({ cmd, args: [...args], opts });
        if (args.join(" ") === "enable --now sdrr-nft.service" && st.root !== undefined) {
          host.loadRules(readFileSync(rulesFile!, "utf8"));
        }
        if (args[0] === "enable" && args[1] === "--now") active.add(args[2]!);
        if ((args[0] === "disable" && args[1] === "--now") || args[0] === "stop") active.delete(args.at(-1)!);
        if (args[0] === "is-active") return active.has(args[1]!) ? { code: 0, stdout: "active\n", stderr: "" } : { code: 3, stdout: "inactive\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      }
      if (cmd === "sysctl") {
        host.exec.calls.push({ cmd, args: [...args], opts });
        if (args.join(" ") === "-n net.ipv4.ip_forward") return { code: 0, stdout: `${sysctl.forward}\n`, stderr: "" };
        const w = /^net\.ipv4\.ip_forward=(\d)$/.exec(args[1] ?? "");
        if (args[0] === "-w" && w) { sysctl.forward = w[1]!; return { code: 0, stdout: "", stderr: "" }; }
        return { code: 1, stdout: "", stderr: "unexpected sysctl" };
      }
      if (cmd === "git") {
        // The checkout the agent's code is copied from: a clean tree at a fixed commit (tests that need a dirty one use extraExec).
        host.exec.calls.push({ cmd, args: [...args], opts });
        if (args.includes("--show-toplevel")) return { code: 0, stdout: `${args[args.indexOf("-C") + 1]}\n`, stderr: "" };
        if (args.includes("rev-parse")) return { code: 0, stdout: `${"c0ffee".repeat(6)}abcd\n`, stderr: "" };
        if (args.includes("status")) return { code: 0, stdout: "", stderr: "" };
        if (args.includes("ls-files")) return { code: 0, stdout: "", stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected git" };
      }
      if (cmd === "ctr") {
        // The rack's containerd namespace: whatever the fake engine still has.
        host.exec.calls.push({ cmd, args: [...args], opts });
        if (args.join(" ") === "--namespace sdrr containers list --quiet") return { code: 0, stdout: [...host.alive].map((n) => `${n}\n`).join(""), stderr: "" };
        return { code: 1, stdout: "", stderr: "unexpected ctr" };
      }
      return inner(cmd, args, opts);
    },
  };
  return { exec, host, sysctl, active };
}

/** A scripted broker + GitHub device flow, for command tests that don't need the real broker (the e2e test does). */
export function scriptedWeb(over: { finish?: { status: number; body: unknown }; revoke?: { status: number; body: unknown }; machines?: { status: number; body: unknown } } = {}) {
  const seen: Array<{ url: string; headers: Record<string, string>; body: string | undefined }> = [];
  const tokens: Array<Record<string, unknown>> = [{ error: "authorization_pending" }, { access_token: "gho_scripted_user_token" }];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url, headers: init.headers, body: init.body });
    const reply = (status: number, b: unknown) => ({ status, text: async () => JSON.stringify(b) });
    if (url === "https://github.com/login/device/code") return reply(200, { device_code: "dc", user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 });
    if (url === "https://github.com/login/oauth/access_token") return reply(200, tokens.shift() ?? { error: "expired_token" });
    if (url === `${BROKER}/enroll/start`) return reply(201, { enrollment_id: "enroll-id-0123456789", machine_id: "abcdefghij", github_client_id: "Iv1.abc123", expires_at: "2026-11-19T11:00:00Z" });
    if (url === `${BROKER}/enroll/finish`) return over.finish ? reply(over.finish.status, over.finish.body) : reply(201, { machine_id: "abcdefghij", owner: "nico", status: "pending" });
    if (url === `${BROKER}/machines/abcdefghij/revoke`) return over.revoke ? reply(over.revoke.status, over.revoke.body) : reply(200, { machine_id: "abcdefghij", status: "revoked", runners_deleted: 1 });
    if (url === `${BROKER}/client-id` && init.method === "GET") return reply(200, { github_client_id: "Iv1.abc123" });
    if (url === `${BROKER}/machines` && init.method === "GET") return over.machines ? reply(over.machines.status, over.machines.body) : reply(200, { machines: [] });
    return reply(404, { error: "not_found", message: url });
  };
  return { fetch, seen };
}

export interface FakeMachineOptions extends Partial<Machine> {
  knobs?: HostKnobs;
  /** net.ipv4.ip_forward before enroll (the sysctl step reads it). */
  ipForward?: string;
  extraExec?: Parameters<typeof machineExec>[1];
  answers?: Array<string | null>;
}

/** A Machine under `root`, root user, a person at the terminal who answers `answers` in turn. */
export function fakeMachine(root: string, o: FakeMachineOptions = {}): Machine & { asked: string[]; logs: string[]; exec: Exec & { calls: Call[] } } {
  const { knobs, extraExec, answers = ["yes"], ipForward, ...over } = o;
  const { exec } = machineExec(knobs, extraExec, { root, ...(ipForward !== undefined ? { ipForward } : {}) });
  const asked: string[] = [];
  const logs: string[] = [];
  const queue = [...answers];
  const m = {
    root, paths: pathsUnder(root), exec, fetch: scriptedWeb().fetch,
    uid: () => 0, enrollProbes: PERSON,
    ask: async (q: string) => { asked.push(q); return queue.length ? queue.shift()! : null; },
    sleep: async () => undefined, onSignal: () => () => undefined, now: () => new Date("2026-11-19T10:00:00Z"), log: (s: string) => { logs.push(s); },
    rackSettings: () => rackSettings(), readable: () => true, keyFile: (p: string) => ({ ...readRegularFileNoFollow(p), mode: 0o100600, uid: 0 }),
    controls: async (_ip: string, ports?: readonly number[]) => (ports ? [...ports].slice(0, 1) : [22]),
    hostFacts: async () => HOST_FACTS, chown: null, memTotalGib: 7.1, cpuCount: 4,
    probeSource: PROBE_DIR, agentSource: REPO_ROOT, nodeBin: "/usr/bin/node", steps: TEST_STEPS,
    asked, logs,
    ...over,
  };
  return m as Machine & { asked: string[]; logs: string[]; exec: Exec & { calls: Call[] } };
}
