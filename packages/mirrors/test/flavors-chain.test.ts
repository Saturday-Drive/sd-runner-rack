/**
 * The flavor chain (shared FLAVOR_PARENT) must be what images/flavors.Dockerfile
 * really builds. The agent serves a runner labelled with several flavors with
 * the RICHEST one (packages/agent/src/job.ts flavorFor), which is only safe
 * while every flavor's image contains everything below it. This test parses
 * the Dockerfile and fails CI when a FROM line, an ENV override, a
 * WORKDIR/ENTRYPOINT/CMD/SHELL change, or a package removal / delete outside
 * the stage's own build leftovers would break that superset property. It is
 * static: a COPY that overwrites a lower flavor's file is not caught.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FLAVOR_PARENT, FLAVORS, flavorAncestry } from "@sdrr/shared";
import { parseFlavorContract } from "../src/index.ts";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DOCKERFILE = readFileSync(join(REPO, "images", "flavors.Dockerfile"), "utf8");
const CONTRACT = parseFlavorContract(readFileSync(join(REPO, "images", "flavors.json"), "utf8"));

/** Image settings a later stage could change for everything built on it. */
const RUNTIME_OPS = new Set(["WORKDIR", "ENTRYPOINT", "CMD", "SHELL"]);
// USER is left out on purpose: every flavor stage switches to root to build and
// ends as 61000:61000, which flavors-dockerfiles.test.ts and the hardened
// container args (--user) already enforce.

/**
 * What a stage above base may delete: only its own build leftovers (apt lists,
 * the wp bake dir, /tmp). Anything else could take away a tool a lower flavor
 * provides, and a lower-flavor job would then miss it in this image.
 */
const REMOVABLE = /^(\/var\/lib\/apt\/lists\/\*|\/opt\/wp-bake|\/tmp\/\S*)$/;

/** Why a RUN in a stage above base could remove something a lower flavor has ([] = adds only). */
function removalProblems(run: string): string[] {
  const p: string[] = [];
  for (const cmd of run.split(/;|&&|\|\||\|/)) {
    const t = cmd.trim().split(/\s+/).filter(Boolean);
    if (/\b(apt-get|apt)\s+(purge|remove|autoremove)\b|--auto-remove|\bdpkg\s+(-r|-P|--remove|--purge)\b/.test(cmd)) p.push(`removes packages: ${cmd.trim()}`);
    else if (t[0] === "find" && /-delete\b|-exec\s+rm\b/.test(cmd)) p.push(`deletes with find: ${cmd.trim()}`);
    else if (t[0] === "rm" || t[0] === "unlink") {
      const bad = t.slice(1).filter((a) => !a.startsWith("-") && !REMOVABLE.test(a));
      if (bad.length) p.push(`deletes ${bad.join(" ")}`);
    }
  }
  return p;
}

interface Stage { name: string; from: string; ops: Array<{ op: string; args: string }> }

/** Stages in file order: name, the ref it is FROM (a stage name or an image), its instructions. */
export function stages(text: string): Stage[] {
  const out: Stage[] = [];
  for (const i of instructions(text)) {
    if (i.op === "FROM") {
      const m = /^(\S+)\s+AS\s+(\S+)\s*$/i.exec(i.args.replace(/--platform=\S+\s+/, ""));
      if (!m) throw new Error(`FROM without a stage name: ${i.args}`);
      out.push({ name: m[2]!, from: m[1]!, ops: [] });
    } else if (out.length) {
      out[out.length - 1]!.ops.push(i);
    }
  }
  return out;
}

/** The ENV keys one ENV instruction sets (KEY=value form only; the legacy `ENV KEY value` is refused). */
function envKeys(args: string): string[] | null {
  const keys = [...args.matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g)].map((m) => m[1]!);
  return keys.length ? keys : null;
}

/**
 * Every way the Dockerfile breaks the declared chain ([] = it matches).
 * `targets` maps each flavor to its build stage (images/flavors.json).
 */
