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

  /** Run `docker --host <rack socket> <args>`. */
  async raw(args: readonly string[], timeoutMs = 120_000) {
    return this.exec.run("docker", ["--host", DOCKER_HOST, ...args], {
      timeoutMs, env: { DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, DOCKER_CONFIG: DOCKER_CLI_CONFIG },
    });
  }

  private async must(args: readonly string[], timeoutMs?: number): Promise<string> {
    const r = await this.raw(args, timeoutMs);
    if (r.code !== 0) throw new CommandFailed(`docker ${args[0]}`, r);
    return r.stdout;
  }

  /** Start a container from `docker run` args (from jobContainerArgs); returns its id. */
  async run(runArgs: readonly string[]): Promise<string> {
    if (runArgs[0] !== "run") throw new Error("Docker.run expects `run ...` arguments");
    return (await this.must(runArgs, 300_000)).trim();
  }

  /** Wait for a container to stop: its exit code, or "timeout". */
  async wait(name: string, timeoutMs: number): Promise<number | "timeout"> {
    const r = await this.raw(["wait", name], timeoutMs);
    if (r.code === TIMEOUT_CODE) return "timeout";
    // With --rm the container may already be gone: the CLI then errors; that's a failed job, not success.
    return r.code === 0 ? parseExitCode(r.stdout) : 1;
  }

  /** Remove a container by name, whether running or not. Never throws (used in finally blocks). */
  async remove(name: string): Promise<void> {
    try { await this.raw(["rm", "-f", name], 60_000); } catch { /* best effort */ }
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

  /** `docker info` runtimes, to confirm the rack runtime is registered. */
  async runtimes(): Promise<string[]> {
    const out = await this.must(["info", "--format", "{{json .Runtimes}}"]);
    try { return Object.keys(JSON.parse(out.trim()) as object); } catch { return []; }
  }
}
