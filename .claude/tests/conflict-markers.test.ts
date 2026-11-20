/**
 * No merge-conflict markers in any tracked text file. PR #28 left a whole
 * conflict block in docs/USING-THE-RACK.md on main and nothing noticed
 * (fixed in #33); this fails CI on the next one, in any file type, not only
 * Markdown. The detector is shared with .claude/scripts/check-docs.ts
 * (conflictMarkers), which reports the same lines for Markdown.
 *
 * A bare `=======` line is only flagged between `<<<<<<<` and `>>>>>>>`,
 * because seven `=` is also a Markdown setext heading underline.
 *
 * Run:  node --test .claude/tests/*.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocs, conflictMarkers } from "../scripts/check-docs.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Built at run time so this file itself never has a marker at the start of a line.
const OPEN = "<".repeat(7);
const MID = "=".repeat(7);
const CLOSE = ">".repeat(7);
const BASE = "|".repeat(7);

/** Git's own binary heuristic: a NUL byte in the first 8000 bytes. */
function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

/** `path:line: marker` for every conflict marker in the tracked text files under `root`. */
export function trackedConflicts(root: string): string[] {
  const out: string[] = [];
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
  for (const f of files) {
    const p = join(root, f);
    let st;
    try { st = lstatSync(p); } catch { continue; } // deleted in the working tree
    if (!st.isFile()) continue; // symlinks, submodules
    const buf = readFileSync(p);
    if (isBinary(buf)) continue;
    for (const m of conflictMarkers(buf.toString("utf8"))) out.push(`${f}:${m.line}: ${m.marker}`);
  }
  return out;
}

test("conflictMarkers: a git conflict block (plain and diff3) is found, line by line", () => {
  const text = ["a", `${OPEN} HEAD`, "ours", `${BASE} merged common ancestors`, "base", MID, "theirs", `${CLOSE} main`, "z"].join("\n");
  assert.deepEqual(conflictMarkers(text), [
    { line: 2, marker: OPEN }, { line: 4, marker: BASE }, { line: 6, marker: MID }, { line: 8, marker: CLOSE },
  ]);
  // CRLF files, and bare markers without a label.
  assert.deepEqual(conflictMarkers([OPEN, "x", MID, "y", CLOSE].join("\r\n")).map((m) => m.line), [1, 3, 5]);
  // A lone opener or closer is still a leftover.
  assert.equal(conflictMarkers(`text\n${CLOSE} branch\n`).length, 1);
  assert.equal(conflictMarkers(`${OPEN} HEAD\ntext\n`).length, 1);
});

test("conflictMarkers: legitimate lines are not flagged (setext underlines, longer rules, indented or inline text)", () => {
  const ok = [
    "Title", MID, // a setext heading underline, outside any conflict
    "Other", "=".repeat(12),
    `  ${OPEN} indented`, `text ${CLOSE} inline`, `${OPEN}x no space`, "<".repeat(8) + " eight",
    `${MID} trailing words`,
  ].join("\n");
  assert.deepEqual(conflictMarkers(ok), []);
});

test("trackedConflicts: refuses a tracked file with markers, skips binary and untracked files", () => {
  const d = mkdtempSync(join(tmpdir(), "sdrr-conflict-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: d });
    mkdirSync(join(d, "docs"));
    writeFileSync(join(d, "docs", "GUIDE.md"), ["# Guide", "Section", MID, "", `${OPEN} HEAD`, "ours", MID, "theirs", `${CLOSE} feature`, ""].join("\n"));
    writeFileSync(join(d, "clean.ts"), `export const x = "${OPEN}";\n`);
    writeFileSync(join(d, "image.bin"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(`\n${OPEN} HEAD\n${MID}\n${CLOSE} x\n`)]));
    symlinkSync("docs/GUIDE.md", join(d, "link.md"));
    execFileSync("git", ["add", "."], { cwd: d });
    // Untracked: never read.
    writeFileSync(join(d, "untracked.txt"), `${OPEN} HEAD\n`);
    assert.deepEqual(trackedConflicts(d), [
      `docs/GUIDE.md:5: ${OPEN}`, `docs/GUIDE.md:7: ${MID}`, `docs/GUIDE.md:9: ${CLOSE}`,
    ]);
    // check-docs reports the same Markdown lines (it walks real files, not the symlink).
    assert.deepEqual(checkDocs(d).filter((p) => /merge-conflict/.test(p.problem)).map((p) => p.at).sort(),
      ["docs/GUIDE.md:5", "docs/GUIDE.md:7", "docs/GUIDE.md:9"]);
    assert.ok(checkDocs(d, [join(d, "docs", "GUIDE.md")]).some((p) => p.at === "docs/GUIDE.md:7"), "the edit hook (only these files) reports it too");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("no tracked text file in this repo has a merge-conflict marker", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" });
  assert.ok(files.split("\n").length > 10, "git ls-files returned the repo");
  assert.deepEqual(trackedConflicts(ROOT), []);
});
