/**
 * Checks a rack workflow (rack-unit.yml, rack-integration.yml or rack-e2e.yml,
 * docs/WP-TESTING.md 2.2) before it is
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
 *     pick-runner with `secrets-json: ${{ toJSON(secrets) }}` and labels
 *     exactly RACK_LABELS plus one flavor label from PROFILES. The flavor
 *     picks the profile: img-php = rack-unit.yml (rack or hosted fallback),
 *     img-wp = rack-integration.yml and img-wp-e2e = rack-e2e.yml (rack
 *     only: no hosted lane);
 *   - every rack job: a plain `needs:` on pick, runs-on from pick's output,
 *     the profile's exact event guard as its job-level `if:` (so no
 *     always(), !cancelled(), forks, pull_request_target), no job-level
 *     `uses:`, no `secrets:`, no `container:` / `services:`; no step-level
 *     `continue-on-error` or `shell:` (either could let a failed step pass);
 *   - expressions name only allowlisted contexts, case-insensitively: no
 *     `secrets` anywhere but that one input, no `vars`, no whole `github`
 *     (`toJSON(github)`, `github[…]`), `github.token` only in COMPOSER_AUTH;
 *     no `secrets: inherit`; no env variable named like a credential at any
 *     level (only COMPOSER_AUTH); no npm.pkg.github.com, _authToken,
 *     NPM_TOKEN or NODE_AUTH_TOKEN anywhere;
 *   - pick-runner pinned to exactly PICK_SHA, the pick job one step only;
 *     the rack job a literal timeout of at most 60 minutes, no job defaults;
 *   - a rack job uses only its profile's actions (RACK_JOB_ACTIONS:
 *     checkout, setup-php, cache restore and save; img-wp the same without
 *     setup-php; img-wp-e2e only checkout and upload-artifact), written
 *     exactly; cache actions are recognised on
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
 *     conditions, so a pull_request job never saves;
 *   - img-wp only (WP-TESTING 2.5): exactly one step runs wp-test-setup, with
 *     no step if:, its body starting `set -euo pipefail`, never `set +e`,
 *     `|| true`, `|| :` or a trap; wp-test-setup only as
 *     `eval "$(wp-test-setup …)"` (or a `command -v` check), then the
 *     exported WP_TESTS_DIR checked, then the test command, in that step;
 *     and the whole body exactly WP_SETUP_BODY (the line rules give the
 *     clearer message; the pinned body is what makes them airtight);
 *   - img-wp-e2e only (WP-TESTING 2.5): the same rules for wp-e2e-setup
 *     (SDRR_WP_E2E_URL checked after the eval, the Cypress line last), the
 *     whole body exactly E2E_BODY (which unsets every credential-named
 *     variable before the toolkit and Cypress and refuses a token in
 *     cypress.config.js); exactly one step names yarn, npm, npx or pnpm, its
 *     body exactly JS_INSTALL_BODY (public registry only, frozen lockfile, no
 *     install scripts); the input check (id: check, no if:) exactly
 *     CHECK_BODY and before any step using inputs.working-directory; the
 *     strategy exactly E2E_STRATEGY; exactly one artifact upload, the last
 *     step, its uses:, if: and with: exactly E2E_UPLOAD.
 *
 * For a calling workflow (`callerProblems`): a job that calls rack-unit.yml,
 * rack-integration.yml or rack-e2e.yml
 * passes no `secrets:` (above all not `inherit`), no token, variable or
 * secret in `with:` (only inputs/matrix expressions), calls it from nf-workflows
 * at `@main` (the ref the runner group is restricted to), and grants only
 * contents: read and id-token: write; a rack-e2e.yml call's literal matrix
 * is 1-MAX_E2E_ROWS rows of baked-looking wpVersion, php and theme; and at
 * least one job runs on a hosted runner without the rack, or calls
 * nf-workflows' hosted cypress.yml (the required check, WP-TESTING 2.1).
 *
 * No YAML dependency (the repo has none): `parseYaml` reads the block-style
 * subset GitHub workflows use and throws on anything else (anchors, aliases,
 * tags, multi-line flow, tabs, duplicate keys), so an unusual file is refused
 * rather than misread. All scalars stay strings.
 *
 * Tests: node --test wp/workflows/*.test.ts (part of npm test)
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

/** The labels every pick job asks for, before its one flavor label. */
export const RACK_LABELS = ["self-hosted", "sd-rack", "linux", "x64"];

/**
 * How a profile's one setup step must look (WP-TESTING 2.5): the image's
 * setup helper run only as `eval "$(<tool> …)"` (on failure its output ends
 * with `false`, so the eval fails), under set -euo pipefail, then the
 * exported checkVar checked, then the test line, all in that one step, and
 * the whole body exactly `body`. No (, ), |, ;, &, ` or redirection on the
 * eval line itself. Line checks alone can't prove the step fails closed
 * (`exit 0`, `shopt -u`, a `!` continuation, an `if false` block get past
 * them), so the whole body is pinned too.
 */
type SetupRule = {
  /** The image's helper: wp-test-setup (img-wp) or wp-e2e-setup (img-wp-e2e). */
  tool: string;
  /** A variable the helper exports, checked (with exit 1) right after the eval. */
  checkVar: string;
  /** The one test command line, after the eval and its check. */
  testLine: string;
  /** The reviewed body, one entry per code line (trimmed; blank and comment lines dropped). */
  body: readonly string[];
  bodyName: string;
};
/** A step whose whole body is pinned: exactly one step's run: matches `match`, and its body is `body`. */
type PinnedStep = { what: string; match: RegExp; body: readonly string[]; bodyName: string };
/** What a rack workflow's flavor changes about its rack jobs. */
type Profile = {
  /** Which template this is, for messages. */
  workflow: string;
  /** The job-level if: of every rack job, given the pick job's name. */
  jobIf: (pick: string) => string;
  /** Rack only: no hosted lane, so the job also needs pick's source to be 'rack'. */
  rackOnly: boolean;
  /** The actions a rack job may use, written exactly. */
  actions: Set<string>;
  /** The setup + tests step, if the flavor has one. */
  setup: SetupRule | null;
  /** Other steps whose bodies are pinned. */
  pinned: readonly PinnedStep[];
  /** Rules for the rack job that only this flavor has. */
  jobRules: ((name: string, job: YMap) => string[]) | null;
};