export function chainProblems(text: string, targets: ReadonlyMap<string, string>, parent: ReadonlyMap<string, string | null> = FLAVOR_PARENT): string[] {
  const p: string[] = [];
  const byName = new Map(stages(text).map((s) => [s.name, s]));
  const flavorOfStage = new Map([...targets].map(([f, t]) => [t, f]));
  for (const [flavor] of parent) {
    const target = targets.get(flavor);
    const top = target === undefined ? undefined : byName.get(target);
    if (!top) { p.push(`${flavor}: no build stage ${String(target)} in the Dockerfile`); continue; }
    // Walk FROM links down to an external image: every stage on the way.
    const path: Stage[] = [];
    for (let s: Stage | undefined = top; s; s = byName.get(s.from)) {
      if (path.includes(s)) { p.push(`${flavor}: FROM loop at ${s.name}`); break; }
      path.push(s);
    }
    const flavorsOnPath = path.map((s) => flavorOfStage.get(s.name)).filter((f): f is string => f !== undefined);
    // The declared chain, walked through `parent` (not flavorAncestry, so a test can pass its own map).
    const want: string[] = [];
    for (let f: string | null | undefined = flavor; f != null && !want.includes(f); f = parent.get(f)) want.push(f);
    if (flavorsOnPath.join(" > ") !== want.join(" > ")) {
      p.push(`${flavor}: the Dockerfile builds it on ${flavorsOnPath.join(" > ")} (stages ${path.map((s) => s.name).join(" > ")}), but FLAVOR_PARENT says ${want.join(" > ")}`);
    }
    // A stage above base may add, never override: same ENV values and the same
    // runtime settings as every flavor below it, so a lower-flavor job in this
    // image runs as it would in its own flavor.
    const baseStage = path[path.length - 1]!;
    const inherited = new Map<string, string>();
    for (const s of [...path].reverse()) {
      for (const { op, args } of s.ops) {
        if (op === "ENV") {
          const keys = envKeys(args);
          if (!keys) { p.push(`${s.name}: ENV must use KEY=value (${args})`); continue; }
          for (const k of keys) {
            const first = inherited.get(k);
            if (first !== undefined && first !== s.name) p.push(`${s.name}: ENV ${k} overrides what ${first} set: a lower-flavor job in the ${flavor} image would see a different value`);
            else inherited.set(k, s.name);
          }
        }
        if (op === "RUN" && s !== baseStage) for (const r of removalProblems(args)) p.push(`${s.name}: RUN ${r}: a lower-flavor job in the ${flavor} image could miss it`);
        if (RUNTIME_OPS.has(op) && s !== baseStage) p.push(`${s.name}: ${op} above the base stage changes how every lower-flavor job runs in the ${flavor} image`);
      }
    }
  }
  return p;
}

const TARGETS: ReadonlyMap<string, string> = new Map(CONTRACT.flavors.map((f) => [f.name, f.target]));

test("FLAVOR_PARENT covers every flavor once, base is the only root, and every chain reaches it", () => {
  assert.deepEqual([...FLAVOR_PARENT.keys()].sort(), [...FLAVORS].sort());
  assert.deepEqual([...FLAVOR_PARENT].filter(([, v]) => v === null).map(([k]) => k), ["base"]);
  for (const f of FLAVORS) {
    const a = flavorAncestry(f);
    assert.ok(a && a[0] === f && a[a.length - 1] === "base", `${f}: ${JSON.stringify(a)}`);
    // A parent comes before its child in FLAVORS (deriveLabels' order).
    for (let i = 1; i < a.length; i++) assert.ok(FLAVORS.indexOf(a[i]!) < FLAVORS.indexOf(a[i - 1]!), `${a[i]} before ${a[i - 1]}`);
  }
  assert.deepEqual(flavorAncestry("wp-e2e"), ["wp-e2e", "wp", "php", "node", "base"]);
});

test("images/flavors.Dockerfile builds exactly the declared chain, each flavor a superset of the one below", () => {
  assert.deepEqual(chainProblems(DOCKERFILE, TARGETS), []);
  // wp-e2e reaches wp only through its wp-e2e-libs stage, and that path is what is checked.
  const byName = new Map(stages(DOCKERFILE).map((s) => [s.name, s]));
  assert.equal(byName.get("wp-e2e")!.from, "wp-e2e-libs");
  assert.equal(byName.get("wp-e2e-libs")!.from, "wp");
  assert.equal(byName.get("wp")!.from, "php");
  assert.equal(byName.get("php")!.from, "node");
  assert.equal(byName.get("node")!.from, "base");
  assert.match(byName.get("base")!.from, /^\$\{RUNNER_IMAGE\}$/);
});

