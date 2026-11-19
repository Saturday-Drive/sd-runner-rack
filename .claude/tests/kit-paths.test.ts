/**
 * The Claude kit must point at files that exist.
 *
 * Why: CLAUDE.md, the skills, agents and commands tell a fresh session where
 * the code is. When the code moves (bench/ -> packages/, "later src/isolation"
 * -> packages/isolation) a stale path sends every future session to the wrong
 * place, and nothing else notices: check-docs.ts only checks [links](...).
 *
 * What counts as a repo path: a token inside `inline code` in CLAUDE.md or any
 * .claude/**\/*.md (agent worktrees excluded) whose first segment is a
 * top-level entry of this repo (bench/, packages/, docs/, setup.sh, ...), or
 * that starts with src/ (always a stale "later src/..." reference here: name
 * the package). Absolute paths (/opt/sdrr, /etc/..., /run/...) are runtime
 * paths on a rack machine, not repo paths, and are skipped, as is anything
 * with a placeholder (<id>, $VAR, ...).
 *
 * It must exist in git's view of the repo: tracked, or untracked but not
 * ignored (so a file you just created counts before you commit it, while a
 * local-only ignored file never does). Globs (*, **, ?) must match at least
 * one file. A small allowlist covers paths that legitimately exist only at
 * run time (bench/results/<session>/..., bench/config.json, HANDOFF.md).
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Paths that exist only at run time or locally, never in git. Prefix match.
export const RUNTIME_ALLOW: readonly string[] = [
  "bench/results/",      // session output; dev sessions are gitignored
  "bench/config.json",   // local copy of config.example.json (gitignored)
  "HANDOFF.md",          // optional note between sessions
  "node_modules",
  // Not a path here: GitHub's upstream repo (the runner), named by its
  // owner/name. It only looks like one because this repo has an actions/ dir.
  "actions/runner",
];

/** Every file git knows about here: tracked, plus untracked-but-not-ignored. */
export function repoFiles(root = ROOT): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" });
  return [...new Set(out.split("\0").filter(Boolean))].filter((f) => !f.startsWith(".claude/worktrees/"));
}

/** Directories implied by the file list ("a/b/c.ts" -> "a", "a/b"). */
function dirsOf(files: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/** A glob as a regex over repo-relative paths: ** spans directories, * and ? don't. */
export function globToRegExp(glob: string): RegExp {
  let src = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      // "**/" matches zero or more directories; a trailing "**" matches anything.
      if (glob[i + 2] === "/") { src += "(?:[^/]+/)*"; i += 2; } else { src += ".*"; i += 1; }
    } else if (c === "*") src += "[^/]*";
    else if (c === "?") src += "[^/]";
    else src += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${src}/?$`);
}

/** Inline code spans of a Markdown text, outside fenced blocks, with line numbers. */
export function inlineCode(md: string): Array<{ line: number; code: string }> {
  const out: Array<{ line: number; code: string }> = [];
  let fenced = false;
  md.split("\n").forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) { fenced = !fenced; return; }
    if (fenced) return;
    for (const m of l.matchAll(/(`+)([^`]+?)\1/g)) out.push({ line: i + 1, code: m[2] });
  });
  return out;
}

/**
 * Repo-path candidates in one code span: split on whitespace, quotes, "=",
 * "," and parentheses; drop ":line" / "#anchor" suffixes and trailing
 * punctuation; keep tokens rooted at a top-level entry (or src/).
 */
export function pathTokens(code: string, topLevel: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let t of code.split(/[\s"'=,()]+/)) {
    t = t.replace(/^\.\//, "").replace(/#.*$/, "").replace(/:\d+(?:-\d+)?$/, "").replace(/[.:;]+$/, "");
    if (!t || t.startsWith("/") || t.startsWith("~") || /^[a-z]+:\/\//i.test(t)) continue;
    // Placeholders and variables can't be checked.
    if (/[<>$…{}]|\.\.\./.test(t)) continue;
    const first = t.split("/")[0];
    if (first === "src" || topLevel.has(first)) out.push(t);
  }
  return out;
}

export type PathProblem = { at: string; path: string; problem: string };

/** Check the given Markdown files (repo-relative) against the file list. */
export function kitPathProblems(docs: ReadonlyArray<{ name: string; text: string }>, files: readonly string[]): PathProblem[] {
  const fileSet = new Set(files);
  const dirs = dirsOf(files);
  const topLevel = new Set(files.map((f) => f.split("/")[0]));
  const problems: PathProblem[] = [];
  for (const { name, text } of docs) {
    for (const { line, code } of inlineCode(text)) {
      for (const p of pathTokens(code, topLevel)) {
        if (RUNTIME_ALLOW.some((a) => p === a || p.startsWith(a.endsWith("/") ? a : `${a}/`))) continue;
        const at = `${name}:${line}`;
        if (p.split("/")[0] === "src") {
          problems.push({ at, path: p, problem: "there is no top-level src/: name the package (packages/<name>/src/...)" });
          continue;
        }
        if (/[*?]/.test(p)) {
          const re = globToRegExp(p);
          if (!files.some((f) => re.test(f)) && ![...dirs].some((d) => re.test(d))) {
            problems.push({ at, path: p, problem: "glob matches no file in the repo" });
          }
          continue;
        }
        const bare = p.replace(/\/$/, "");
        if (!fileSet.has(bare) && !dirs.has(bare)) problems.push({ at, path: p, problem: "no such file or directory in the repo" });
      }
    }
  }
  return problems;
}

/** The kit's Markdown: CLAUDE.md and every .claude/**\/*.md (worktrees excluded). */
export function kitDocs(files: readonly string[], root = ROOT): Array<{ name: string; text: string }> {
  return files.filter((f) => f === "CLAUDE.md" || (f.startsWith(".claude/") && f.endsWith(".md")))
    .map((name) => ({ name, text: readFileSync(resolve(root, name), "utf8") }));
}

test("every repo path the kit names in `code` exists", () => {
  const files = repoFiles();
  const docs = kitDocs(files);
  assert.ok(docs.some((d) => d.name === "CLAUDE.md"), "CLAUDE.md is scanned");
  assert.ok(docs.length > 10, `kit Markdown found (${docs.length})`);
  const problems = kitPathProblems(docs, files);
  assert.deepEqual(problems, [], problems.map((p) => `${p.at}: \`${p.path}\` ${p.problem}`).join("\n"));
});