/**
 * The reviewed body of rack-integration.yml's WordPress step, one entry per
 * code line (trimmed; blank and comment lines dropped). The step must be
 * exactly this, so none of its fail-closed checks can be dropped, weakened
 * or skipped. Changing the step means changing this in the same reviewed PR,
 * like PICK_SHA.
 */
export const WP_SETUP_BODY: readonly string[] = [
  "set -euo pipefail",
  "[ -r /opt/wp/versions ] || { echo \"::error::/opt/wp/versions missing: not the wp flavor\"; exit 1; }",
  "awk -v w=\"$WP_WANT\" '$1 == w || $2 == w { found = 1 } END { exit !found }' /opt/wp/versions || { echo \"::error::WordPress $WP_WANT is not baked into this image (it has: $(awk '{printf \"%s (%s) \", $2, $1}' /opt/wp/versions))\"; exit 1; }",
  "command -v wp-test-setup >/dev/null || { echo \"::error::wp-test-setup missing: not the wp flavor\"; exit 1; }",
  "args=(\"$WP_WANT\")",
  "if [ \"$WP_MULTISITE_ON\" = true ]; then args+=(--multisite); fi",
  "unset WP_VERSION WP_TESTS_DIR WP_CORE_DIR SDRR_WP_DB_SOCKET WP_MULTISITE WP_TESTS_SKIP_INSTALL",
  "eval \"$(wp-test-setup \"${args[@]}\")\"",
  "[ -n \"${WP_VERSION:-}\" ] || { echo \"::error::no WP_VERSION exported: the WordPress setup failed\"; exit 1; }",
  "[ -f \"${WP_TESTS_DIR:-/nonexistent}/includes/bootstrap.php\" ] || { echo \"::error::WP_TESTS_DIR has no includes/bootstrap.php\"; exit 1; }",
  "[ -f \"${WP_CORE_DIR:-/nonexistent}/wp-includes/version.php\" ] || { echo \"::error::WP_CORE_DIR has no wp-includes/version.php\"; exit 1; }",
  "[ -S \"${SDRR_WP_DB_SOCKET:-/nonexistent}\" ] || { echo \"::error::no database socket at '${SDRR_WP_DB_SOCKET:-}'\"; exit 1; }",
  "if [ \"$WP_MULTISITE_ON\" = true ]; then",
  "[ \"${WP_MULTISITE:-}\" = 1 ] || { echo \"::error::multisite asked for, but WP_MULTISITE is not 1\"; exit 1; }",
  "else",
  "[ -z \"${WP_MULTISITE:-}\" ] || { echo \"::error::single site asked for, but WP_MULTISITE is set\"; exit 1; }",
  "fi",
  "echo \"WordPress $WP_VERSION (asked for $WP_WANT), multisite $WP_MULTISITE_ON\"",
  "bash -c \"$TEST_COMMAND\"",
];

/**
 * The reviewed body of rack-e2e.yml's JS install step (WP-TESTING 2.5): no
 * repo .npmrc/.yarnrc, the private toolkit dependency dropped from
 * package.json (the image has the snapshot), every lockfile `resolved` on the
 * public npm registry (the toolkit's own yarn.lock entry, which nothing asks
 * for any more, skipped), and a frozen install with no install scripts.
 * Pinned like WP_SETUP_BODY.
 */
export const JS_INSTALL_BODY: readonly string[] = [
  "set -euo pipefail",
  "[ -f package.json ] || { echo \"::error::install-js is on, but there is no package.json\"; exit 1; }",
  "d=\"$PWD\"",
  "while :; do",
  "for f in .npmrc .yarnrc .yarnrc.yml; do",
  "[ ! -e \"$d/$f\" ] || { echo \"::error::$d/$f in the repo: the rack installs only from the public registry, with the image's settings\"; exit 1; }",
  "done",
  "if [ \"$d\" = \"${GITHUB_WORKSPACE:-$PWD}\" ] || [ \"$d\" = / ]; then break; fi",
  "d=\"$(dirname \"$d\")\"",
  "done",
  "node -e 'const fs = require(\"fs\"); const p = JSON.parse(fs.readFileSync(\"package.json\", \"utf8\")); for (const k of [\"dependencies\", \"devDependencies\", \"optionalDependencies\"]) if (p[k]) delete p[k][\"@ninja-forms/e2e-testing-toolkit\"]; fs.writeFileSync(\"package.json\", JSON.stringify(p, null, 2) + \"\\n\");'",
  "if [ -f yarn.lock ]; then",
  "if grep -q $'\\r' yarn.lock; then echo \"::error::yarn.lock has CR line endings: refusing to read it\"; exit 1; fi",
  "awk '/^[^ #]/ { n = split($0, h, \", \"); t = 1; for (i = 1; i <= n; i++) if (h[i] !~ /^\"?@ninja-forms\\/e2e-testing-toolkit@/) t = 0 } /^$/ { t = 0 } !t && /^  resolved / && $2 !~ /^\"https:\\/\\/registry\\.(yarnpkg\\.com|npmjs\\.org)\\// { print NR \": \" $0; bad = 1 } END { exit bad }' yarn.lock || { echo \"::error::yarn.lock resolves the packages above outside the public npm registry (the rack has no token for them)\"; exit 1; }",
  "yarn install --frozen-lockfile --ignore-scripts --non-interactive --no-progress",
  "elif [ -f package-lock.json ]; then",
  "node -e 'const l = JSON.parse(require(\"fs\").readFileSync(\"package-lock.json\", \"utf8\")); if (!(l.lockfileVersion >= 2)) { console.log(\"::error::package-lock.json lockfileVersion \" + l.lockfileVersion + \": only version 2 or 3 is read\"); process.exit(1); } const bad = Object.entries(l.packages || {}).filter(([, v]) => v.resolved && !/^https:\\/\\/registry\\.npmjs\\.org\\//.test(v.resolved)); for (const [k, v] of bad) console.log(k + \" \" + v.resolved); process.exit(bad.length ? 1 : 0);' || { echo \"::error::package-lock.json resolves the packages above outside the public npm registry (the rack has no token for them)\"; exit 1; }",
  "npm ci --ignore-scripts --no-audit --no-fund",
  "else",
  "echo \"::error::no yarn.lock or package-lock.json: the rack installs JS dependencies only from a lockfile\"; exit 1",
  "fi",
];

