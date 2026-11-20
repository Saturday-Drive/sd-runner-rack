/**
 * Checks a rack workflow (rack-unit.yml, docs/WP-TESTING.md 2.2) before it is
 * copied into nf-workflows, and the copy after. Refuses a file that breaks a
 * 2.2 rule it knows; prints one line per problem and exits 1. A guardrail for
 * review, not the boundary: CODEOWNERS review on nf-workflows and pick-runner's
 * runtime secrets guard are. What it reads, it reads strictly: anything outside
 * its YAML subset or expression allowlist is refused, not guessed at.
 *
 *   node wp/workflows/check-rack-workflow.ts <rack-workflow.yml>...
 *   node wp/workflows/check-rack-workflow.ts --caller <caller.yml>...
 *
 * The rules, for the reusable rack workflow (`rackWorkflowProblems`):
 *   - triggers: only `workflow_call`; pull_request_target / workflow_run named
 *     explicitly; no `workflow_call.secrets` and no input whose name reads
 *     like a credential (token, pat, password, secret, key, auth);
 *   - `permissions: {}` at the top level; the pick job exactly
 *     `id-token: write` (or nothing), every other (rack) job exactly
 *     `contents: read`, id-token named on its own;
 *   - exactly one pick job, on a hosted runner, using sd-runner-rack's
 *     pick-runner with `secrets-json: ${{ toJSON(secrets) }}`;
 *   - every rack job: a plain `needs:` on pick, runs-on from pick's output,
 *     the exact event guard as its job-level `if:` (so no always(),
 *     !cancelled(), forks, pull_request_target), no job-level `uses:`, no
 *     `secrets:`, no `container:` / `services:`;
 *   - expressions name only allowlisted contexts, case-insensitively: no
 *     `secrets` anywhere but that one input, no `vars`, no whole `github`
 *     (`toJSON(github)`, `github[…]`), `github.token` only in COMPOSER_AUTH;
 *     no `secrets: inherit`;
 *   - pick-runner pinned to exactly PICK_SHA, the pick job one step only;
 *     the rack job a literal timeout of at most 60 minutes, no job defaults;
 *   - a rack job uses only RACK_JOB_ACTIONS (checkout, setup-php, cache
 *     restore and save), written exactly; cache actions are recognised on
 *     the normalised name, so another case or path form gets the cache rules;
 *   - every `uses:` pinned to a full 40-char SHA (docker:// by digest), no
 *     local `./` action (it resolves against the caller's checkout);
 *   - every checkout `persist-credentials: false`, without a `token:`;
 *   - COMPOSER_AUTH never at workflow or job level, only on a step whose
 *     run: is `composer install … --prefer-dist`; never `composer config -g`
 *     or a github-oauth line in a run: body;
 *   - no `${{ }}` inside a run: body (values go through env:, no injection);
 *   - caches (CACHING C1, WP-TESTING 2.4.3): only actions/cache/restore and
 *     actions/cache/save (the combined actions/cache saves on every event),
 *     only COMPOSER_CACHE_PATH (/tmp/sdrr-composer-cache) as the composer
 *     install step's COMPOSER_CACHE_DIR and the cache path (never /tmp or
 *     another parent of HOME and COMPOSER_HOME, vendor/ or node_modules), no restore-keys, keys
 *     with runner.os, matrix.php and hashFiles(); a save step's if: starts
 *     with SAVE_GUARD (a push to the default branch) and adds only `&&`
 *     conditions, so a pull_request job never saves.
 *
 * For a calling workflow (`callerProblems`): a job that calls rack-unit.yml
 * passes no `secrets:` (above all not `inherit`), no token, variable or
 * secret in `with:` (only inputs/matrix expressions), calls it from nf-workflows
 * at `@main` (the ref the runner group is restricted to), and grants only
 * contents: read and id-token: write; and at least one job runs on a hosted
 * runner without the rack (the required check, WP-TESTING 2.1).
 *
 * No YAML dependency (the repo has none): `parseYaml` reads the block-style
 * subset GitHub workflows use and throws on anything else (anchors, aliases,
 * tags, multi-line flow, tabs, duplicate keys), so an unusual file is refused
 * rather than misread. All scalars stay strings.
 *
 * Tests: node --test wp/workflows/check-rack-workflow.test.ts (part of npm test)
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- YAML subset

export type Yaml = string | null | Yaml[] | { [key: string]: Yaml };
type YMap = { [key: string]: Yaml };

type Line = { no: number; indent: number; text: string };

/** Remove a trailing ` # comment` outside quotes. */
function stripComment(s: string): string {
  let q: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (q) {
      if (q === "'" && c === "'" && s[i + 1] === "'") { i++; continue; } // '' inside '...'
      if (q === '"' && c === "\\") { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === "'" || c === '"') { if (i === 0 || /[\s[{,:]/.test(s[i - 1]!)) q = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(s[i - 1]!))) return s.slice(0, i).trimEnd();
  }
  return s.trimEnd();
}

function unquote(s: string, no: number): string {
  if (s.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"$/.exec(s);
    if (!m) throw new Error(`line ${no}: bad double-quoted string`);
    // Only \" and \\ are read. Any other escape (\x73, \u0073, \s …) is
    // refused: YAML decodes it to a letter, so a reader that didn't could be
    // shown "x73ecrets" where GitHub sees "secrets".
    const bad = /\\([^"\\])/.exec(m[1]!);
    if (bad) throw new Error(`line ${no}: escape \\${bad[1]} in a double-quoted string is not supported`);
    return m[1]!.replace(/\\(["\\])/g, "$1");
  }
  if (s.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'$/.exec(s);
    if (!m) throw new Error(`line ${no}: bad single-quoted string`);
    return m[1]!.replace(/''/g, "'");
  }
  return s;
}

/** A one-line scalar or flow collection. */
function inlineValue(raw: string, no: number): Yaml {
  const s = raw.trim();
  if (s === "") return null;
  if (s.startsWith("[") || s.startsWith("{")) return flow(s, no);
  if (/^[&*!%@`]/.test(s) || s === "|" || s === ">") throw new Error(`line ${no}: unsupported YAML (${s.slice(0, 20)})`);
  if (s.startsWith('"') || s.startsWith("'")) return unquote(s, no);
  return s;
}

/** Flow collections on one line: [a, "b"], {}, { contents: read }. */
function flow(s: string, no: number): Yaml {
  let i = 0;
  const ws = () => { while (s[i] === " ") i++; };
  const scalar = (stops: string): string => {
    ws();
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i]!;
      let j = i + 1;
      for (; j < s.length; j++) {
        if (q === '"' && s[j] === "\\") { j++; continue; }
        if (s[j] === q) { if (q === "'" && s[j + 1] === "'") { j++; continue; } break; }
      }
      if (j >= s.length) throw new Error(`line ${no}: unterminated string`);
      const out = unquote(s.slice(i, j + 1), no);
      i = j + 1;
      return out;
    }
    const start = i;
    while (i < s.length && !stops.includes(s[i]!)) i++;
    const out = s.slice(start, i).trim();
    if (/^[&*!]/.test(out)) throw new Error(`line ${no}: unsupported YAML in flow (${out})`);
    return out;
  };
  const value = (stops: string): Yaml => {
    ws();
    if (s[i] === "[") {
      i++;
      const out: Yaml[] = [];
      ws();
      if (s[i] === "]") { i++; return out; }
      for (;;) {
        out.push(value(",]"));
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "]") { i++; return out; }
        throw new Error(`line ${no}: bad flow sequence`);
      }
    }
    if (s[i] === "{") {
      i++;
      const out: YMap = {};
      ws();
      if (s[i] === "}") { i++; return out; }
      for (;;) {
        const k = scalar(":,}");
        if (s[i] !== ":") throw new Error(`line ${no}: bad flow mapping`);
        i++;
        if (Object.hasOwn(out, k)) throw new Error(`line ${no}: duplicate key ${k}`);
        out[k] = value(",}");
        ws();
        if (s[i] === ",") { i++; continue; }
        if (s[i] === "}") { i++; return out; }
        throw new Error(`line ${no}: bad flow mapping`);
      }
    }
    return scalar(stops);
  };
  const out = value("");
  ws();
  if (i !== s.length) throw new Error(`line ${no}: unexpected text after flow value`);
  return out;
}

// `key: rest` where key is plain (no colon) or quoted.
const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s'"#\-?:,[\]{}&*!|>%@`][^:#]*?|-[^\s:][^:#]*?)\s*:(?:\s+(.*))?$/;

/** Parse the block-style YAML subset of GitHub workflow files. Throws on anything else. */
export function parseYaml(text: string): Yaml {
  const raw = text.replace(/^﻿/, "").split(/\r?\n/);
  const lines: Line[] = raw.map((l, i) => {
    const lead = /^[ \t]*/.exec(l)![0];
    if (lead.includes("\t")) throw new Error(`line ${i + 1}: tab in indentation`);
    return { no: i + 1, indent: lead.length, text: l.slice(lead.length) };
  });
  let at = 0;
  const significant = (l: Line) => l.text !== "" && !l.text.startsWith("#");
  const peek = (): Line | null => {
    while (at < lines.length && !significant(lines[at]!)) at++;
    return at < lines.length ? lines[at]! : null;
  };
  const isSeqItem = (t: string) => t === "-" || t.startsWith("- ");

  const blockScalar = (header: string, parentIndent: number, no: number): string => {
    const m = /^([|>])([+-]?)$/.exec(header);
    if (!m) throw new Error(`line ${no}: unsupported block scalar header ${header}`);
    const body: string[] = [];
    let indent = -1;
    while (at < lines.length) {
      const l = lines[at]!;
      if (l.text === "") { body.push(""); at++; continue; }
      if (l.indent <= parentIndent) break;
      if (indent < 0) indent = l.indent;
      if (l.indent < indent) throw new Error(`line ${l.no}: block scalar less indented than its first line`);
      body.push(" ".repeat(l.indent - indent) + l.text);
      at++;
    }
    while (body.length && body.at(-1) === "") body.pop();
    if (m[1] === "|") return body.join("\n") + (m[2] === "-" ? "" : "\n");
    // Folded: plain lines joined with a space (enough for if: expressions).
    return body.join(" ").replace(/\s+/g, " ").trim() + (m[2] === "-" ? "" : "\n");
  };

  // The value after `key:` (or `- `) on line `no`, whose parent sits at `indent`.
  const valueAfter = (rest: string, indent: number, no: number): Yaml => {
    const r = stripComment(rest);
    if (r.startsWith("|") || r.startsWith(">")) return blockScalar(r, indent, no);
    if (r !== "") return inlineValue(r, no);
    const next = peek();
    if (!next) return null;
    if (next.indent > indent) return node(next.indent);
    if (next.indent === indent && isSeqItem(next.text)) return node(indent); // key:\n- a
    return null;
  };

  const mapping = (indent: number): YMap => {
    const out: YMap = {};
    for (let l = peek(); l && l.indent === indent && !isSeqItem(l.text); l = peek()) {
      const m = KEY_RE.exec(stripComment(l.text));
      if (!m) throw new Error(`line ${l.no}: expected "key: value", got ${JSON.stringify(l.text.slice(0, 40))}`);
      const key = unquote(m[1]!.trim(), l.no);
      if (key === "<<") throw new Error(`line ${l.no}: merge keys are not supported`);
      if (Object.hasOwn(out, key)) throw new Error(`line ${l.no}: duplicate key ${key}`);
      at++;
      // A sequence directly under a key at the same indent belongs to that key only.
      out[key] = valueAfter(m[2] ?? "", indent, l.no);
    }
    const l = peek();
    if (l && l.indent > indent) throw new Error(`line ${l.no}: unexpected indentation`);
    return out;
  };

  const sequence = (indent: number): Yaml[] => {
    const out: Yaml[] = [];
    for (let l = peek(); l && l.indent === indent && isSeqItem(l.text); l = peek()) {
      const after = l.text.slice(1);
      const pad = /^ */.exec(after)![0].length;
      const content = after.slice(pad);
      if (stripComment(content) === "") { at++; out.push(valueAfter("", indent, l.no)); continue; }
      const itemIndent = indent + 1 + pad;
      if (KEY_RE.test(stripComment(content)) && !/^["'[{]/.test(content) || /^("[^"]*"|'[^']*')\s*:(\s|$)/.test(content)) {
        // `- key: v` starts a mapping whose keys line up with `key`.
        lines[at] = { no: l.no, indent: itemIndent, text: content };
        out.push(mapping(itemIndent));
      } else if (isSeqItem(content)) {
        throw new Error(`line ${l.no}: nested "- -" sequences are not supported`);
      } else {
        at++;
        out.push(valueAfter(content, indent, l.no));
      }
    }
    const l = peek();
    if (l && l.indent > indent) throw new Error(`line ${l.no}: unexpected indentation`);
    return out;
  };

  const node = (indent: number): Yaml => {
    const l = peek();
    if (!l) return null;
    if (l.indent !== indent) throw new Error(`line ${l.no}: unexpected indentation`);
    return isSeqItem(l.text) ? sequence(indent) : mapping(indent);
  };

  const first = peek();
  if (!first) throw new Error("empty file");
  if (/^(---|\.\.\.|%)/.test(first.text)) throw new Error(`line ${first.no}: document markers/directives are not supported`);
  if (first.indent !== 0) throw new Error(`line ${first.no}: the file must start at column 0`);
  const doc = node(0);
  const rest = peek();
  if (rest) throw new Error(`line ${rest.no}: unexpected content`);
  return doc;
}

// ---------------------------------------------------------------- helpers

const isMap = (v: Yaml | undefined): v is YMap => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: Yaml | undefined): string | null => (typeof v === "string" ? v : null);
const entries = (v: Yaml | undefined): Array<[string, Yaml]> => (isMap(v) ? Object.entries(v) : []);
const list = (v: Yaml | undefined): Yaml[] => (Array.isArray(v) ? v : v == null ? [] : [v]);

/** Every scalar string in a value, with its path (for "where is X used"). */
function scalars(v: Yaml, path: string, out: Array<[string, string]> = []): Array<[string, string]> {
  if (typeof v === "string") out.push([path, v]);
  else if (Array.isArray(v)) v.forEach((x, i) => scalars(x, `${path}[${i}]`, out));
  else if (isMap(v)) for (const [k, x] of Object.entries(v)) { out.push([`${path}.${k}#key`, k]); scalars(x, `${path}.${k}`, out); }
  return out;
}

/** `if:` text without ${{ }} and with whitespace collapsed. */
function normExpr(s: string): string {
  let e = s.trim();
  const m = /^\$\{\{([\s\S]*)\}\}$/.exec(e);
  if (m && !m[1]!.includes("}}")) e = m[1]!;
  return e.replace(/\s+/g, " ").trim();
}

/** The one event guard a rack job's job-level if: must be (WP-TESTING 2.2). */
export const EVENT_GUARD =
  "github.event_name == 'push' || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository)";

export const PICK_ACTION = "Saturday-Drive/sd-runner-rack/actions/pick-runner";
/**
 * The one pick-runner commit a rack workflow may use: sd-runner-rack main at
 * 84b6c8c (2026-11-20). pick-runner carries the secrets guard, so any other
 * 40-char SHA (another branch, a fork-network commit with a no-op guard) is
 * refused. Bumping it is a reviewed PR here, then one in nf-workflows.
 */
export const PICK_SHA = "84b6c8cbbb46142a1c7ee1ff69d1a29cbc034a7c";
/** Most minutes a rack job may hold a team machine. */
export const MAX_RACK_MINUTES = 60;

/**
 * Contexts an expression in a rack workflow may name, compared lower case
 * (GitHub's context names are case-insensitive). Never secrets (except the
 * pick step's toJSON(secrets)), never vars, never the whole github context.
 */
const ALLOWED_ROOTS = new Set(["inputs", "matrix", "needs", "steps", "strategy", "runner", "job", "env", "github", "true", "false", "null"]);
/**
 * The only github.* properties allowed (github.token only in COMPOSER_AUTH).
 * ref and event.repository.default_branch are for the cache save guard.
 */
const GITHUB_PROPS = /^\.(event_name|repository|event\.pull_request\.head\.repo\.full_name|ref|event\.repository\.default_branch|token)(?![\w.[-])/i;

/**
 * What a cache save step's if: must start with: a push to the default branch
 * (CACHING C1 and "What stays cold": PR jobs restore but never upload).
 * Anything after it must be more `&&` conditions, never an `||`.
 */
export const SAVE_GUARD = "github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)";
/**
 * A cache action, matched on the normalised name (lower case, `//`, `/./`
 * and trailing `/` collapsed), so `Actions/Cache/save/` can't slip past.
 */
const CACHE_ACTION = /^actions\/cache(\/|$)/;
/**
 * The only actions a rack job may use, by exact name (WP-TESTING 2.2). Any
 * other action, or one of these written in another case or form, is refused:
 * a third-party cache action would escape the cache rules below.
 */
export const RACK_JOB_ACTIONS = new Set(["actions/checkout", "shivammathur/setup-php", "actions/cache/restore", "actions/cache/save"]);
/**
 * The one Composer cache dir a rack workflow may use. A fixed name under
 * /tmp: never /tmp itself or another parent of HOME (/tmp/home) and
 * COMPOSER_HOME (/tmp/home/.composer, which can hold an auth.json).
 */
export const COMPOSER_CACHE_PATH = "/tmp/sdrr-composer-cache";
/** An action name as GitHub would resolve it, for comparison only. */
export function normalizeActionName(uses: string): string {
  const at = uses.lastIndexOf("@");
  let name = (at < 0 ? uses : uses.slice(0, at)).toLowerCase();
  for (let prev = ""; prev !== name;) { prev = name; name = name.replace(/\/\.\//g, "/").replace(/\/{2,}/g, "/"); }
  return name.replace(/\/+$/, "");
}
/** Paths a rack cache may never hold: installed code, homes, credentials. */
const FORBIDDEN_CACHE_PATH = /vendor|node_modules|\.composer|COMPOSER_HOME|auth\.json|^~|\$HOME|^\/home\/|^\/root(\/|$)|^\/tmp\/home(\/|$)|\.\.|\*|\$\{\{/i;

/** Problems with the context references in one expression ([] = fine). */
export function expressionProblems(expr: string, opts: { secretsOk?: boolean; tokenOk?: boolean; roots?: Set<string> } = {}): string[] {
  const out: string[] = [];
  // String literals can't name a context; drop them first ('' is a quote).
  const e = expr.replace(/'(?:[^']|'')*'/g, "''");
  for (const m of e.matchAll(/(?<![\w.-])([A-Za-z_][\w-]*)/g)) {
    const id = m[1]!;
    const after = e.slice(m.index + id.length);
    if (/^\s*\(/.test(after)) continue; // a function name
    const low = id.toLowerCase();
    if (low === "secrets") { if (!opts.secretsOk) out.push("references the secrets context"); continue; }
    if (low === "vars") { out.push("references vars.* (variables can carry credentials into with:/env:)"); continue; }
    if (!(opts.roots ?? ALLOWED_ROOTS).has(low)) { out.push(`references the ${id} context (not allowed here)`); continue; }
    if (low === "github") {
      const prop = GITHUB_PROPS.exec(after);
      if (!prop) out.push("uses github other than .event_name / .repository / .event.pull_request.head.repo.full_name (toJSON(github) or github[...] include the token)");
      else if (prop[1]!.toLowerCase() === "token" && !opts.tokenOk) out.push("uses the GitHub token outside the composer install step's COMPOSER_AUTH");
    }
  }
  return out;
}

/** The ${{ }} expressions in a scalar; a job or step if: is one even without them. */
function expressionsIn(s: string, isIf: boolean): string[] {
  const out = [...s.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]!);
  if (isIf && out.length === 0) out.push(s);
  return out;
}
const SHA40 = /^[0-9a-f]{40}$/;
const CRED_NAME = /token|pat\b|passw|secret|key|auth|credential/i;

/** Problems with one `uses:` reference ([] = pinned). */
function usesProblems(ref: string, where: string): string[] {
  if (ref.startsWith("./")) return [`${where}: local action ${ref} (resolves against the caller's checkout)`];
  if (ref.startsWith("docker://")) return /@sha256:[0-9a-f]{64}$/.test(ref) ? [] : [`${where}: docker action not pinned by digest: ${ref}`];
  const at = ref.lastIndexOf("@");
  if (at < 0 || !SHA40.test(ref.slice(at + 1))) return [`${where}: uses ${ref} is not pinned to a full 40-char commit SHA`];
  return [];
}

const permsEqual = (v: Yaml | undefined, want: Record<string, string>): boolean => {
  if (!isMap(v)) return false;
  const got = Object.entries(v);
  return got.length === Object.keys(want).length && got.every(([k, x]) => want[k] === x);
};

/** True when `rest` (what follows SAVE_GUARD) only adds `&& …` conditions. */
function onlyMoreConditions(rest: string): boolean {
  if (rest === "") return true;
  if (!rest.startsWith(" && ")) return false;
  const e = rest.replace(/'(?:[^']|'')*'/g, "''");
  if (e.includes("||")) return false;
  // Parentheses may never close past the guard (`guard && x) || (y` style).
  let depth = 0;
  for (const c of e) {
    if (c === "(") depth++;
    if (c === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

/**
 * Problems with one actions/cache step in a rack job ([] = fine): only the
 * split restore/save actions, only the composer install step's
 * COMPOSER_CACHE_DIR, no restore-keys, keys per PHP version and lockfile, and
 * a save only on a push to the default branch (never on pull_request).
 */
function cacheStepProblems(s: YMap, uses: string, where: string, cacheDir: string | null, restoreIds: Set<string>): string[] {
  const p: string[] = [];
  const name = normalizeActionName(uses);
  const kind = /^actions\/cache\/(restore|save)$/.exec(name)?.[1];
  if (!kind) return [`${where}: ${name} is not actions/cache/restore or actions/cache/save (the combined actions/cache saves in its post step on every event, pull requests included)`];
  const w = isMap(s["with"]) ? s["with"] : {};
  const path = str(w["path"]);
  if (cacheDir === null) p.push(`${where}: a cache step needs the composer install step to set COMPOSER_CACHE_DIR (the one path it may cache)`);
  else if (cacheDir !== COMPOSER_CACHE_PATH) p.push(`${where}: COMPOSER_CACHE_DIR ${cacheDir} must be exactly ${COMPOSER_CACHE_PATH} (never /tmp or another parent of HOME and COMPOSER_HOME, vendor/ or a home)`);
  if (path === null || path.trim() !== path || path.includes("\n")) p.push(`${where}: cache path must be one literal path`);
  else {
    if (FORBIDDEN_CACHE_PATH.test(path)) p.push(`${where}: cache path ${path} may hold installed code or credentials (vendor/, node_modules, COMPOSER_HOME, a home, a glob)`);
    if (cacheDir !== null && path !== cacheDir) p.push(`${where}: cache path ${path} is not the composer install step's COMPOSER_CACHE_DIR (${cacheDir})`);
  }
  if (w["restore-keys"] !== undefined) p.push(`${where}: restore-keys would restore an entry from another PHP version or lockfile`);
  if (str(w["enableCrossOsArchive"]) === "true") p.push(`${where}: enableCrossOsArchive mixes entries across operating systems`);
  const key = str(w["key"]) ?? "";
  const perVersion = /\bmatrix\.php\b/.test(key) && /hashFiles\(/.test(key) && /\brunner\.os\b/.test(key);
  if (kind === "restore" && !perVersion) p.push(`${where}: cache key must include runner.os, matrix.php and a hashFiles() of composer.lock`);
  if (kind === "save") {
    const fromRestore = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.cache-primary-key\s*\}\}$/.exec(key.trim());
    if (!(perVersion || (fromRestore && restoreIds.has(fromRestore[1]!)))) p.push(`${where}: cache key must be a restore step's cache-primary-key or include runner.os, matrix.php and hashFiles()`);
    const cond = normExpr(str(s["if"]) ?? "");
    if (!cond.startsWith(SAVE_GUARD) || !onlyMoreConditions(cond.slice(SAVE_GUARD.length))) {
      p.push(`${where}: a cache save must run only on a push to the default branch, never on pull_request (if: must start with ${SAVE_GUARD}, then only && conditions)`);
    }
  }
  return p;
}

// ---------------------------------------------------------------- the rack workflow

/** Every 2.2 rule the reusable rack workflow breaks ([] = compliant). */
export function rackWorkflowProblems(text: string): string[] {
  let doc: Yaml;
  try { doc = parseYaml(text); } catch (e) { return [`not parsed (refused): ${(e as Error).message}`]; }
  if (!isMap(doc)) return ["not a workflow (top level is not a mapping)"];
  const p: string[] = [];

  // Triggers.
  const on = doc["on"];
  const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on.map((x) => String(x)) : Object.keys(isMap(on) ? on : {});
  for (const t of triggers) {
    if (t === "pull_request_target" || t === "workflow_run") p.push(`trigger ${t} is forbidden (PR code with secrets / another workflow's context)`);
    else if (t !== "workflow_call") p.push(`trigger ${t}: a rack workflow is only called (on: workflow_call)`);
  }
  if (!triggers.includes("workflow_call")) p.push("not a reusable workflow (no on: workflow_call)");
  const call = isMap(on) ? on["workflow_call"] : undefined;
  if (isMap(call)) {
    if ("secrets" in call) p.push("workflow_call declares secrets: a rack workflow takes none");
    for (const [name] of entries(call["inputs"])) if (CRED_NAME.test(name)) p.push(`input ${name} looks like a credential: a rack workflow takes none`);
  }

  // Workflow-level permissions and env.
  if (!("permissions" in doc)) p.push("no top-level permissions (must be permissions: {})");
  else if (!isMap(doc["permissions"]) || Object.keys(doc["permissions"]).length !== 0) p.push("top-level permissions must be exactly {}");
  if (entries(doc["env"]).some(([k]) => k === "COMPOSER_AUTH")) p.push("COMPOSER_AUTH at workflow level (only on the composer install step)");
  if (doc["defaults"] !== undefined) p.push("workflow-level defaults: not allowed (they apply to every job unseen)");

  const jobs = entries(doc["jobs"]);
  if (jobs.length === 0) p.push("no jobs");
  const pickJobs = jobs.filter(([, j]) => isMap(j) && list(j["steps"]).some((s) => isMap(s) && (str(s["uses"]) ?? "").startsWith(`${PICK_ACTION}@`)));
  if (pickJobs.length !== 1) p.push(`expected exactly one pick job using ${PICK_ACTION}, found ${pickJobs.length}`);
  const pickName = pickJobs.length === 1 ? pickJobs[0]![0] : null;

  // Every context an expression names (an allowlist, case-insensitive): the
  // secrets context only in the pick step's secrets-json, the token only in
  // COMPOSER_AUTH, never vars or the whole github context.
  for (const [path, s] of scalars(doc, "")) {
    const where = path.replace(/^\./, "").replace(/#key$/, "");
    if (path.endsWith("#key")) {
      if (s.includes("${{")) p.push(`${where}: an expression in a key`);
      continue;
    }
    const secretsOk = pickName !== null && path.startsWith(`.jobs.${pickName}.steps[`) && /\]\.with\.secrets-json$/.test(path) && s.trim() === "${{ toJSON(secrets) }}";
    const tokenOk = /\.env\.COMPOSER_AUTH$/.test(path);
    for (const e of expressionsIn(s, /\.if$/.test(path))) {
      for (const x of expressionProblems(e, { secretsOk, tokenOk })) {
        p.push(`${where}: ${x}${x.startsWith("references the secrets") ? " (only the pick step's secrets-json: ${{ toJSON(secrets) }} may)" : ""}`);
      }
    }
    if (/\bGITHUB_TOKEN\b/i.test(s) && !tokenOk) p.push(`${where}: names GITHUB_TOKEN (the token goes only into the composer install step's COMPOSER_AUTH)`);
  }

  for (const [name, job] of jobs) {
    if (!isMap(job)) { p.push(`job ${name}: not a mapping`); continue; }
    if (job["secrets"] !== undefined) p.push(`job ${name}: secrets: ${String(str(job["secrets"]) ?? "…")} (passes secrets on; never in a rack workflow)`);
    if (job["uses"] !== undefined) p.push(`job ${name}: job-level uses: calls another workflow (its jobs escape these checks)`);
    if (entries(job["env"]).some(([k]) => k === "COMPOSER_AUTH")) p.push(`job ${name}: COMPOSER_AUTH at job level (only on the composer install step)`);
    const isPick = name === pickName;
    const perms = job["permissions"];

    if (isPick) {
      if (!(permsEqual(perms, { "id-token": "write" }) || permsEqual(perms, {}))) p.push(`job ${name} (pick): permissions must be exactly id-token: write (or {})`);
      const runsOn = list(job["runs-on"]).map((x) => String(x));
      if (runsOn.length === 0 || runsOn.some((l) => !/^(ubuntu|windows|macos)-[a-z0-9.-]+$/.test(l))) p.push(`job ${name} (pick): must run on a GitHub-hosted runner (ubuntu-*), got ${JSON.stringify(job["runs-on"])}`);
      if (list(job["steps"]).length !== 1) p.push(`job ${name} (pick): must have exactly one step, the pick-runner step`);
      for (const s of list(job["steps"])) {
        if (isMap(s) && (str(s["uses"]) ?? "").startsWith(`${PICK_ACTION}@`)) {
          if (str(s["uses"]) !== `${PICK_ACTION}@${PICK_SHA}`) p.push(`job ${name} (pick): pick-runner must be pinned to ${PICK_SHA} (the reviewed commit with the secrets guard)`);
          const w = isMap(s["with"]) ? s["with"] : {};
          if (str(w["secrets-json"])?.trim() !== "${{ toJSON(secrets) }}") p.push(`job ${name} (pick): secrets-json must be exactly \${{ toJSON(secrets) }}`);
        }
      }
    } else {
      // A rack job.
      if (isMap(perms) && "id-token" in perms) p.push(`job ${name}: id-token on a rack job (no OIDC on the rack, THREAT-MODEL rule 3)`);
      if (!permsEqual(perms, { contents: "read" })) p.push(`job ${name}: permissions must be exactly contents: read`);
      const needs = list(job["needs"]).map((x) => String(x));
      if (pickName === null || !needs.includes(pickName)) p.push(`job ${name}: must need the pick job (a plain needs:, so a failed secrets guard stops it)`);
      const runsOn = str(job["runs-on"]);
      if (pickName !== null && normExpr(runsOn ?? "") !== `fromJSON(needs.${pickName}.outputs.runner)`) p.push(`job ${name}: runs-on must be \${{ fromJSON(needs.${pickName}.outputs.runner) }}`);
      const cond = str(job["if"]);
      if (cond === null) p.push(`job ${name}: no job-level if: (the event guard: same-repo pull_request or push only)`);
      else {
        const e = normExpr(cond);
        if (/\b(always|cancelled|failure|success)\s*\(/.test(e)) p.push(`job ${name}: if: uses a status function (always()/!cancelled()/…): a failed pick must stop the rack job`);
        if (e !== EVENT_GUARD) p.push(`job ${name}: if: must be exactly the event guard: ${EVENT_GUARD}`);
      }
      if (job["container"] !== undefined || job["services"] !== undefined) p.push(`job ${name}: container:/services: need Docker, not supported on the rack`);
      if (job["continue-on-error"] !== undefined) p.push(`job ${name}: continue-on-error hides a failed rack job`);
      if (job["defaults"] !== undefined) p.push(`job ${name}: job-level defaults: not allowed (they change every step unseen)`);
      const minutes = str(job["timeout-minutes"]);
      if (minutes === null || !/^[1-9]\d*$/.test(minutes) || Number(minutes) > MAX_RACK_MINUTES) p.push(`job ${name}: timeout-minutes must be a literal 1-${MAX_RACK_MINUTES} (a rack job holds a team machine)`);
    }

    // The composer install step's COMPOSER_CACHE_DIR: the one path a cache
    // step in this job may restore or save. Ids of the job's restore steps.
    const jobSteps = list(job["steps"]);
    const composerStep = jobSteps.find((s) => isMap(s) && /\bcomposer\s+install\b/.test(str(s["run"]) ?? ""));
    const cacheDir = isMap(composerStep) && isMap(composerStep["env"]) ? str(composerStep["env"]["COMPOSER_CACHE_DIR"]) : null;
    const restoreIds = new Set(jobSteps.filter((s) => isMap(s) && /^actions\/cache\/restore@/.test(str(s["uses"]) ?? "")).map((s) => str((s as YMap)["id"])).filter((x): x is string => x !== null));

    // Steps of every job.
    jobSteps.forEach((s, i) => {
      const where = `job ${name} step ${i + 1}`;
      if (!isMap(s)) { p.push(`${where}: not a mapping`); return; }
      const uses = str(s["uses"]);
      if (uses !== null && CACHE_ACTION.test(normalizeActionName(uses))) p.push(...cacheStepProblems(s, uses, where, cacheDir, restoreIds));
      // A rack job uses only the allowlisted actions, written exactly.
      if (uses !== null && !isPick && !uses.startsWith("./")) {
        const at = uses.lastIndexOf("@");
        const written = at < 0 ? uses : uses.slice(0, at);
        if (!RACK_JOB_ACTIONS.has(written)) p.push(`${where}: uses ${written}: a rack job may use only ${[...RACK_JOB_ACTIONS].join(", ")}, written exactly`);
      }
      if (uses !== null) {
        p.push(...usesProblems(uses, where));
        if (/^actions\/checkout@/.test(uses)) {
          const w = isMap(s["with"]) ? s["with"] : {};
          if (str(w["persist-credentials"]) !== "false") p.push(`${where}: actions/checkout without persist-credentials: false`);
          if (w["token"] !== undefined || w["ssh-key"] !== undefined) p.push(`${where}: actions/checkout with its own token/ssh-key`);
        }
      }
      const run = str(s["run"]);
      if (run !== null) {
        if (run.includes("${{")) p.push(`${where}: expression inside a run: body (pass it through env:)`);
        if (/composer\s+config\s+(-g|--global)|github-oauth/.test(run)) p.push(`${where}: composer config -g / github-oauth in a run: body (writes the token under COMPOSER_HOME)`);
      }
      if (entries(s["env"]).some(([k]) => k === "COMPOSER_AUTH")) {
        if (run === null || !/\bcomposer\s+install\b/.test(run) || !/--prefer-dist\b/.test(run)) p.push(`${where}: COMPOSER_AUTH only on the composer install --prefer-dist step`);
        else if (run.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).some((l) => !/^\s*(read -ra [a-z_]+ <<< "\$[A-Z_]+"|composer install\b.*)$/.test(l))) {
          p.push(`${where}: the COMPOSER_AUTH step must run composer install only`);
        }
      }
    });
  }
  return p;
}

// ---------------------------------------------------------------- a calling workflow

/** The workflow ref callers use: the one the runner group is restricted to. */
const CALLER_WITH_ROOTS = new Set(["inputs", "matrix", "true", "false", "null"]);
export const RACK_WORKFLOW_REF ="Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@main";

/** Problems in a repo's workflow that calls rack-unit.yml ([] = compliant). */
export function callerProblems(text: string): string[] {
  let doc: Yaml;
  try { doc = parseYaml(text); } catch (e) { return [`not parsed (refused): ${(e as Error).message}`]; }
  if (!isMap(doc)) return ["not a workflow"];
  const p: string[] = [];
  const triggers = Object.keys(isMap(doc["on"]) ? doc["on"] : {}).concat(list(isMap(doc["on"]) ? null : doc["on"]).map(String));
  for (const t of triggers) if (t === "pull_request_target" || t === "workflow_run") p.push(`trigger ${t} is forbidden`);
  let rackCalls = 0, hosted = 0;
  for (const [name, job] of entries(doc["jobs"])) {
    if (!isMap(job)) continue;
    const uses = str(job["uses"]);
    if (uses !== null && /\/rack-unit\.ya?ml@/.test(uses)) {
      rackCalls++;
      if (uses !== RACK_WORKFLOW_REF) p.push(`job ${name}: calls ${uses}; use exactly ${RACK_WORKFLOW_REF} (the runner group's restricted ref)`);
      if (job["secrets"] !== undefined) p.push(`job ${name}: passes secrets to the rack workflow (secrets: ${String(str(job["secrets"]) ?? "…")}); pass none`);
      // with: values reach the rack job's env: only inputs/matrix expressions,
      // so no token, variable or secret rides along. Other keys (if:, name:)
      // get the rack workflow's allowlist.
      for (const [path, s] of scalars(job, `jobs.${name}`)) {
        if (path.endsWith("#key")) continue;
        const inWith = path.startsWith(`jobs.${name}.with.`);
        for (const e of expressionsIn(s, /\.if$/.test(path))) {
          for (const x of expressionProblems(e, inWith ? { roots: CALLER_WITH_ROOTS } : {})) p.push(`${path}: ${x}`);
        }
        if (/\bGITHUB_TOKEN\b/i.test(s)) p.push(`${path}: names GITHUB_TOKEN`);
      }
      const perms = job["permissions"];
      const ok = isMap(perms) && entries(perms).every(([k, v]) => (k === "contents" && v === "read") || (k === "id-token" && v === "write"));
      if (!ok) p.push(`job ${name}: permissions must be only contents: read and id-token: write`);
    } else if (uses === null) {
      const runsOn = list(job["runs-on"]).map(String);
      if (runsOn.length > 0 && runsOn.every((l) => /^(ubuntu|windows|macos)-[a-z0-9.-]+$/.test(l))) hosted++;
    }
  }
  if (rackCalls === 0) p.push("no job calls rack-unit.yml");
  if (hosted === 0) p.push("no hosted-only job (the required check must never be one that can run on the rack)");
  return p;
}

// ---------------------------------------------------------------- CLI

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const caller = args[0] === "--caller";
  const files = caller ? args.slice(1) : args;
  if (files.length === 0) {
    console.error("usage: node wp/workflows/check-rack-workflow.ts [--caller] <workflow.yml>...");
    process.exit(2);
  }
  let bad = 0;
  for (const f of files) {
    const problems = (caller ? callerProblems : rackWorkflowProblems)(readFileSync(f, "utf8"));
    if (problems.length === 0) console.log(`ok   ${f}`);
    else { bad++; for (const x of problems) console.log(`FAIL ${f}: ${x}`); }
  }
  process.exit(bad ? 1 : 0);
}