// Negative and positive cases on a synthetic tree, so the checker is proven
// to refuse, not just to stay quiet.
const FILES = [
  "CLAUDE.md", "setup.sh", "bench/isolation/sdrr-bench.nft", "bench/lib/core.ts",
  "packages/agent/src/job.ts", "packages/agent/test/job.test.ts", "docs/SANDBOX.md",
];
const check = (md: string) => kitPathProblems([{ name: "x.md", text: md }], FILES).map((p) => p.path);

test("kit paths: existing files, dirs and matching globs pass", () => {
  assert.deepEqual(check([
    "`bench/lib/core.ts` and `bench/lib/core.ts:42` and `./setup.sh` and `docs/SANDBOX.md#the-runtime`",
    "`packages/agent/` and `packages/agent/src` and `bench/isolation/*.nft`",
    "`node --test \"packages/*/test/**/*.test.ts\"` and `sudo ./setup.sh remove`",
  ].join("\n")), []);
});

test("kit paths: runtime paths, placeholders, URLs and prose are skipped", () => {
  assert.deepEqual(check([
    "`/opt/sdrr/agent/<version>-<hash>/` `/etc/sd-runner-rack/agent.json` `/run/sdrr-agent/agent.sock`",
    "`bench/results/s5-1/abc/gvisor/C2/W1-1.json` `bench/config.json` `HANDOFF.md`",
    "`packages/<name>/src/` `bench/lib/$FILE` `https://github.com/x/y` `owner/repo` `sdrr enroll`",
    "```", "`bench/nope.ts` inside a fence is ignored", "```",
  ].join("\n")), []);
});

test("kit paths: missing files, empty globs and src/ are refused (negative cases)", () => {
  assert.deepEqual(check("`bench/lib/gone.ts`"), ["bench/lib/gone.ts"]);
  assert.deepEqual(check("see `packages/agent/src/nope.ts:12`"), ["packages/agent/src/nope.ts"]);
  assert.deepEqual(check("`bench/isolation/*.yaml`"), ["bench/isolation/*.yaml"]);
  assert.deepEqual(check("`src/isolation/`"), ["src/isolation/"]);
  assert.deepEqual(check("run `node --test packages/agent/test/gone.test.ts`"), ["packages/agent/test/gone.test.ts"]);
  assert.deepEqual(check("`docs/SANDBOX.MD`"), ["docs/SANDBOX.MD"]); // case matters on Linux
});

test("kit paths: glob syntax", () => {
  assert.ok(globToRegExp("packages/*/test/**/*.test.ts").test("packages/agent/test/job.test.ts"));
  assert.ok(globToRegExp("packages/*/test/**/*.test.ts").test("packages/agent/test/sub/x.test.ts"));
  assert.ok(!globToRegExp("bench/*.ts").test("bench/lib/core.ts"));
  assert.ok(globToRegExp("bench/**").test("bench/lib/core.ts"));
});