/**
 * The reviewed body of rack-e2e.yml's E2E step (WP-TESTING 2.5): the baked
 * site via `eval "$(wp-e2e-setup …)"` (with the image's pinned Ninja Forms
 * core unless the repo under test is core, then the allowlisted
 * extra-plugins) and its exports checked, the checkout as the plugin (never
 * a second copy of a slug), the baked test data generated, every variable named like a
 * credential (CRED_NAME's words, any case) unset before the toolkit and Cypress, the
 * toolkit's config refused if it holds a token or points anywhere but the
 * job's site, the toolkit's packages linked in, and the baked Cypress run
 * (with exclude-spec, the toolkit's own excludes plus that one glob).
 * Pinned like WP_SETUP_BODY.
 */
export const E2E_BODY: readonly string[] = [
  "set -euo pipefail",
  "shopt -s nullglob",
  "command -v wp-e2e-setup >/dev/null || { echo \"::error::wp-e2e-setup missing: not the wp-e2e flavor\"; exit 1; }",
  "[ -x \"${SDRR_WP_E2E_TOOLKIT:-/nonexistent}/node_modules/.bin/cypress\" ] || { echo \"::error::no E2E toolkit with Cypress in the image: not the wp-e2e flavor\"; exit 1; }",
  "[ -d \"${SDRR_WP_E2E_DATA:-/nonexistent}\" ] || { echo \"::error::no E2E test data in the image: not the wp-e2e flavor\"; exit 1; }",
  "for v in $(compgen -e); do",
  "if [[ \"${v,,}\" =~ token|secret|passw|key|auth|credential|(^|_)pat(_|$) ]]; then unset \"$v\"; fi",
  "done",
  "unset WP_CORE_DIR SDRR_WP_DB_SOCKET WP_VERSION SDRR_WP_E2E_URL SDRR_WP_PLUGINS_DIR WP_CLI_CONFIG_PATH SDRR_WP_CLI_PREFIX",
  "args=(\"$WP_WANT\" \"$PHP_VERSION\" --theme \"$THEME\")",
  "if [ \"$PLUGIN_SLUG\" != ninja-forms ]; then args+=(--plugin ninja-forms); fi",
  "read -ra extra <<< \"$EXTRA_PLUGINS\"",
  "for p in \"${extra[@]}\"; do args+=(--plugin \"$p\"); done",
  "eval \"$(wp-e2e-setup \"${args[@]}\")\"",
  "[ -n \"${WP_VERSION:-}\" ] || { echo \"::error::no WP_VERSION exported: the WordPress setup failed\"; exit 1; }",
  "[ \"${SDRR_WP_E2E_URL:-}\" = \"http://127.0.0.1:8888\" ] || { echo \"::error::the site is not at http://127.0.0.1:8888 (got '${SDRR_WP_E2E_URL:-}')\"; exit 1; }",
  "[ -f \"${WP_CORE_DIR:-/nonexistent}/wp-config.php\" ] || { echo \"::error::WP_CORE_DIR has no wp-config.php\"; exit 1; }",
  "[ -d \"${SDRR_WP_PLUGINS_DIR:-/nonexistent}\" ] || { echo \"::error::no plugins directory at '${SDRR_WP_PLUGINS_DIR:-}'\"; exit 1; }",
  "[ -f \"${WP_CLI_CONFIG_PATH:-/nonexistent}\" ] || { echo \"::error::no wp-cli.yml at '${WP_CLI_CONFIG_PATH:-}'\"; exit 1; }",
  "echo \"WordPress $WP_VERSION (asked for $WP_WANT) on PHP $PHP_VERSION at $SDRR_WP_E2E_URL\"",
  "[ ! -e \"$SDRR_WP_PLUGINS_DIR$PLUGIN_SLUG\" ] || { echo \"::error::the site already has a plugin named $PLUGIN_SLUG\"; exit 1; }",
  "ln -s \"$PWD\" \"$SDRR_WP_PLUGINS_DIR$PLUGIN_SLUG\"",
  "wp plugin activate \"$PLUGIN_SLUG\"",
  "collection=\"$TEST_DATA\"",
  "if [ \"$collection\" = auto ]; then",
  "collection=\"${PLUGIN_SLUG#ninja-forms-}\"",
  "[ -d \"$SDRR_WP_E2E_DATA/$collection\" ] || collection=ninja-forms",
  "fi",
  "if [ \"$collection\" != none ]; then",
  "[ -d \"$SDRR_WP_E2E_DATA/$collection\" ] || { echo \"::error::no test data collection '$collection' in the image\"; exit 1; }",
  "mkdir -p \"${SDRR_WP_PLUGINS_DIR}nf-e2e-data-generator/src/Config\"",
  "cp \"$SDRR_WP_E2E_TOOLKIT/templates/nf-e2e-data-generator.php\" \"${SDRR_WP_PLUGINS_DIR}nf-e2e-data-generator/\"",
  "cp -R \"$SDRR_WP_E2E_DATA/.\" \"${SDRR_WP_PLUGINS_DIR}nf-e2e-data-generator/src/Config/\"",
  "wp plugin activate nf-e2e-data-generator",
  "wp nf-e2e generate \"$collection\"",
  "fi",
  "wp rewrite flush",
  "node \"$SDRR_WP_E2E_TOOLKIT/bin/cli.js\" setup --non-interactive --skip-wp-env --external-url \"$SDRR_WP_E2E_URL\" --wp-user admin --wp-password password --wp-cli-prefix \"env -C $WP_CORE_DIR \" --plugins-path \"$SDRR_WP_PLUGINS_DIR\"",
  "if grep -niE \"token[^:]*: *[\\`'\\\"][^\\`'\\\"]\" cypress.config.js | cut -d: -f1; then echo \"::error::cypress.config.js holds a token value (on the lines above): refusing to run\"; exit 1; fi",
  "grep -qF \"baseUrl: '$SDRR_WP_E2E_URL'\" cypress.config.js || { echo \"::error::cypress.config.js does not point at $SDRR_WP_E2E_URL\"; exit 1; }",
  "grep -qF \"precli: 'env -C $WP_CORE_DIR '\" cypress.config.js || { echo \"::error::cypress.config.js does not run wp-cli in the job's site\"; exit 1; }",
  "mkdir -p node_modules",
  "for p in \"$SDRR_WP_E2E_TOOLKIT\"/node_modules/* \"$SDRR_WP_E2E_TOOLKIT\"/node_modules/@*/*; do",
  "n=\"${p#\"$SDRR_WP_E2E_TOOLKIT/node_modules/\"}\"",
  "if [ ! -e \"node_modules/$n\" ]; then mkdir -p \"node_modules/$(dirname \"$n\")\"; ln -s \"$p\" \"node_modules/$n\"; fi",
  "done",
  "[ \"$(node -p 'require(\"cypress/package.json\").version')\" = \"$(node -p 'require(process.env.SDRR_WP_E2E_TOOLKIT + \"/node_modules/cypress/package.json\").version')\" ] || { echo \"::error::the repo's own cypress package is not the image's version (the baked binary is the only one)\"; exit 1; }",
  "config=video=false,screenshotOnRunFailure=true",
  "if [ -n \"$EXCLUDE_SPEC\" ]; then config=\"{\\\"video\\\":false,\\\"screenshotOnRunFailure\\\":true,\\\"excludeSpecPattern\\\":[\\\"cypress/**/util-*.js\\\",\\\"cypress/**/*-config.js\\\",\\\"cypress/support/**\\\",\\\"$EXCLUDE_SPEC\\\"]}\"; fi",
  // Electron only: no cross-document view transitions (its Chromium 130
  // crashes the renderer on WordPress 7's wp-admin navigations; SANDBOX.md).
  "unset ELECTRON_EXTRA_LAUNCH_ARGS",
  "if [ \"$BROWSER\" = electron ]; then export ELECTRON_EXTRA_LAUNCH_ARGS=--disable-blink-features=ViewTransitionOnNavigation; fi",
  "CYPRESS_pluginSlug=\"$PLUGIN_SLUG\" \"$SDRR_WP_E2E_TOOLKIT/node_modules/.bin/cypress\" run --browser \"$BROWSER\" --spec \"$SPEC\" --config \"$config\"",
];

