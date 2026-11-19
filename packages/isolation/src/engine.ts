/**
 * The rack's own Docker Engine (docs/SANDBOX.md "The rack's Docker Engine").
 *
 * A SEPARATE dockerd instance, never the owner's Docker: its own socket
 * (/run/sdrr/docker.sock, root-only, no TCP), data root, exec root, pidfile,
 * containerd namespace and systemd unit. Docker's reference for running
 * several daemons lists the options that must differ per daemon and warns
 * that "if multiple daemons manage iptables rules, they may overwrite rules
 * set by another daemon"; its own example runs the extra daemon with
 * `--iptables=false --ip-masq=false --bridge=none`
 * (https://docs.docker.com/reference/cli/dockerd/, "Run multiple daemons",
 * read 2026-11-19). That's what this does: the rack engine never touches
 * iptables, and the `inet sdrr` table (ruleset.ts) does all filtering and NAT.
 *
 * 🔶 unverified until tested on s5 (docs/manual-checklist/m4.md):
 *   - the rack engine beside an existing system Docker (SANDBOX marks this 🔶);
 *   - containerd namespace separation when both share the system containerd;
 *   - userns-remap with the chosen runtime ("where compatible"): off unless
 *     the config enables it.
 */

import { NETWORK, PATHS } from "@sdrr/shared";
import { DOCKER_RUNTIME_NAME, assertRackRuntime, isRuncName, type RackRuntime } from "./runtime.ts";

export const ENGINE_CONFIG_DIR = `${PATHS.configDir}/docker`;
export const ENGINE_CONFIG_FILE = `${ENGINE_CONFIG_DIR}/daemon.json`;
export const ENGINE_UNIT = "sdrr-docker.service";
export const ENGINE_RUN_DIR = "/run/sdrr";

export interface RuntimePaths {
  /** gVisor's runsc binary (installed under /opt/sdrr/runtimes, pinned). */
  runsc?: string;
  /** Kata's containerd shim v2 and its config dir (pinned static release). */
  kataShim?: string;
  kataConfigDir?: string;
}

export interface EngineOptions {
  runtime: RackRuntime;
  paths: RuntimePaths;
  /** userns-remap (SANDBOX: "where compatible with the runtime"). Off by default. */
  usernsRemap?: boolean;
}

/**
 * daemon.json for the rack engine. Only the runtimes the machine has are
 * registered; the default is the configured rack runtime, so a container
 * started without --runtime still never gets runc.
 */
export function rackDaemonConfig(o: EngineOptions): Record<string, unknown> {
  const runtime = assertRackRuntime(o.runtime);
  const runtimes: Record<string, unknown> = {};
  if (o.paths.runsc) runtimes[DOCKER_RUNTIME_NAME.gvisor] = { path: o.paths.runsc };
  if (o.paths.kataShim && o.paths.kataConfigDir) {
    runtimes[DOCKER_RUNTIME_NAME["kata-qemu"]] = { runtimeType: o.paths.kataShim, options: { ConfigPath: `${o.paths.kataConfigDir}/configuration-qemu.toml` } };
    runtimes[DOCKER_RUNTIME_NAME["kata-clh"]] = { runtimeType: o.paths.kataShim, options: { ConfigPath: `${o.paths.kataConfigDir}/configuration-clh.toml` } };
  }
  if (!runtimes[DOCKER_RUNTIME_NAME[runtime]]) throw new Error(`runtime ${runtime} is configured but its binaries aren't installed`);
  const cfg: Record<string, unknown> = {
    "hosts": [`unix://${PATHS.dockerSocket}`],
    "group": "root",                       // never the `docker` group: only root may use the rack socket
    "pidfile": `${ENGINE_RUN_DIR}/docker.pid`,
    "data-root": PATHS.dockerDataDir,
    "exec-root": `${ENGINE_RUN_DIR}/docker-exec`,
    "containerd-namespace": "sdrr",
    "containerd-plugins-namespace": "sdrr-plugins",
    "bridge": "none",
    "iptables": false,
    "ip6tables": false,
    "ip-masq": false,
    "ipv6": false,
    "icc": false,
    "userland-proxy": false,
    "no-new-privileges": true,
    "live-restore": false,
    "log-driver": "none",
    "default-runtime": DOCKER_RUNTIME_NAME[runtime],
    "runtimes": runtimes,
  };
  if (o.usernsRemap) cfg["userns-remap"] = "default";
  return cfg;
}

/**
 * Everything that makes a daemon.json unsafe for the rack engine ([] = fine).
 * With `runtime`, the default runtime must be exactly that one, and it must
 * be registered.
 */