test("the chain check refuses a Dockerfile (or a declaration) that breaks the superset property", () => {
  const cases: Array<[string, RegExp, ReadonlyMap<string, string | null>?]> = [
    // php built straight on base: no longer contains node.
    [DOCKERFILE.replace("FROM node AS php", "FROM base AS php"), /php: the Dockerfile builds it on php > base .*FLAVOR_PARENT says php > node > base/],
    // wp-e2e-libs off wp (on php): wp-e2e no longer contains wp.
    [DOCKERFILE.replace("FROM wp AS wp-e2e-libs", "FROM php AS wp-e2e-libs"), /wp-e2e: the Dockerfile builds it on wp-e2e > php > node > base \(stages wp-e2e > wp-e2e-libs > php/],
    // wp-e2e straight from an external image.
    [DOCKERFILE.replace("FROM wp-e2e-libs AS wp-e2e", "FROM ${RUNNER_IMAGE} AS wp-e2e"), /wp-e2e: the Dockerfile builds it on wp-e2e \(/],
    // A stage that redefines a variable a lower flavor set.
    [DOCKERFILE.replace("ENV SDRR_WP_DIR=/tmp/sdrr-wp", "ENV SDRR_WP_DIR=/tmp/sdrr-wp COMPOSER_HOME=/opt/composer"), /wp: ENV COMPOSER_HOME overrides what php set/],
    [DOCKERFILE.replace("ENV CYPRESS_CACHE_FOLDER=/opt/cypress-cache", "ENV PATH=/opt/chrome:$PATH CYPRESS_CACHE_FOLDER=/opt/cypress-cache"), /wp-e2e: ENV PATH overrides what base set/],
    // Legacy ENV form can't be checked: refused.
    [DOCKERFILE.replace("ENV SDRR_WP_DIR=/tmp/sdrr-wp", "ENV SDRR_WP_DIR /tmp/sdrr-wp"), /wp: ENV must use KEY=value/],
    // Runtime settings changed above base.
    [DOCKERFILE.replace("ENV SDRR_WP_DIR=/tmp/sdrr-wp", "ENV SDRR_WP_DIR=/tmp/sdrr-wp\nWORKDIR /opt/wp"), /wp: WORKDIR above the base stage/],
    [DOCKERFILE.replace("COPY wp-e2e/router.php", "ENTRYPOINT [\"/usr/local/bin/wp-e2e-setup\"]\nCOPY wp-e2e/router.php"), /wp-e2e: ENTRYPOINT above the base stage/],
    // Removing what a lower flavor installed.
    [DOCKERFILE.replace("FROM node AS php\n", "FROM node AS php\nRUN rm -rf /opt/node22\n"), /php: RUN deletes \/opt\/node22/],
    [DOCKERFILE.replace("FROM php AS wp\n", "FROM php AS wp\nRUN set -eux; apt-get purge -y git; true\n"), /wp: RUN removes packages/],
    [DOCKERFILE.replace("FROM wp AS wp-e2e-libs\n", "FROM wp AS wp-e2e-libs\nRUN apt-get install -y --auto-remove xvfb\n"), /wp-e2e-libs: RUN removes packages/],
    [DOCKERFILE.replace("FROM wp-e2e-libs AS wp-e2e\n", "FROM wp-e2e-libs AS wp-e2e\nRUN find /usr/local/bin -name wp-db -delete\n"), /wp-e2e: RUN deletes with find/],
    [DOCKERFILE.replace("FROM node AS php\n", "FROM node AS php\nRUN unlink /usr/local/bin/gh\n"), /php: RUN deletes \/usr\/local\/bin\/gh/],
    // A stage renamed away.
    [DOCKERFILE.replace("FROM php AS wp", "FROM php AS wordpress"), /wp: no build stage wp/],
    // The declaration itself wrong (php declared on base) against the real Dockerfile.
    [DOCKERFILE, /php: the Dockerfile builds it on php > node > base .*FLAVOR_PARENT says php > base/, new Map([...FLAVOR_PARENT, ["php", "base"]])],
  ];
  for (const [text, re, parent] of cases) {
    if (!parent) assert.notEqual(text, DOCKERFILE, `mutation did not apply for ${re}`);
    const p = chainProblems(text, TARGETS, parent);
    assert.ok(p.some((x) => re.test(x)), `${re}: ${JSON.stringify(p)}`);
  }
});
