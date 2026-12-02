/**
 * Every image we publish carries the notice (images/NOTICE: Saturday Drive's
 * own files are all rights reserved, the third-party software keeps its own
 * licenses) at /usr/share/doc/sdrr/NOTICE, and the matching OCI labels.
 *
 * Why: the job and mirror images are public on GHCR (no pull credential on
 * rack machines; docs/MANUAL-CHECKLIST.md 6.1), so anyone can pull them. The
 * notice can't stop a copy; it makes the terms unmistakable.
 *
 * Checked statically, like the other image tests: the COPY and LABEL in the
 * stage that ships (base for the flavors, which every flavor is built FROM;
 * the final stage of each mirror), that no later flavor stage overrides the
 * licence label, and that every build of those Dockerfiles in images.yml uses
 * a context that contains the notice (otherwise the COPY fails at build time,
 * in CI only).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

export const NOTICE_DEST = "/usr/share/doc/sdrr/NOTICE";
export const LABELS: Record<string, string> = {
  "org.opencontainers.image.vendor": "Saturday Drive",
  "org.opencontainers.image.licenses": "LicenseRef-SaturdayDrive-SeeNotice",
};

/** The Dockerfiles we publish, the stage that must carry the notice ("" = the last stage), and the notice's path in their build context. */
export const PUBLISHED: Array<{ file: string; stage: string; src: string }> = [
  { file: "images/flavors.Dockerfile", stage: "base", src: "NOTICE" },
  { file: "images/mirrors/unbound.Dockerfile", stage: "", src: "NOTICE" },
  { file: "images/mirrors/apt-cacher-ng.Dockerfile", stage: "", src: "NOTICE" },
  { file: "images/mirrors/verdaccio.Dockerfile", stage: "", src: "NOTICE" },
  { file: "images/mirrors/cache-mirror.Dockerfile", stage: "", src: "images/NOTICE" },
];

/** Instructions per stage, in order. Unnamed stages get "#<n>". */
function stages(text: string): Array<{ name: string; ins: Array<{ op: string; args: string }> }> {
  const out: Array<{ name: string; ins: Array<{ op: string; args: string }> }> = [];
  for (const i of instructions(text)) {
    if (i.op === "FROM") {
      const [, as, name] = i.args.split(/\s+/);
      out.push({ name: as?.toUpperCase() === "AS" && name ? name : `#${out.length}`, ins: [] });
    } else out.at(-1)?.ins.push(i);
  }
  return out;
}

/** key -> value of every LABEL in a list of instructions (later wins), quotes stripped. */
function labels(ins: Array<{ op: string; args: string }>): Map<string, string> {
  const m = new Map<string, string>();
  for (const i of ins) {
    if (i.op !== "LABEL") continue;
    for (const kv of i.args.matchAll(/([\w.-]+)="([^"]*)"/g)) m.set(kv[1]!, kv[2]!);
  }
  return m;
}

/** Every problem with the notice in one Dockerfile ([] = fine). */
export function noticeProblems(text: string, stage: string, src: string): string[] {
  const p: string[] = [];
  const all = stages(text);
  const s = stage ? all.find((x) => x.name === stage) : all.at(-1);
  if (!s) return [`no stage ${stage || "(last)"}`];
  const want = `--chown=0:0 --chmod=0644 ${src} ${NOTICE_DEST}`;
  const copyAt = s.ins.findIndex((i) => i.op === "COPY" && i.args.trim().replace(/\s+/g, " ") === want);
  if (copyAt < 0) p.push(`stage ${s.name}: no "COPY ${want}" (root-owned, read-only)`);
  // BuildKit gives a directory that COPY --chmod creates the file's mode too
  // (seen 2026-12-01, Docker 29.8.2: drw-r--r--, so only root could read the
  // notice). The directory must be made 0755 by a RUN before the COPY.
  const dir = NOTICE_DEST.slice(0, NOTICE_DEST.lastIndexOf("/"));
  const mkdirAt = s.ins.findIndex((i) => i.op === "RUN" && i.args.includes(`install -d -m 0755 -o 0 -g 0 ${dir}`));
  if (copyAt >= 0 && (mkdirAt < 0 || mkdirAt > copyAt)) p.push(`stage ${s.name}: ${dir} isn't created 0755 (RUN install -d -m 0755 -o 0 -g 0 ${dir}) before the COPY`);
  const got = labels(s.ins);
  for (const [k, v] of Object.entries(LABELS)) if (got.get(k) !== v) p.push(`stage ${s.name}: LABEL ${k} is ${JSON.stringify(got.get(k) ?? null)}, must be ${JSON.stringify(v)}`);
  // A later stage (another flavor) must not replace the licence label.
  for (const other of all) {
    const v = labels(other.ins).get("org.opencontainers.image.licenses");
    if (other !== s && v !== undefined && v !== LABELS["org.opencontainers.image.licenses"]) p.push(`stage ${other.name} overrides the licence label with ${JSON.stringify(v)}`);
  }
  return p;
}

/**
 * Every build of a published Dockerfile in images.yml (the `docker build -f`
 * lines and the publish matrix) must use a context that contains the notice
 * source its COPY reads. `exists` is injectable for the negative cases.
 */
