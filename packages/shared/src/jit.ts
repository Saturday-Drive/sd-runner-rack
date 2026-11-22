/**
 * The runner's config files inside a JIT config (docs/SANDBOX.md "Each job's
 * container", docs/ARCHITECTURE.md "Job lifecycle" step 4).
 *
 * GitHub's encoded_jit_config is base64 of a JSON object that maps each of the
 * runner's config file names to that file's content, base64 again. The
 * runner itself would write them into its root directory when started with
 * `--jitconfig` (actions/runner v2.338.2 src/Runner.Listener/Runner.cs
 * 234-262), but in the rack image it can't get that far: its root directory
 * is read-only, the three names are links into the `_cfg` scratch mount, and
 * HostContext's constructor already reads `.credentials` and `.runner`
 * (src/Runner.Common/HostContext.cs 222 -> LoadDefaultUserAgents 302-346)
 * because .NET's File.Exists is true for a link whose target is missing: it
 * aborts before `--jitconfig` is handled (reproduced in the built image,
 * images/test-flavors-runtime.sh). So the files are written into the job's
 * `_cfg` scratch before the runner starts; nothing secret is ever on a
 * command line or in an environment.
 *
 * Who does what (the privilege split: root never parses a broker response):
 *   - the NET side (sdrr-agent-net) decodes GitHub's config with
 *     decodeJitConfig, the one validator: exactly RUNNER_CONFIG_FILES, each a
 *     non-empty base64 value that decodes to a JSON object (the runner parses
 *     every one as JSON), each at most RUNNER_CONFIG_FILE_MAX bytes. Errors
 *     never carry the content. A config it refuses is never sent to root.
 *     It then sends root the three files as opaque byte blobs
 *     (runnerConfigWire: the IPC's own base64 of the bytes, re-encoded by
 *     the net side), never the encoded config itself;
 *   - ROOT checks only the IPC message's shape (runnerConfigWireV: exactly
 *     those three names, each canonical base64 of 1..RUNNER_CONFIG_FILE_MAX
 *     bytes) and turns the transport base64 back into bytes
 *     (runnerConfigBytes). It never parses the files' content: it writes
 *     them unread (the agent's writeRunnerConfig).
 * 🔶 That GitHub's real JIT config holds exactly these three files is
 * checked at the first real runner start (docs/MANUAL-CHECKLIST.md 12.1);
 * a fourth file would refuse every job (safe, and loud).
 *
 * Runtime-neutral (atob, btoa, TextDecoder): both agent processes use it;
 * tests and the flavor contract (images/flavors.json `jitConfigFiles`) check
 * against it.
 */

import { err, ok, type Validator } from "./validate.ts";

/** The files a JIT config must hold, in the order they're written. Same as images/flavors.json `jitConfigFiles`. */
export const RUNNER_CONFIG_FILES = [".runner", ".credentials", ".credentials_rsaparams"] as const;
export type RunnerConfigFile = (typeof RUNNER_CONFIG_FILES)[number];
/** Upper bound for one decoded file (the real ones are well under 4 KiB; the whole JIT config is capped at 16 KiB by the API). */
export const RUNNER_CONFIG_FILE_MAX = 8192;

export class JitConfigError extends Error {}

/**
 * The agent-socket error code for a JIT config the net side refused. Not a
 * broker code: root reports it as a fault (unhealthy, backed off), never as
 * "unreachable", so a format change at GitHub is loud.
 */
export const BAD_JIT_CONFIG = "bad_jit_config";

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Standard or url-safe base64 to bytes (null if it isn't base64). */
function b64bytes(s: string): Uint8Array | null {
  const std = s.replace(/-/g, "+").replace(/_/g, "/");
  if (!B64.test(std)) return null;
  const unpadded = std.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) return null;
  let bin: string;
  try { bin = atob(unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4)); } catch { return null; }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Parse bytes as a UTF-8 JSON object, or null. */