/**
 * The reviewed body of rack-e2e.yml's Check inputs step (id: check): every
 * input and matrix value that later becomes a path, a command word or a
 * wp-e2e-setup argument is validated here, against what the image bakes,
 * before any step uses it (the upload's if: depends on this step), and
 * extra-plugins against the lane's allowlist (E2E_EXTRA_PLUGINS). Pinned
 * like WP_SETUP_BODY.
 */
export const CHECK_BODY: readonly string[] = [
  "[[ \"$JOB_TOTAL\" =~ ^[0-9]+$ ]] && [ \"$JOB_TOTAL\" -le 10 ] || { echo \"::error::at most 10 matrix rows (got $JOB_TOTAL)\"; exit 1; }",
  "php=\"$PHP_WANT\"",
  "if [[ \"$php\" =~ ^[0-9]$ ]]; then php=\"$php.0\"; fi",
  "[[ \"$php\" =~ ^8\\.[0-9]$ ]] || { echo \"::error::bad PHP version '$PHP_WANT' (want 8.X)\"; exit 1; }",
  "[[ \"$WP_WANT\" =~ ^(current|latest|previous|minimum|[0-9]+\\.[0-9]+(\\.[0-9]+)?|WordPress/WordPress#[0-9]+\\.[0-9]+(\\.[0-9]+)?)$ ]] || { echo \"::error::bad wpVersion '$WP_WANT' (want current, latest, previous, minimum, X.Y[.Z] or WordPress/WordPress#X.Y[.Z])\"; exit 1; }",
  "case \"$THEME\" in",
  "twentytwentythree|twentytwentyfour|twentytwentyfive) ;;",
  "*) echo \"::error::theme '$THEME' is not one every baked WordPress bundles (twentytwentythree, twentytwentyfour, twentytwentyfive)\"; exit 1 ;;",
  "esac",
  "[[ \"$PLUGIN_SLUG\" =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || { echo \"::error::plugin-slug '$PLUGIN_SLUG' must be a-z, 0-9 and -\"; exit 1; }",
  "case \"$WORKDIR\" in",
  "/*|..|../*|*/..|*/../*) echo \"::error::working-directory must be relative, without ..\"; exit 1 ;;",
  "esac",
  "[[ \"$WORKDIR\" =~ ^[A-Za-z0-9._/-]+$ ]] || { echo \"::error::working-directory has unexpected characters\"; exit 1; }",
  "[ -d \"$WORKDIR\" ] || { echo \"::error::no directory $WORKDIR\"; exit 1; }",
  "case \"$SPEC\" in",
  "/*|..|../*|*/..|*/../*) echo \"::error::spec must be relative, without ..\"; exit 1 ;;",
  "esac",
  "[[ \"$SPEC\" =~ ^[A-Za-z0-9._/*{},-]+$ ]] || { echo \"::error::spec has unexpected characters\"; exit 1; }",
  "case \"$EXCLUDE_SPEC\" in",
  "/*|..|../*|*/..|*/../*) echo \"::error::exclude-spec must be relative, without ..\"; exit 1 ;;",
  "esac",
  "[[ \"$EXCLUDE_SPEC\" =~ ^[A-Za-z0-9._/*{},-]*$ ]] || { echo \"::error::exclude-spec has unexpected characters (one glob: A-Z a-z 0-9 . _ / * { } , -)\"; exit 1; }",
  "[[ \"$EXTRA_PLUGINS\" =~ ^([a-z0-9-]+(\\ [a-z0-9-]+)*)?$ ]] || { echo \"::error::extra-plugins must be plugin names separated by single spaces\"; exit 1; }",
  "read -ra extra <<< \"$EXTRA_PLUGINS\"",
  "for p in \"${extra[@]}\"; do",
  "case \"$p\" in",
  "mailpoet) ;;",
  "*) echo \"::error::extra-plugins: '$p' is not a plugin this lane installs (allowed: mailpoet)\"; exit 1 ;;",
  "esac",
  "[ \"$p\" != \"$PLUGIN_SLUG\" ] || { echo \"::error::extra-plugins names the plugin under test ($p)\"; exit 1; }",
  "done",
  "[ \"$(printf '%s\\n' \"${extra[@]}\" | sort | uniq -d)\" = \"\" ] || { echo \"::error::extra-plugins names a plugin twice\"; exit 1; }",
  "[[ \"$BROWSER\" =~ ^(chrome-for-testing|electron)$ ]] || { echo \"::error::browser must be chrome-for-testing or electron, got '$BROWSER'\"; exit 1; }",
  "[[ \"$TEST_DATA\" =~ ^(auto|none|[a-z0-9][a-z0-9-]{0,63})$ ]] || { echo \"::error::test-data must be auto, none or a collection name\"; exit 1; }",
  "[ -r /opt/php/versions ] || { echo \"::error::/opt/php/versions missing: not the wp-e2e flavor\"; exit 1; }",
  "grep -qxF \"$php\" /opt/php/versions || { echo \"::error::PHP $php is not in this image: $(tr '\\n' ' ' < /opt/php/versions)\"; exit 1; }",
  "[ -r /opt/wp/versions ] || { echo \"::error::/opt/wp/versions missing: not the wp-e2e flavor\"; exit 1; }",
  "wp=\"${WP_WANT#WordPress/WordPress#}\"",
  "if [ \"$wp\" = current ]; then wp=latest; fi",
  "awk -v w=\"$wp\" '$1 == w || $2 == w { found = 1 } END { exit !found }' /opt/wp/versions || { echo \"::error::WordPress $WP_WANT is not baked into this image (it has: $(awk '{printf \"%s (%s) \", $2, $1}' /opt/wp/versions))\"; exit 1; }",
  "echo \"php=$php\" >> \"$GITHUB_OUTPUT\"",
  "echo \"artifact=cypress-php$php-wp${wp//[^A-Za-z0-9.-]/-}-$THEME-$BROWSER\" >> \"$GITHUB_OUTPUT\"",
];

