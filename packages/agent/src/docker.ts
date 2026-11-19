/**
 * The rack Docker Engine client: the docker CLI pointed at the rack socket.
 *
 * Every call passes `--host unix:///run/sdrr/docker.sock` explicitly, so the
 * agent can never talk to the owner's own Docker (or a DOCKER_HOST someone
 * exported), and DOCKER_CONFIG points at the agent's own, credential-free
 * CLI config dir instead of root's ~/.docker.
 */

import { PATHS } from "@sdrr/shared";
import { JOB_CONTAINER_PREFIX } from "@sdrr/isolation";
import { CommandFailed, TIMEOUT_CODE, type Exec } from "./sys.ts";

export const DOCKER_HOST = `unix://${PATHS.dockerSocket}`;
export const DOCKER_CLI_CONFIG = `${PATHS.configDir}/docker-cli`;

/**
 * The exit code `docker wait` printed. 0 stays 0; anything that isn't a
 * plain non-negative integer is 1, never success (ported from bench, where
 * `parseInt(...) || 1` once turned every success into a failure).
 */
export function parseExitCode(out: string): number {
  const s = out.trim();
  return /^\d{1,10}$/.test(s) ? Number(s) : 1;
}

export class Docker {
  readonly exec: Exec;
  constructor(exec: Exec) { this.exec = exec; }

  /**
   * Run `docker --host <rack socket> <args>`. `secretEnv` goes ONLY into the
   * docker CLI child's environment (/proc/<pid>/environ is readable by root
   * alone), never into argv (/proc/<pid>/cmdline is world-readable). Pair it
   * with a bare `-e NAME` in the args. Neither it nor the args are logged
   * here; CommandFailed carries only the command's own output.
   */
  async raw(args: readonly string[], timeoutMs = 120_000, secretEnv: Readonly<Record<string, string>> = {}) {
    for (const a of args) {
      for (const v of Object.values(secretEnv)) {
        if (v && a.includes(v)) throw new Error("refusing to run docker: a secret env value is on the command line");
      }
    }
    return this.exec.run("docker", ["--host", DOCKER_HOST, ...args], {
      timeoutMs, env: { ...secretEnv, DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, DOCKER_CONFIG: DOCKER_CLI_CONFIG },
    });
  }

  private async must(args: readonly string[], timeoutMs?: number, secretEnv?: Readonly<Record<string, string>>): Promise<string> {
    const r = await this.raw(args, timeoutMs, secretEnv);
    if (r.code !== 0) throw new CommandFailed(`docker ${args[0]}`, r);
    return r.stdout;
  }

  /**
   * Start a container from `docker run` args (from jobContainerArgs); returns
   * its id. Secrets named by `-e NAME` in the args get their values from
   * `secretEnv`, through the CLI's environment only.
   */
  async run(runArgs: readonly string[], secretEnv: Readonly<Record<string, string>> = {}): Promise<string> {
    if (runArgs[0] !== "run") throw new Error("Docker.run expects `run ...` arguments");
    return (await this.must(runArgs, 300_000, secretEnv)).trim();
  }

  /** Wait for a container to stop: its exit code, or "timeout". */
  async wait(name: string, timeoutMs: number): Promise<number | "timeout"> {
    const r = await this.raw(["wait", name], timeoutMs);
    if (r.code === TIMEOUT_CODE) return "timeout";
    // With --rm the container may already be gone: the CLI then errors; that's a failed job, not success.
    return r.code === 0 ? parseExitCode(r.stdout) : 1;
  }

  /**
   * Remove a container by name, whether running or not, and VERIFY it's gone
   * (S2): true only when `rm -f` succeeded and `ps -a` with an exact name
   * filter no longer lists it. A failed or unreadable `ps` is "not gone"
   * (fail closed). Never throws.
   */
  async remove(name: string): Promise<boolean> {
    try {
      const rm = await this.raw(["rm", "-f", name], 60_000);
      // "No such container" is fine (already gone, e.g. --rm); the ps below decides.
      if (rm.code !== 0 && !/No such container/i.test(rm.stderr)) return false;
      const ps = await this.raw(["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"], 30_000);
      if (ps.code !== 0) return false;
      return !ps.stdout.split("\n").map((x) => x.trim().replace(/^\//, "")).includes(name);
    } catch {
      return false;
    }
  }

  async kill(name: string): Promise<void> {
    try { await this.raw(["kill", name], 30_000); } catch { /* best effort */ }
  }

  /** Names of rack job containers (any state). Exact prefix match: Docker's name filter is a substring match. */
  async jobContainers(): Promise<string[]> {
    const out = await this.must(["ps", "-a", "--filter", `name=^${JOB_CONTAINER_PREFIX}`, "--format", "{{.Names}}"]);
    return out.split("\n").map((s) => s.trim()).filter((s) => s.startsWith(JOB_CONTAINER_PREFIX));
  }

  async pull(ref: string, timeoutMs = 3_600_000): Promise<void> {
    await this.must(["pull", "--quiet", ref], timeoutMs);
  }

  /** The repo digests of a local image, or [] if it isn't present. */
  async repoDigests(ref: string): Promise<string[]> {
    const r = await this.raw(["image", "inspect", "--format", "{{json .RepoDigests}}", ref]);
    if (r.code !== 0) return [];
    try { const v = JSON.parse(r.stdout.trim()); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
  }

  async removeImage(ref: string): Promise<void> {
    await this.raw(["image", "rm", ref]);
  }

  async networkInspect(name: string): Promise<unknown | null> {
    const r = await this.raw(["network", "inspect", name]);
    if (r.code !== 0) return null;
    try { return (JSON.parse(r.stdout) as unknown[])[0] ?? null; } catch { return null; }
  }

  async networkCreate(args: readonly string[]): Promise<void> {
    if (args[0] !== "network" || args[1] !== "create") throw new Error("networkCreate expects `network create ...`");
    await this.must(args);
  }

  /**
   * The engine's registered runtimes and its default, from `docker info`.
   * Throws when the engine can't be asked; unparsable output reads as
   * "nothing registered, no default", which every check refuses.
   */
  async info(): Promise<{ runtimes: string[]; defaultRuntime: string | null }> {
    const out = await this.must(["info", "--format", "{{json .Runtimes}}\t{{json .DefaultRuntime}}"]);
    const [rts = "", def = ""] = out.trim().split("\t");
    let runtimes: string[] = [], defaultRuntime: string | null = null;
    try { const v = JSON.parse(rts); runtimes = v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : []; } catch { runtimes = []; }
    try { const v = JSON.parse(def); defaultRuntime = typeof v === "string" ? v : null; } catch { defaultRuntime = null; }
    return { runtimes, defaultRuntime };
  }
}
