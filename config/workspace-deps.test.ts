/**
 * Every workspace declares the workspace packages its source imports, at
 * their exact version, and package-lock.json agrees. An undeclared import
 * only works because npm hoists workspaces into the root node_modules; a
 * copy of one package (the agent installed to /opt/sdrr) or a stricter
 * install would break on it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { workspaces: string[] };
const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as { packages: Record<string, { dependencies?: Record<string, string> }> };
const pkgs = Object.fromEntries(root.workspaces.map((w) => {
  const p = JSON.parse(readFileSync(join(ROOT, w, "package.json"), "utf8")) as { name: string; version: string; dependencies?: Record<string, string> };
  return [w, p];
}));
const versionOf = Object.fromEntries(Object.values(pkgs).map((p) => [p.name, p.version]));

function sources(dir: string): string[] {
  let out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out = out.concat(sources(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** `@sdrr/x` names imported (or re-exported, or dynamically imported) by a file's text. */
export function sdrrImports(text: string): string[] {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["'](@sdrr\/[a-z0-9-]+)["']/g)].map((m) => m[1]!);
}

test("sdrrImports sees static, re-export and dynamic imports", () => {
  assert.deepEqual(sdrrImports('import { a } from "@sdrr/shared";\nexport * from \'@sdrr/isolation\';\nawait import("@sdrr/mirrors")'), ["@sdrr/shared", "@sdrr/isolation", "@sdrr/mirrors"]);
});

for (const [w, p] of Object.entries(pkgs)) {
  test(`${p.name}: every @sdrr import in src is declared at its exact version, and the lockfile agrees`, () => {
    const used = new Set(sources(join(ROOT, w, "src")).flatMap((f) => sdrrImports(readFileSync(f, "utf8"))).filter((n) => n !== p.name));
    const declared = p.dependencies ?? {};
    for (const n of used) {
      assert.ok(n in declared, `${w}/src imports ${n} but ${w}/package.json doesn't declare it`);
      assert.equal(declared[n], versionOf[n], `${n} must be the exact workspace version`);
    }
    assert.deepEqual(lock.packages[w]?.dependencies ?? {}, declared, `package-lock.json's ${w} entry is out of date (npm install --package-lock-only)`);
  });
}