/**
 * The baked plugins a rack-e2e.yml caller may ask for with extra-plugins
 * (CHECK_BODY's allowlist; each must be pinned in images/wp-e2e/plugins.txt,
 * which rack-e2e.test.ts checks). ninja-forms is not in it: the lane always
 * installs core itself.
 */
export const E2E_EXTRA_PLUGINS: readonly string[] = ["mailpoet"];
/** The toolkit's own excludeSpecPattern (wp/e2e/toolkit/config/cypress.config.js), kept when exclude-spec is set. */
export const TOOLKIT_EXCLUDES: readonly string[] = ["cypress/**/util-*.js", "cypress/**/*-config.js", "cypress/support/**"];

/** The one artifact upload a rack E2E job has: this action, this if:, this with:, nothing else. */
export const E2E_UPLOAD = {
  uses: "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
  if: "always() && steps.check.outcome == 'success'",
  with: {
    name: "${{ steps.check.outputs.artifact }}",
    path: "${{ inputs.working-directory }}/cypress/screenshots\n${{ inputs.working-directory }}/cypress/videos\n/tmp/sdrr-wp/server.log\n/tmp/sdrr-wp/core/wp-content/debug.log\n",
    "if-no-files-found": "ignore",
    "retention-days": "7",
  } as Record<string, string>,
};
/** A rack E2E job's strategy: one job per row of the caller's matrix, at most 5 at once (default 3, as the golden matrix). */
export const E2E_STRATEGY: Record<string, Yaml> = {
  "fail-fast": "false",
  "max-parallel": "${{ (inputs.max-parallel >= 1 && inputs.max-parallel <= 5) && inputs.max-parallel || 3 }}",
  matrix: { include: "${{ fromJSON(inputs.matrix) }}" },
};

