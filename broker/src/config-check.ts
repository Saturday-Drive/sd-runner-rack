/**
 * The broker refuses to run, or to be deployed, while broker/wrangler.toml
 * still holds a `REPLACE_WITH_...` placeholder (fail closed).
 *
 * wrangler.toml is committed with placeholders for what only exists after
 * the GitHub App and the D1 database are created (docs/MANUAL-CHECKLIST.md
 * steps 1, 2 and 4.1): the App id, installation id, client id and the D1
 * database id. A deploy from such a file would run a Worker that can't
 * reach GitHub, or worse, half-works. Two checks, one rule:
 *
 *   - deploy time: `wranglerPlaceholders` over the file's text (the
 *     `[build]` command in wrangler.toml runs broker/check-deploy.ts before
 *     wrangler bundles, and MANUAL-CHECKLIST 4.4 runs it by hand first);
 *   - run time: `envProblems` over the Worker's env. Any placeholder, or a
 *     required value that is missing, makes every request answer 503
 *     `not_configured` and the cron do nothing (index.ts): no JIT config,
 *     no GitHub call.
 *
 * Messages name the setting only, never its value (a secret could be in a
 * misconfigured var). Runtime-neutral: no node:* imports.
 */

/** The placeholder prefix used in the committed wrangler.toml. */
export const PLACEHOLDER = "REPLACE_WITH_";

/**
 * Every setting in a wrangler.toml text whose value still holds a
 * placeholder: `name` for each `name = "...REPLACE_WITH_..."` line. A `#`
 * comment (whole line, or after the value) doesn't count; a placeholder
 * anywhere else on a line does, under the name `line N`, so an odd layout
 * fails closed instead of slipping through.
 */
export function wranglerPlaceholders(text: string): string[] {
  const found: string[] = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const code = stripComment(line);
    if (!code.includes(PLACEHOLDER)) return;
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(code);
    found.push(m ? m[1]! : `line ${i + 1}`);
  });
  return found;
}

/** The line without a trailing `# comment` (a `#` inside a "..." string is kept). */
function stripComment(line: string): string {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && inStr) { i++; continue; }
    if (c === '"') inStr = !inStr;
    else if (c === "#" && !inStr) return line.slice(0, i);
  }
  return line;
}

/** The env values the broker can't work without (wrangler.toml vars and the App key secret). */
export const REQUIRED_ENV = ["GITHUB_APP_ID", "GITHUB_INSTALLATION_ID", "GITHUB_CLIENT_ID", "GITHUB_APP_PRIVATE_KEY"] as const;

/**
 * Why this Worker's env can't run the broker ([] = it can): a required value
 * missing or empty, or ANY string value holding the placeholder (optional
 * ones too: a placeholder means someone meant to fill it in). Names only.
 */
export function envProblems(env: Record<string, unknown>): string[] {
  const p: string[] = [];
  for (const k of REQUIRED_ENV) {
    const v = env[k];
    if (typeof v !== "string" || v.trim() === "") p.push(`${k} is not set`);
  }
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string" && v.includes(PLACEHOLDER)) p.push(`${k} is still a ${PLACEHOLDER}... placeholder`);
  }
  return p;
}
