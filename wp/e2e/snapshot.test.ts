/**
 * The committed E2E snapshots (docs/WP-TESTING.md 2.5) are exactly what
 * wp/e2e/sync.sh imported and the reviewers saw: each wp/e2e/<name>.lock.json
 * names one source commit and our SHA-256 of the tree, and a hand edit to any
 * file (content, name, executable bit, an added or removed file) changes the
 * hash and fails CI.
 *
 * The tree hash is computed here independently of sync.sh (same definition:
 * one line "<100644|100755> <sha256> <path>\n" per regular file, sorted by
 * path bytes; the hash is the SHA-256 of all lines), so a bug in one
 * implementation can't hide a change. Then `sync.sh verify` runs for real:
 * the same check in bash plus the credentials / personal-data scan.
 *
 * Run: node --test wp/e2e/snapshot.test.ts (part of npm test)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const E2E = dirname(fileURLToPath(import.meta.url));
const SOURCES: Record<string, string> = {
  toolkit: "Saturday-Drive/nf-e2e-testing-toolkit",
  data: "Saturday-Drive/nf-e2e-test-data",
};

/** Every entry under `dir`, relative, "/"-separated. Throws on anything but files and directories. */
function walk(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, r));
    if (st.isDirectory()) out.push(...walk(dir, r));
    else if (st.isFile()) out.push(r);
    else throw new Error(`not a regular file: ${r}`);
  }
  return out;
}

export function treeHash(dir: string): string {
  const files = walk(dir).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const listing = files.map((p) => {
    const full = join(dir, p);
    const mode = (lstatSync(full).mode & 0o100) !== 0 ? "100755" : "100644";
    return `${mode} ${createHash("sha256").update(readFileSync(full)).digest("hex")} ${p}\n`;
  }).join("");
  return createHash("sha256").update(listing).digest("hex");
}

interface Lock { name: string; source_repository: string; source_commit: string; tree_sha256: string; files: number; imported_at: string }

for (const [name, repo] of Object.entries(SOURCES)) {
  test(`${name}: the lock file pins one commit of ${repo} and matches the committed tree`, () => {
    const lockFile = join(E2E, `${name}.lock.json`);
    assert.ok(existsSync(lockFile), `${name}.lock.json is missing`);
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as Lock;
    assert.equal(lock.name, name);
    assert.equal(lock.source_repository, repo);
    assert.match(lock.source_commit, /^[0-9a-f]{40}$/);
    assert.match(lock.imported_at, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(walk(join(E2E, name)).length, lock.files, "file count");
    assert.equal(treeHash(join(E2E, name)), lock.tree_sha256, `wp/e2e/${name} differs from its lock file: re-import with wp/e2e/sync.sh, never edit by hand`);
    // Nothing that sync.sh leaves out sneaked in.
    for (const p of walk(join(E2E, name))) {
      assert.doesNotMatch(p, /^(\.github|\.claude|coverage|__tests__|\.vscode|\.idea)\/|(^|\/)(node_modules|\.git)\/|(^|\/)(\.gitignore|\.gitattributes|\.gitmodules|\.DS_Store)$/, p);
    }
  });
}

test("the hash notices every kind of hand edit (negative cases)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "sdrr-snap-"));
  try {
    const copy = join(tmp, "toolkit");
    cpSync(join(E2E, "toolkit"), copy, { recursive: true });
    const base = treeHash(copy);
    assert.equal(base, (JSON.parse(readFileSync(join(E2E, "toolkit.lock.json"), "utf8")) as Lock).tree_sha256, "a copy hashes the same");
    const edits: Array<[string, () => void, () => void]> = [
      ["one byte changed", () => writeFileSync(join(copy, "README.md"), readFileSync(join(copy, "README.md"), "utf8") + " "), () => cpSync(join(E2E, "toolkit/README.md"), join(copy, "README.md"))],
      ["a file added", () => writeFileSync(join(copy, "extra.js"), "x"), () => rmSync(join(copy, "extra.js"))],
      ["a file removed", () => rmSync(join(copy, "LICENSE")), () => cpSync(join(E2E, "toolkit/LICENSE"), join(copy, "LICENSE"))],
      ["executable bit flipped", () => chmodSync(join(copy, "package.json"), 0o755), () => chmodSync(join(copy, "package.json"), 0o644)],
    ];
    for (const [why, edit, undo] of edits) {
      edit();
      assert.notEqual(treeHash(copy), base, why);
      undo();
      assert.equal(treeHash(copy), base, `${why}: undone`);
    }
    // sync.sh's own hash agrees with this one.
    const sh = execFileSync("bash", [join(E2E, "sync.sh"), "hash", copy], { encoding: "utf8" }).trim();
    assert.equal(sh, base);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("sync.sh verify passes on the committed snapshots (tree hashes + credentials / personal-data scan)", () => {
  const env = { ...process.env };
  const r = spawnSync("bash", [join(E2E, "sync.sh"), "verify"], { encoding: "utf8", env });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /verify: OK/);
  for (const name of Object.keys(SOURCES)) assert.match(r.stdout, new RegExp(`verify: ${name}: tree matches`));
});