const sameYaml = (a: Yaml | undefined, b: Yaml): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Rules only img-wp-e2e rack jobs have: the fixed strategy and the one pinned artifact upload. */
function e2eJobProblems(name: string, job: YMap): string[] {
  const p: string[] = [];
  if (!sameYaml(job["strategy"], E2E_STRATEGY)) p.push(`job ${name}: strategy must be exactly E2E_STRATEGY (fail-fast false, max-parallel 1-5 else 3, matrix.include from inputs.matrix)`);
  const steps = list(job["steps"]);
  // The input check: id check, always runs, before anything uses an input as a path.
  const checkAt = steps.findIndex((s) => isMap(s) && str(s["id"]) === "check");
  if (checkAt < 0) p.push(`job ${name}: no step with id: check (the Check inputs step, CHECK_BODY)`);
  else {
    const c = steps[checkAt] as YMap;
    if (c["if"] !== undefined || c["working-directory"] !== undefined) p.push(`job ${name} step ${checkAt + 1}: the Check inputs step has no if: and no working-directory: (it must always run, from the repo root)`);
    steps.forEach((s, i) => {
      if (i < checkAt && JSON.stringify(s).includes("inputs.working-directory")) p.push(`job ${name} step ${i + 1}: uses inputs.working-directory before the Check inputs step validated it`);
    });
  }
  const uploads = steps.map((s, i) => [s, i] as const).filter(([s]) => isMap(s) && /^actions\/upload-artifact(\/|$)/.test(normalizeActionName(str(s["uses"]) ?? "")));
  if (uploads.length !== 1) p.push(`job ${name}: exactly one actions/upload-artifact step (found ${uploads.length})`);
  for (const [s, i] of uploads as Array<readonly [YMap, number]>) {
    const where = `job ${name} step ${i + 1}`;
    if (str(s["uses"]) !== E2E_UPLOAD.uses) p.push(`${where}: the upload must use exactly ${E2E_UPLOAD.uses}`);
    if (normExpr(str(s["if"]) ?? "") !== E2E_UPLOAD.if) p.push(`${where}: the upload's if: must be exactly ${E2E_UPLOAD.if} (never before the inputs were checked)`);
    if (!sameYaml(s["with"], E2E_UPLOAD.with)) p.push(`${where}: the upload's with: must be exactly E2E_UPLOAD (name, the screenshot, video and log paths, if-no-files-found, retention-days): nothing else leaves the job`);
    if (s["env"] !== undefined) p.push(`${where}: no env: on the upload step`);
    if (i !== steps.length - 1) p.push(`${where}: the upload must be the job's last step (after the E2E step)`);
  }
  return p;
}

/**
 * The flavors a rack workflow may ask pick-runner for. img-php: rack-unit.yml,
 * on the rack or its hosted fallback (setup-php). img-wp: rack-integration.yml,
 * on the rack only: its rack job also requires pick's source to be 'rack', so
 * a hosted pick skips it, and setup-php (hosted-only) isn't allowed.
 * img-wp-e2e: rack-e2e.yml, rack only too, with checkout and the pinned
 * artifact upload as its only actions (no caches).
 */
