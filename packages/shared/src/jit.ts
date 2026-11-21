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
 * images/test-flavors-runtime.sh). So the root agent decodes the config with
 * this function and writes the files into the job's `_cfg` scratch before
 * the runner starts; nothing secret is ever on a command line or in an
 * environment.
 *
 * Fail closed: exactly RUNNER_CONFIG_FILES, each a non-empty base64 value
 * that decodes to a JSON object (the runner parses every one as JSON), each
 * at most RUNNER_CONFIG_FILE_MAX bytes. Errors never carry the content.
 * 🔶 That GitHub's real JIT config holds exactly these three files is
 * checked at the first real runner start (docs/MANUAL-CHECKLIST.md 9.10);
 * a fourth file would refuse every job (safe, and loud).
 *
 * Runtime-neutral (atob, TextDecoder): the agent uses it, tests and the
 * flavor contract (images/flavors.json `jitConfigFiles`) check against it.
 */

/** The files a JIT config must hold, in the order they're written. Same as images/flavors.json `jitConfigFiles`. */
export const RUNNER_CONFIG_FILES = [".runner", ".credentials", ".credentials_rsaparams"] as const;
export type RunnerConfigFile = (typeof RUNNER_CONFIG_FILES)[number];
/** Upper bound for one decoded file (the real ones are well under 4 KiB; the whole JIT config is capped at 16 KiB by the API). */
export const RUNNER_CONFIG_FILE_MAX = 8192;

export class JitConfigError extends Error {}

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
