#!/usr/bin/env node
/**
 * Check the repo's Markdown for broken relative links and broken #anchors.
 *
 * Why this exists: the design docs cross-link heavily (THREAT-MODEL ->
 * SANDBOX#the-discovery-self-test, etc.), and a renamed heading silently breaks
 * every link to it. Commit 2344c35 fixed one of these by hand.
 *
 * What it checks, for every *.md in the repo (minus .git, node_modules,
 * dist, bench/results, .claude/worktrees, and the imported E2E snapshots
 * wp/e2e/toolkit and wp/e2e/data, which are byte-exact copies of other repos
 * and never edited here; docs/WP-TESTING.md 2.5):
 *   1. Relative link targets exist:          [x](docs/SANDBOX.md)
 *   2. #anchors exist in the target file:    [x](SANDBOX.md#the-runtime-...)
 *   3. In-page anchors exist:                [x](#layer-1-...)
 * External links (http:, https:, mailto:) are not fetched. Links inside
 * fenced code blocks and inline code are ignored.
 *
 * Anchors use GitHub's slug rules (github-slugger): lowercase, drop every
 * character that isn't a letter, mark, number, connector punctuation, space or
 * hyphen (so emoji and backticks vanish), spaces -> hyphens, and duplicates get
 * -1, -2, ... suffixes.
 *
 * Usage:
 *   node .claude/scripts/check-docs.ts            # whole repo
 *   node .claude/scripts/check-docs.ts FILE...    # only links in/into FILEs
 *   --json                                        # machine-readable output
 * Exit status: 0 = clean, 1 = problems found. Node 22.18+, no dependencies.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "__pycache__", "worktrees"]);
const SKIP_PREFIXES = [join("bench", "results"), join("wp", "e2e", "toolkit"), join("wp", "e2e", "data")];

// [text](target) and ![alt](target), one level of nested brackets in the text.
const LINK_RE = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE_RE = /^\s*(```|~~~)/;
const INLINE_CODE_RE = /`+[^`]*`+/g;
const HTML_ANCHOR_RE = /<a\s+(?:name|id)="([^"]+)"/gi;

export type Problem = { at: string; link: string; problem: string };

/** GitHub heading slug (github-slugger behaviour, without the dedupe). */
export function slugify(text: string): string {
  // Headings render inline markup; strip link syntax down to its text first.
  const plain = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return plain.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
}

function* mdFiles(root: string, dir = root): Generator<string> {
  const rel = relative(root, dir);
  // Whole path segments only: wp/e2e/toolkit is skipped, wp/e2e/toolkit-notes is not.
  if (SKIP_PREFIXES.some((p) => rel === p || rel.startsWith(p + sep))) return;
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) yield* mdFiles(root, join(dir, e.name));
    } else if (e.isFile() && e.name.endsWith(".md")) {
      yield join(dir, e.name);
    }
  }
}

/** Anchors defined in a file, and the links it contains as [line, target]. */
function scan(path: string): { anchors: Set<string>; links: Array<[number, string]> } {
  const anchors = new Set<string>();
  const links: Array<[number, string]> = [];
  const seen = new Map<string, number>();
  let inFence = false;
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (FENCE_RE.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    const h = HEADING_RE.exec(line);
    if (h) {
      const base = slugify(h[2]);
      const count = seen.get(base) ?? 0;
      anchors.add(count === 0 ? base : `${base}-${count}`);
      seen.set(base, count + 1);
    }
    for (const m of line.matchAll(HTML_ANCHOR_RE)) anchors.add(m[1]);
    for (const m of line.replace(INLINE_CODE_RE, "").matchAll(LINK_RE)) links.push([i + 1, m[1]]);
  });
  return { anchors, links };
}

const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };

export function checkDocs(root: string, only?: string[]): Problem[] {
  const index = new Map<string, ReturnType<typeof scan>>();
  for (const p of mdFiles(root)) index.set(real(p), scan(p));
  const onlyReal = only?.length ? new Set(only.map(real)) : null;
  const problems: Problem[] = [];
  for (const [src, { links }] of index) {
    for (const [lineNo, target] of links) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // http:, mailto:, ...
      const hash = target.indexOf("#");
      const pathPart = hash < 0 ? target : target.slice(0, hash);
      const anchor = hash < 0 ? "" : target.slice(hash + 1);
      const dest = pathPart ? real(join(dirname(src), pathPart)) : src;
      // In "only" mode, report links that start in OR point into the given files.
      if (onlyReal && !onlyReal.has(src) && !onlyReal.has(dest)) continue;
      const at = `${relative(root, src)}:${lineNo}`;
      if (pathPart && !existsSync(dest)) {
        problems.push({ at, link: target, problem: "target file does not exist" });
        continue;
      }
      if (anchor && dest.endsWith(".md")) {
        const anchors = index.get(dest)?.anchors ?? new Set<string>();
        if (!anchors.has(anchor)) {
          const near = [...anchors].filter((a) => a.includes(anchor.slice(0, 12))).sort().slice(0, 3);
          problems.push({ at, link: target,
            problem: `no heading with anchor #${anchor}${near.length ? ` (did you mean: ${near.join(", ")})` : ""}` });
        }
      }
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const files = args.filter((a) => a !== "--json");
  const problems = checkDocs(REPO, files);
  if (asJson) console.log(JSON.stringify(problems));
  else if (problems.length) {
    for (const p of problems) console.log(`${p.at}: ${p.link} -> ${p.problem}`);
    console.log(`\n${problems.length} broken link(s).`);
  } else console.log("docs: all relative links and anchors resolve.");
  process.exitCode = problems.length ? 1 : 0;
}