export const PROFILES: Record<string, Profile> = {
  "img-php": { workflow: "rack-unit.yml", jobIf: () => EVENT_GUARD, rackOnly: false, actions: RACK_JOB_ACTIONS, setup: null, pinned: [], jobRules: null },
  "img-wp": {
    workflow: "rack-integration.yml",
    jobIf: (pick) => `(${EVENT_GUARD}) && needs.${pick}.outputs.source == 'rack'`,
    rackOnly: true,
    actions: new Set([...RACK_JOB_ACTIONS].filter((a) => a !== "shivammathur/setup-php")),
    setup: { tool: "wp-test-setup", checkVar: "WP_TESTS_DIR", testLine: 'bash -c "$TEST_COMMAND"', body: WP_SETUP_BODY, bodyName: "WP_SETUP_BODY" },
    pinned: [],
    jobRules: null,
  },
  "img-wp-e2e": {
    workflow: "rack-e2e.yml",
    jobIf: (pick) => `(${EVENT_GUARD}) && needs.${pick}.outputs.source == 'rack'`,
    rackOnly: true,
    actions: new Set(["actions/checkout", "actions/upload-artifact"]),
    setup: { tool: "wp-e2e-setup", checkVar: "SDRR_WP_E2E_URL", testLine: E2E_BODY.at(-1)!, body: E2E_BODY, bodyName: "E2E_BODY" },
    pinned: [
      // Any step naming yarn, npm, npx or pnpm on a code line is this one (a bare `yarn` installs too).
      { what: "run yarn, npm, npx or pnpm (the JS install)", match: /(^|[\s;&|(])(yarn|npm|npx|pnpm)(\s|$)/m, body: JS_INSTALL_BODY, bodyName: "JS_INSTALL_BODY" },
      { what: "check the inputs", match: /echo "artifact=/, body: CHECK_BODY, bodyName: "CHECK_BODY" },
    ],
    jobRules: e2eJobProblems,
  },
};

const code = (run: string) => run.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Where a body first differs from its pin, or null. */
function bodyDiff(lines: string[], body: readonly string[]): number | null {
  if (lines.length === body.length && lines.every((l, j) => l === body[j])) return null;
  const j = lines.findIndex((l, k) => l !== body[k]);
  return (j < 0 ? lines.length : j) + 1;
}

/** Problems with the setup + tests step of a profile with a SetupRule ([] = fine). */
function setupProblems(jobName: string, steps: Yaml[], rule: SetupRule): string[] {
  const p: string[] = [];
  const t = rule.tool;
  const toolRe = new RegExp(reEsc(t));
  const evalRe = new RegExp(`^eval "\\$\\(${reEsc(t)} [^()|;&\`<>]*\\)"$`);
  const probeRe = new RegExp(`^command -v ${reEsc(t)} >/dev/null \\|\\| \\{ echo "[^"]*"; exit 1; \\}$`);
  const setupSteps = steps.map((s, i) => [s, i] as const).filter(([s]) => isMap(s) && toolRe.test(str(s["run"]) ?? ""));
  if (setupSteps.length !== 1) return [`job ${jobName}: exactly one step must run ${t} and the tests (found ${setupSteps.length})`];
  const [s, i] = setupSteps[0]! as [YMap, number];
  const where = `job ${jobName} step ${i + 1}`;
  const lines = code(str(s["run"])!);
  if (s["if"] !== undefined) p.push(`${where}: the ${t} step has an if: (it must always run)`);
  if (lines[0] !== "set -euo pipefail") p.push(`${where}: the ${t} step must start with set -euo pipefail`);
  if (/\bset\s+\+[a-z]*[eo]|\|\|\s*(true|:)(\s|;|$)|\btrap\b/m.test(lines.join("\n"))) p.push(`${where}: the ${t} step turns off or swallows failures (set +e/+o, || true, || :, trap)`);
  const evalAt = lines.findIndex((l) => evalRe.test(l));
  for (const l of lines) {
    if (toolRe.test(l) && !evalRe.test(l) && !probeRe.test(l)) p.push(`${where}: ${t} only as eval "$(${t} …)" (its output ends with false on failure), got: ${l.slice(0, 80)}`);
  }
  if (evalAt < 0) p.push(`${where}: no eval "$(${t} …)" line`);
  const checkAt = evalAt < 0 ? -1 : lines.findIndex((l, j) => j > evalAt && l.includes(rule.checkVar) && /exit 1/.test(l));
  const testAt = lines.findIndex((l) => l === rule.testLine);
  if (evalAt >= 0 && checkAt < 0) p.push(`${where}: after the eval, check the exported ${rule.checkVar} (and exit 1 without it)`);
  if (testAt < 0 || testAt < evalAt || testAt < checkAt) p.push(`${where}: the test command (${rule.testLine.length > 60 ? rule.testLine.slice(0, 57) + "..." : rule.testLine}) must run in this step, after ${t} and its checks`);
  const d = bodyDiff(lines, rule.body);
  if (d !== null) p.push(`${where}: the ${t} step must be exactly the reviewed body (${rule.bodyName}), first difference at code line ${d}`);
  return p;
}

/** Problems with a profile's other pinned steps ([] = fine). */
function pinnedProblems(jobName: string, steps: Yaml[], pins: readonly PinnedStep[]): string[] {
  const p: string[] = [];
  for (const pin of pins) {
    // Matched on the code lines (comments dropped), so a comment can't hide or fake a step.
    const hits = steps.map((s, i) => [s, i] as const).filter(([s]) => isMap(s) && pin.match.test(code(str(s["run"]) ?? "").join("\n")));
    if (hits.length !== 1) { p.push(`job ${jobName}: exactly one step may ${pin.what} (found ${hits.length})`); continue; }
    const [s, i] = hits[0]! as [YMap, number];
    const d = bodyDiff(code(str(s["run"])!), pin.body);
    if (d !== null) p.push(`job ${jobName} step ${i + 1}: the step that may ${pin.what} must be exactly the reviewed body (${pin.bodyName}), first difference at code line ${d}`);
  }
  return p;
}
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
/** A private npm registry, its auth config key, or the token variables npm and setup-node read. */
const PRIVATE_NPM = /npm\.pkg\.github\.com|_authToken|\bNPM_TOKEN\b|\bNODE_AUTH_TOKEN\b/i;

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

/** The profile a pick job's labels ask for, or null unless they are exactly RACK_LABELS + one PROFILES flavor. */
function pickProfile(job: Yaml): Profile | null {
  if (!isMap(job)) return null;
  const step = list(job["steps"]).find((s) => isMap(s) && (str(s["uses"]) ?? "").startsWith(`${PICK_ACTION}@`));
  const raw = isMap(step) && isMap(step["with"]) ? str(step["with"]["labels"]) : null;
  let labels: unknown;
  try { labels = JSON.parse(raw ?? ""); } catch { return null; }
  if (!Array.isArray(labels) || labels.length !== RACK_LABELS.length + 1) return null;
  if (!RACK_LABELS.every((l, i) => labels[i] === l)) return null;
  const flavor = labels[RACK_LABELS.length];
  return typeof flavor === "string" && Object.hasOwn(PROFILES, flavor) ? PROFILES[flavor]! : null;
}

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
  const profile = pickName === null ? null : pickProfile(pickJobs[0]![1]);

  // Every context an expression names (an allowlist, case-insensitive): the
  // secrets context only in the pick step's secrets-json, the token only in
  // COMPOSER_AUTH, never vars or the whole github context.
  for (const [path, s] of scalars(doc, "")) {
    const where = path.replace(/^\./, "").replace(/#key$/, "");
    // A private npm registry or its token, anywhere (keys included): the
    // rack installs public packages only (CACHING C5, rule 3).
    if (PRIVATE_NPM.test(s)) p.push(`${where}: names a private npm registry or its token (npm.pkg.github.com, _authToken, NPM_TOKEN, NODE_AUTH_TOKEN): the rack installs public packages only`);
    if (path.endsWith("#key")) {
      if (s.includes("${{")) p.push(`${where}: an expression in a key`);
      // An env variable named like a credential, at any level (only
      // COMPOSER_AUTH, on the composer install step, carries the job token).
      if (/\.env\.[^.]+#key$/.test(path) && s !== "COMPOSER_AUTH" && CRED_NAME.test(s)) p.push(`${where}: an env variable named like a credential (${s}): a rack workflow passes none`);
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
          if (profile === null) p.push(`job ${name} (pick): labels must be exactly ${JSON.stringify(RACK_LABELS)} plus one of ${Object.keys(PROFILES).join(", ")}`);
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
        const want = profile && pickName !== null ? profile.jobIf(pickName) : EVENT_GUARD;
        if (e !== want) p.push(`job ${name}: if: must be exactly the event guard${profile?.rackOnly ? " (rack only)" : ""}: ${want}`);
      }
      if (job["container"] !== undefined || job["services"] !== undefined) p.push(`job ${name}: container:/services: need Docker, not supported on the rack`);
      if (job["continue-on-error"] !== undefined) p.push(`job ${name}: continue-on-error hides a failed rack job`);
      if (job["defaults"] !== undefined) p.push(`job ${name}: job-level defaults: not allowed (they change every step unseen)`);
      const minutes = str(job["timeout-minutes"]);
      if (minutes === null || !/^[1-9]\d*$/.test(minutes) || Number(minutes) > MAX_RACK_MINUTES) p.push(`job ${name}: timeout-minutes must be a literal 1-${MAX_RACK_MINUTES} (a rack job holds a team machine)`);
      list(job["steps"]).forEach((s, i) => {
        if (!isMap(s)) return;
        if (s["continue-on-error"] !== undefined) p.push(`job ${name} step ${i + 1}: continue-on-error lets a failed step pass`);
        if (s["shell"] !== undefined) p.push(`job ${name} step ${i + 1}: shell: changes how failures stop a step (only the default bash -e)`);
      });
      if (profile?.setup) p.push(...setupProblems(name, list(job["steps"]), profile.setup));
      if (profile) p.push(...pinnedProblems(name, list(job["steps"]), profile.pinned));
      if (profile?.jobRules) p.push(...profile.jobRules(name, job));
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
        const allowed = profile?.actions ?? RACK_JOB_ACTIONS;
        if (!allowed.has(written)) p.push(`${where}: uses ${written}: a rack job may use only ${[...allowed].join(", ")}, written exactly${profile ? ` (${profile.workflow})` : ""}`);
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
export const RACK_WORKFLOW_REF = "Saturday-Drive/nf-workflows/.github/workflows/rack-unit.yml@main";
/** Every rack workflow a caller may call, each at nf-workflows @main: the refs the runner group is restricted to. */
export const RACK_WORKFLOW_REFS = [
  RACK_WORKFLOW_REF,
  "Saturday-Drive/nf-workflows/.github/workflows/rack-integration.yml@main",
  "Saturday-Drive/nf-workflows/.github/workflows/rack-e2e.yml@main",
];
/** nf-workflows' hosted E2E workflow (ubuntu-latest-m): a job calling it is the hosted E2E lane, the required check. */
const HOSTED_E2E = /^Saturday-Drive\/nf-workflows\/\.github\/workflows\/cypress\.yml@/;
/** The most matrix rows a rack-e2e.yml call may ask for (each holds an 8 GB machine; rack-e2e.yml refuses more too). */
export const MAX_E2E_ROWS = 10;

/** Problems with a literal matrix: input of a rack-e2e.yml call ([] = fine; an expression is left to the rack job's own checks). */
function e2eMatrixProblems(where: string, raw: string | null): string[] {
  if (raw === null) return [`${where}: rack-e2e.yml needs a matrix: input`];
  if (raw.includes("${{")) return [];
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { return [`${where}: matrix is not JSON`]; }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_E2E_ROWS) return [`${where}: matrix must be a JSON array of 1-${MAX_E2E_ROWS} rows`];
  const p: string[] = [];
  rows.forEach((r: unknown, i) => {
    if (typeof r !== "object" || r === null || Array.isArray(r)) { p.push(`${where}: row ${i + 1} is not an object`); return; }
    const row = r as Record<string, unknown>;
    if (!/^(current|latest|previous|minimum|\d+\.\d+(\.\d+)?|WordPress\/WordPress#\d+\.\d+(\.\d+)?)$/.test(String(row["wpVersion"] ?? ""))) p.push(`${where}: row ${i + 1} wpVersion ${JSON.stringify(row["wpVersion"])} is not current, latest, previous, minimum, x.y[.z] or WordPress/WordPress#x.y[.z]`);
    if (!/^8(\.\d)?$/.test(String(row["php"] ?? ""))) p.push(`${where}: row ${i + 1} php ${JSON.stringify(row["php"])} is not 8.x`);
    if (!/^twentytwenty(three|four|five)$/.test(String(row["theme"] ?? ""))) p.push(`${where}: row ${i + 1} theme ${JSON.stringify(row["theme"])} is not twentytwentythree, -four or -five`);
  });
  return p;
}

/** Problems in a repo's workflow that calls a rack workflow (rack-unit.yml, rack-integration.yml, rack-e2e.yml) ([] = compliant). */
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
    if (uses !== null && /\/rack-(unit|integration|e2e)\.ya?ml@/i.test(uses)) {
      rackCalls++;
      if (/\/rack-e2e\.ya?ml@/i.test(uses)) p.push(...e2eMatrixProblems(`jobs.${name}.with.matrix`, isMap(job["with"]) ? str(job["with"]["matrix"]) : null));
      if (!RACK_WORKFLOW_REFS.includes(uses)) p.push(`job ${name}: calls ${uses}; use exactly one of ${RACK_WORKFLOW_REFS.join(", ")} (the runner group's restricted refs)`);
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
    } else if (HOSTED_E2E.test(uses)) hosted++;
  }
  if (rackCalls === 0) p.push("no job calls rack-unit.yml, rack-integration.yml or rack-e2e.yml");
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