export function daemonConfigProblems(cfg: Record<string, unknown>, runtime?: RackRuntime): string[] {
  const p: string[] = [];
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return ["daemon.json is not a JSON object"];
  const hosts = cfg["hosts"];
  if (!Array.isArray(hosts) || hosts.length !== 1 || hosts[0] !== `unix://${PATHS.dockerSocket}`) p.push(`hosts must be exactly ["unix://${PATHS.dockerSocket}"] (no TCP)`);
  const exact: Array<[string, unknown]> = [
    ["group", "root"], ["data-root", PATHS.dockerDataDir], ["bridge", "none"], ["iptables", false], ["ip6tables", false],
    ["ip-masq", false], ["ipv6", false], ["icc", false], ["no-new-privileges", true], ["containerd-namespace", "sdrr"],
  ];
  for (const [k, v] of exact) if (cfg[k] !== v) p.push(`${k} must be ${JSON.stringify(v)}, is ${JSON.stringify(cfg[k])}`);
  const def = cfg["default-runtime"];
  if (typeof def !== "string" || !Object.values(DOCKER_RUNTIME_NAME).includes(def)) p.push(`default-runtime must be a rack runtime, is ${JSON.stringify(def)}`);
  const rts = cfg["runtimes"];
  if (rts && typeof rts === "object" && "runc" in (rts as object)) p.push("runtimes must not register runc");
  if (runtime !== undefined) {
    const want = DOCKER_RUNTIME_NAME[assertRackRuntime(runtime)];
    if (def !== want) p.push(`default-runtime must be the configured ${want}, is ${JSON.stringify(def)}`);
    if (!rts || typeof rts !== "object" || !(want in (rts as object))) p.push(`runtime ${want} is not registered in daemon.json`);
  }
  for (const k of ["tls", "tlsverify", "tlscacert", "authorization-plugins", "insecure-registries", "registry-mirrors", "experimental", "debug"]) {
    if (k in cfg) p.push(`${k} must not be set`);
  }
  return p;
}

/**
 * Why the RUNNING engine (`docker info`) isn't safe for jobs ([] = fine): the
 * configured rack runtime must be registered and be the default, and the
 * default must never be runc (a container started without --runtime would
 * share the host kernel).
 */
export function engineInfoProblems(info: { runtimes: readonly string[]; defaultRuntime: string | null }, runtime: RackRuntime): string[] {
  const want = DOCKER_RUNTIME_NAME[assertRackRuntime(runtime)];
  const p: string[] = [];
  if (!info.runtimes.includes(want)) p.push(`the rack engine doesn't have the ${want} runtime (it has: ${info.runtimes.join(", ") || "none"})`);
  if (info.defaultRuntime === null || isRuncName(info.defaultRuntime)) p.push(`the rack engine's default runtime is ${JSON.stringify(info.defaultRuntime)}: never runc`);
  else if (info.defaultRuntime !== want) p.push(`the rack engine's default runtime is ${info.defaultRuntime}, expected ${want}`);
  return p;
}

/** The systemd unit for the rack engine. */
export function rackEngineUnit(dockerd = "/usr/bin/dockerd"): string {
  return `# Generated by sdrr enroll; removed by sdrr remove.
[Unit]
Description=sd-runner-rack Docker Engine (a separate instance; never the system Docker)
Documentation=https://github.com/Saturday-Drive/sd-runner-rack/blob/main/docs/SANDBOX.md
After=network-online.target containerd.service
Wants=network-online.target

[Service]
Type=notify
# /run/sdrr is root-only: the socket inside it is unreachable for anyone else.
ExecStartPre=/usr/bin/install -d -m 0700 -o root -g root ${ENGINE_RUN_DIR}
ExecStart=${dockerd} --config-file=${ENGINE_CONFIG_FILE}
ExecReload=/bin/kill -s HUP $MAINPID
Restart=on-failure
RestartSec=5
LimitNOFILE=infinity
LimitNPROC=infinity
TasksMax=infinity
Delegate=yes
KillMode=process
OOMScoreAdjust=-500

[Install]
WantedBy=multi-user.target
`;
}

export interface BridgeNetwork { name: string; subnet: string; gateway: string; icc: boolean }

/** The two rack networks (bridge name = network name), from the ruleset subnets. */
export function rackNetworks(jobSubnet: string, svcSubnet: string): BridgeNetwork[] {
  const gw = (cidr: string) => cidr.replace(/\.\d+\/\d+$/, ".1");
  return [
    { name: NETWORK.jobBridge, subnet: jobSubnet, gateway: gw(jobSubnet), icc: false },
    { name: NETWORK.serviceBridge, subnet: svcSubnet, gateway: gw(svcSubnet), icc: false },
  ];
}

/** `docker network create` arguments (without `docker`) for one rack network. */
export function networkCreateArgs(n: BridgeNetwork): string[] {
  return ["network", "create", "--driver", "bridge", "--subnet", n.subnet, "--gateway", n.gateway,
    "-o", `com.docker.network.bridge.name=${n.name}`,
    "-o", `com.docker.network.bridge.enable_icc=${n.icc}`,
    "-o", "com.docker.network.bridge.enable_ip_masquerade=false",
    n.name];
}

/** Why an inspected network isn't the rack network it should be ([] = fine). Ported from bench networkProblems. */
export function networkProblems(info: any, want: BridgeNetwork): string[] {
  const p: string[] = [];
  const opts = info?.Options ?? {};
  if (info?.Driver !== "bridge") p.push(`${want.name}: driver is ${info?.Driver}, not bridge`);
  if (opts["com.docker.network.bridge.name"] !== want.name) p.push(`${want.name}: bridge name is ${opts["com.docker.network.bridge.name"]}`);
  if (opts["com.docker.network.bridge.enable_icc"] !== String(want.icc)) p.push(`${want.name}: inter-container traffic (ICC) is not ${want.icc ? "on" : "off"}`);
  if (info?.EnableIPv6) p.push(`${want.name}: IPv6 is enabled`);
  const cfgs = info?.IPAM?.Config ?? [];
  const subnets = cfgs.map((c: any) => c?.Subnet);
  if (subnets.length !== 1 || subnets[0] !== want.subnet) p.push(`${want.name}: subnets are ${JSON.stringify(subnets)}, expected ["${want.subnet}"]`);
  return p;
}
