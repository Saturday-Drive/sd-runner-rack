/**
 * The REAL job container's `docker run` arguments, for the built-image tests
 * (#40: images/test-flavors-runtime.sh, wp/workflows/test-rack-e2e-image.sh).
 * Tests used to hand-write their own `docker run` flags, so they couldn't
 * see what the agent's container really gets (the tool cache variable, the
 * _cfg mount, the job user, /dev/shm). This prints what jobContainerArgs
 * (packages/isolation/src/container.ts) builds and containerArgsProblems
 * accepts, with exactly these substitutions for a machine that isn't a rack
 * host, and nothing else changed:
 *   - `-d` dropped (the test waits for the container in the foreground);
 *   - `--runtime <rack runtime>` dropped: the engine's default runtime runs
 *     it (plain runc on CI and a dev box; never on a rack, where the agent's
 *     own args and the engine refuse runc). SDRR_TEST_RUNTIME=<name> keeps
 *     the flag with that runtime instead (runsc, where it's installed);
 *   - `--network sdrr0` -> `--network none` and the `--dns` / `--dns-search`
 *     pair dropped: no rack network here, and no network at all is stricter;
 *   - the image: the local tag given, instead of a digest-pinned reference.
 *
 * Usage:
 *   node images/job-run-args.ts args <scratch-root> <id> <image> [cmd...]
 *       one argument per line (none contains a newline): `docker` + these.
 *       <scratch-root>/<id>/{work,diag,tmp,cfg} are made (0777: the job's
 *       uid isn't the test's), as makeScratch would.
 *   node images/job-run-args.ts fake-jit <scratch-root> <id> [marker]
 *       a syntactically valid but FAKE JIT config (dummy runner settings, a
 *       fresh throwaway RSA key), decoded and written into <id>/cfg by the
 *       agent's own code on both sides (the net side's runnerJitOf, i.e.
 *       decodeJitConfig, then root's runnerConfigBytes and writeRunnerConfig), as the agent
 *       does before `docker run` (0600; not root here, so the caller hands
 *       them to the runner uid 61001, as the agent's chown does). Prints
 *       the encoded (fake) config, for the --jitconfig negative tests.
 * Env: SDRR_TEST_MEMORY (default 4g), SDRR_TEST_CPUS (2), SDRR_TEST_PIDS (4096).
 * Tested by images/test-job-run-args.sh (no Docker needed).
 */

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { containerArgsProblems, jobContainerArgs } from "../packages/isolation/src/container.ts";
import { runnerConfigBytes, runnerJitOf } from "../packages/shared/src/index.ts";
import { writeRunnerConfig } from "../packages/agent/src/scratch.ts";

const DNS = "10.214.0.53";
const PLACEHOLDER = `ghcr.io/saturday-drive/sdrr-test@sha256:${"0".repeat(64)}`;

function die(msg: string): never { process.stderr.write(`job-run-args: ${msg}\n`); process.exit(2); }

function scratch(root: string, id: string): string {
  if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(id)) die(`bad id ${id}`);
  const dir = join(root, id);
  for (const sub of ["work", "work/_home", "diag", "tmp", "cfg"]) {
    mkdirSync(join(dir, sub), { recursive: true });
    chmodSync(join(dir, sub), 0o777);
  }
  return dir;
}

/** The real args, checked, then the documented substitutions. */
function testRunArgs(root: string, id: string, image: string, cmd: string[]): string[] {
  const args = jobContainerArgs({
    name: `sdrr-job-${id}`, runtime: "gvisor", image: PLACEHOLDER, scratchRoot: root,
    memory: process.env.SDRR_TEST_MEMORY ?? "4g", cpus: process.env.SDRR_TEST_CPUS ?? "2",
    pidsLimit: Number(process.env.SDRR_TEST_PIDS ?? 4096), dnsIp: DNS, cmd,
  });
  const problems = containerArgsProblems(args, { scratchRoot: root, dnsIp: DNS });
  if (problems.length) die(`the job args don't pass the checker: ${problems.join("; ")}`);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-d") continue;
    if (a === "--runtime") { if (process.env.SDRR_TEST_RUNTIME) out.push(a, process.env.SDRR_TEST_RUNTIME); i++; continue; }
    if (a === "--dns" || a === "--dns-search") { i++; continue; }
    if (a === "--network") { out.push(a, "none"); i++; continue; }
    out.push(a === PLACEHOLDER ? image : a);
  }
  return out;
}

/** A fake JIT config shaped like GitHub's: base64 JSON of the three runner files. */
function fakeJitConfig(marker = "sdrr-fake-jit"): string {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const u2b = (s: string) => Buffer.from(s, "base64url").toString("base64");
  const j = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }) as Record<string, string>;
  const runner = {
    agentId: 4242, agentName: `sdrr-${marker}-0-1`, poolId: 1, poolName: "Default", ephemeral: true, disableUpdate: false,
    serverUrl: "https://pipelinesghubeus1.actions.githubusercontent.com/SDRRFAKE/", gitHubUrl: "https://github.com/Saturday-Drive",
    workFolder: "_work", useV2Flow: false,
  };
  const creds = { scheme: "OAuth", data: { clientId: "00000000-0000-0000-0000-000000000000",
    authorizationUrl: "https://pipelinesghubeus1.actions.githubusercontent.com/SDRRFAKE/_apis/oauth2/token/00000000-0000-0000-0000-000000000000", requireFipsCryptography: "True" } };
  const rsa = { d: u2b(j.d!), dp: u2b(j.dp!), dq: u2b(j.dq!), exponent: u2b(j.e!), inverseQ: u2b(j.qi!), modulus: u2b(j.n!), p: u2b(j.p!), q: u2b(j.q!) };
  return b64(JSON.stringify({ ".runner": b64(JSON.stringify(runner)), ".credentials": b64(JSON.stringify(creds)), ".credentials_rsaparams": b64(JSON.stringify(rsa)) }));
}

{
  const [mode, root, id, ...rest] = process.argv.slice(2);
  if (!root || !id || !root.startsWith("/")) die("usage: args <abs scratch-root> <id> <image> [cmd...] | fake-jit <abs scratch-root> <id> [marker]");
  const dir = scratch(root, id);
  if (mode === "args") {
    const [image, ...cmd] = rest;
    if (!image) die("no image");
    const out = testRunArgs(root, id, image, cmd);
    if (out.some((a) => a.includes("\n"))) die("an argument holds a newline");
    process.stdout.write(`${out.join("\n")}\n`);
  } else if (mode === "fake-jit") {
    const encoded = fakeJitConfig(rest[0] ?? randomBytes(4).toString("hex"));
    // As in the agent: the net side decodes (runnerJitOf), root writes the blobs unread.
    const rj = runnerJitOf({ runner_name: "sdrr-abcdefghij-0-1", labels: ["sd-rack"], expires_at: "2026-11-19T12:10:00Z", encoded_jit_config: encoded });
    writeRunnerConfig(dir, runnerConfigBytes(rj.runner_config), { uid: 61001, gid: 61001 }, { chown: null, log: (m) => process.stderr.write(`${m}\n`) });
    // Fake, so it may be printed: the negative tests hand it to --jitconfig.
    process.stdout.write(`${encoded}\n`);
  } else die(`unknown mode ${mode}`);
}
