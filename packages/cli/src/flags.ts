/** Flag parsing and the error types the router maps to exit codes (main.ts). */

/** A usage error: exit 2. */
export class UsageError extends Error {}

/**
 * Refused by a safety guard: exit 3. Used for "this command changes the
 * machine, so it needs root" (enroll's own refusals are the agent's
 * EnrollRefused, scan's the scanner's RefusedError; all three map to 3).
 */
export class GuardRefused extends Error {}

/** Parse flags for one command: booleans and "--name value" pairs, nothing else. */
export function parseFlags(args: string[], booleans: string[], valued: string[] = []): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.replace(/^--/, "");
    if (!a.startsWith("--")) throw new UsageError(`unexpected argument: ${a}`);
    if (booleans.includes(name)) out[name] = true;
    else if (valued.includes(name)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`--${name} needs a value`);
      out[name] = v;
    } else throw new UsageError(`unknown option for this command: ${a}`);
  }
  return out;
}