function jsonObject(b: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(utf8.decode(b));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

/**
 * The runner config files in an encoded JIT config, checked (see the file
 * comment). Throws JitConfigError, whose message names only file names from
 * RUNNER_CONFIG_FILES and counts, never a value.
 */
export function decodeJitConfig(encoded: string): Array<{ name: RunnerConfigFile; bytes: Uint8Array }> {
  const outer = typeof encoded === "string" ? b64bytes(encoded) : null;
  if (!outer) throw new JitConfigError("the JIT config is not base64");
  const files = jsonObject(outer);
  if (!files) throw new JitConfigError("the JIT config is not a JSON object");
  const keys = Object.keys(files);
  const want: readonly string[] = RUNNER_CONFIG_FILES;
  const unexpected = keys.filter((k) => !want.includes(k)).length;
  const missing = want.filter((k) => !keys.includes(k));
  if (unexpected || missing.length) {
    throw new JitConfigError(`the JIT config must hold exactly ${want.join(", ")}${missing.length ? `; missing ${missing.join(", ")}` : ""}${unexpected ? `; ${unexpected} other file(s)` : ""}`);
  }
  return RUNNER_CONFIG_FILES.map((name) => {
    const v = files[name];
    const bytes = typeof v === "string" && v.length > 0 ? b64bytes(v) : null;
    if (!bytes || bytes.length === 0) throw new JitConfigError(`JIT config file ${name} is not base64`);
    if (bytes.length > RUNNER_CONFIG_FILE_MAX) throw new JitConfigError(`JIT config file ${name} is over ${RUNNER_CONFIG_FILE_MAX} bytes`);
    if (!jsonObject(bytes)) throw new JitConfigError(`JIT config file ${name} is not a JSON object`);
    return { name, bytes };
  });
}

// ---------------------------------------------------------------- the IPC wire form

/**
 * The runner config as it crosses the agent socket: each file's BYTES as
 * standard padded base64 (the IPC is JSON lines, so bytes need a text form;
 * the net side encodes them itself). Root never sees the encoded JIT config.
 */
export type RunnerConfigWire = Record<RunnerConfigFile, string>;

function toB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Net side: decodeJitConfig's checked files as their wire form. */
export function runnerConfigWire(files: ReadonlyArray<{ name: RunnerConfigFile; bytes: Uint8Array }>): RunnerConfigWire {
  const out: Partial<RunnerConfigWire> = {};
  for (const f of files) out[f.name] = toB64(f.bytes);
  return out as RunnerConfigWire;
}

/** Longest wire value: canonical base64 of RUNNER_CONFIG_FILE_MAX bytes. */
const WIRE_MAX = Math.ceil(RUNNER_CONFIG_FILE_MAX / 3) * 4;
/**
 * Canonical, padded standard base64: the alphabet, the padding, and the
 * unused bits before the padding zero (so each byte string has exactly one
 * spelling: "e30=" yes, "e31=" no).
 */
const CANONICAL_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/;

/**
 * Root side, the IPC message's shape only: an object with exactly the three
 * names, each canonical base64 of 1..RUNNER_CONFIG_FILE_MAX bytes. Nothing
 * about the content is looked at.
 */
export const runnerConfigWireV: Validator<RunnerConfigWire> = (v, path) => {
  const p = path ?? "runner_config";
  if (v === null || typeof v !== "object" || Array.isArray(v)) return err(`${p}: must be an object`);
  const keys = Object.keys(v);
  const want: readonly string[] = RUNNER_CONFIG_FILES;
  if (keys.length !== want.length || !want.every((k) => keys.includes(k))) return err(`${p}: must hold exactly ${want.join(", ")}`);
  for (const k of want) {
    const s = (v as Record<string, unknown>)[k];
    const bad = `${p}.${k}: must be base64 of 1..${RUNNER_CONFIG_FILE_MAX} bytes`;
    if (typeof s !== "string" || s.length === 0 || s.length > WIRE_MAX || !CANONICAL_B64.test(s)) return err(bad);
    const n = (s.length / 4) * 3 - (s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0);
    if (n < 1 || n > RUNNER_CONFIG_FILE_MAX) return err(bad);
  }
  return ok(v as RunnerConfigWire);
};

/** Root side: the wire form back to bytes (shape-checked again), in RUNNER_CONFIG_FILES order. No content parsing. */
export function runnerConfigBytes(w: RunnerConfigWire): Array<{ name: RunnerConfigFile; bytes: Uint8Array }> {
  const r = runnerConfigWireV(w);
  if (!r.ok) throw new JitConfigError(r.error);
  return RUNNER_CONFIG_FILES.map((name) => {
    const bin = atob(w[name]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { name, bytes };
  });
}