export function contextProblems(yml: string, exists: (p: string) => boolean): string[] {
  const p: string[] = [];
  const src = new Map(PUBLISHED.map((x) => [x.file, x.src]));
  const builds: Array<[string, string]> = [];
  // Shell continuations ("\" at the end of a line) make one command.
  yml = yml.replace(/\\\n\s*/g, " ");
  for (const m of yml.matchAll(/docker build -f (\S+)[^\n]*\s(\S+)\s*$/gm)) builds.push([m[1]!, m[2]!]);
  for (const m of yml.matchAll(/file: (\S+), target: [^,]*, context: ([^\s}]+)/g)) builds.push([m[1]!, m[2]!]);
  let seen = 0;
  for (const [file, ctx] of builds) {
    const s = src.get(file);
    if (s === undefined) continue;
    seen++;
    if (!exists(join(ctx, s))) p.push(`${file} builds with context ${ctx}, which has no ${s}`);
  }
  if (seen === 0) p.push("no build of a published Dockerfile found in images.yml");
  return p;
}

test("images/NOTICE: all rights reserved on our files, third-party licences kept, the generated WP test config stays GPL", () => {
  const t = read("images/NOTICE");
  for (const s of ["Copyright (c) 2026 Saturday Drive. All rights reserved.", "No license is granted", "third-party software under its own license", "doesn't change those licenses", "GNU\nGeneral Public License, version 2 or later"]) {
    assert.ok(t.replace(/\s+/g, " ").includes(s.replace(/\s+/g, " ")), `NOTICE says: ${s}`);
  }
});

test("every published image carries the notice and its labels in the stage that ships", () => {
  for (const { file, stage, src } of PUBLISHED) assert.deepEqual(noticeProblems(read(file), stage, src), [], file);
});

test("every images.yml build of a published Dockerfile has the notice in its context", () => {
  const problems = contextProblems(read(".github/workflows/images.yml"), (p) => existsSync(join(REPO, p)));
  assert.deepEqual(problems, []);
  // All five Dockerfiles are built both in the PR jobs and in the publish matrix.
  const yml = read(".github/workflows/images.yml");
  for (const { file } of PUBLISHED) assert.ok(yml.includes(`file: ${file},`), `${file} is in the publish matrix`);
});

test("the notice checks refuse each way to lose it (negative cases)", () => {
  const unbound = read("images/mirrors/unbound.Dockerfile");
  const cache = read("images/mirrors/cache-mirror.Dockerfile");
  const flavors = read("images/flavors.Dockerfile");
  const cases: Array<[string, string, string, string, RegExp]> = [
    ["COPY removed", unbound.replace(/^COPY [^\n]*NOTICE[^\n]*\n/m, ""), "", "NOTICE", /no "COPY/],
    ["directory left to COPY --chmod", unbound.replace(/^RUN install -d -m 0755 -o 0 -g 0 \/usr\/share\/doc\/sdrr\n/m, ""), "", "NOTICE", /isn't created 0755/],
    ["writable copy",unbound.replace("--chmod=0644 NOTICE", "--chmod=0666 NOTICE"), "", "NOTICE", /no "COPY/],
    ["copied elsewhere", unbound.replace(`NOTICE ${NOTICE_DEST}`, "NOTICE /tmp/NOTICE"), "", "NOTICE", /no "COPY/],
    ["licence label changed", unbound.replace("LicenseRef-SaturdayDrive-SeeNotice", "MIT"), "", "NOTICE", /licenses is "MIT"/],
    ["vendor label missing", unbound.replace(/org\.opencontainers\.image\.vendor="Saturday Drive" \\\n\s*/, ""), "", "NOTICE", /vendor is null/],
    // Only in the fetch stage, which doesn't ship.
    ["in a build-only stage", cache.replace(/^COPY --chown=0:0 --chmod=0644 images\/NOTICE[^\n]*\n/m, "").replace(/^(FROM \$\{BASE_IMAGE\} AS fetch\n)/m, `$1COPY --chown=0:0 --chmod=0644 images/NOTICE ${NOTICE_DEST}\n`), "", "images/NOTICE", /no "COPY/],
    ["a later flavor overrides the licence", flavors.replace(/LABEL org\.saturdaydrive\.sdrr\.flavor="php"/, 'LABEL org.opencontainers.image.licenses="MIT" org.saturdaydrive.sdrr.flavor="php"'), "base", "NOTICE", /stage php overrides the licence label/],
    ["no such stage", flavors, "nope", "NOTICE", /no stage nope/],
  ];
  for (const [name, text, stage, src, re] of cases) {
    const p = noticeProblems(text, stage, src);
    assert.ok(p.some((x) => re.test(x)), `${name}: ${JSON.stringify(p)}`);
  }
  // A context without the notice: the old images/mirrors context.
  const yml = read(".github/workflows/images.yml");
  const old = yml.replace("-t sdrr-unbound:dev images\n", "-t sdrr-unbound:dev images/mirrors\n").replace("unbound.Dockerfile, target: \"\", context: images }", "unbound.Dockerfile, target: \"\", context: images/mirrors }");
  assert.notEqual(old, yml, "the negative case edited the workflow");
  const p = contextProblems(old, (x) => existsSync(join(REPO, x)));
  assert.equal(p.filter((x) => /unbound\.Dockerfile builds with context images\/mirrors, which has no NOTICE/.test(x)).length, 2, JSON.stringify(p));
  assert.deepEqual(contextProblems("jobs: {}\n", () => true), ["no build of a published Dockerfile found in images.yml"]);
});
