/**
 * Dockerfile parsing shared by the image tests (flavors-dockerfiles.test.ts,
 * php-flavor.test.ts). Not a test file itself, so the test glob skips it.
 */

/** Dockerfile instructions with continuations joined and comments dropped. */
export function instructions(text: string): Array<{ op: string; args: string }> {
  const out: Array<{ op: string; args: string }> = [];
  let buf = "";
  for (const raw of text.split("\n")) {
    if (/^\s*#/.test(raw)) continue;
    buf += (buf ? " " : "") + raw.replace(/\\\s*$/, "").trim();
    if (/\\\s*$/.test(raw)) continue;
    const m = /^(\w+)\s+([\s\S]*)$/.exec(buf.trim());
    if (m) out.push({ op: m[1]!.toUpperCase(), args: m[2]! });
    buf = "";
  }
  return out;
}
