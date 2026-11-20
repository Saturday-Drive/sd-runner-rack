/**
 * Static checks on the GitHub cache mirror's image
 * (images/mirrors/cache-mirror.Dockerfile), each with negative cases:
 *   - it runs as the catalog's uid (61023, above the host account range);
 *   - its Node is the one the job images pin (same version and SHA-256s as
 *     images/flavors.Dockerfile, fetched through the verifying script);
 *   - its build context (the .dockerignore allowlist) is exactly what its
 *     COPY lines name, so no other repo file (catalog.ts with the pins, a
 *     secret, .claude/) ever reaches the builder;
 *   - the code it ships imports only itself and node:*, so the image can't
 *     need a file it doesn't have, and the runtime test runs what CI built.
 * The general hygiene (pinned FROMs, no unverified downloads) is in
 * flavors-dockerfiles.test.ts, which covers every Dockerfile under images/.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mirrorCatalog } from "../src/index.ts";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
const DOCKERFILE = "images/mirrors/cache-mirror.Dockerfile";
const IGNORE = `${DOCKERFILE}.dockerignore`;
const cache = mirrorCatalog().find((m) => m.name === "cache")!;

/** Source paths of every COPY that reads the build context (not --from a stage). */
function contextCopies(dockerfile: string): string[] {
  return instructions(dockerfile)
    .filter((i) => (i.op === "COPY" || i.op === "ADD") && !/--from=/.test(i.args))
    .flatMap((i) => i.args.split(/\s+/).filter((a) => !a.startsWith("--")).slice(0, -1));
}

/** Every problem with the image's files ([] = good). */
export function cacheMirrorImageProblems(f: { dockerfile: string; dockerignore: string; flavors: string; sources: Record<string, string> }, user: string): string[] {
  const p: string[] = [];
  const ins = instructions(f.dockerfile);
  const lastUser = ins.filter((i) => i.op === "USER").at(-1)?.args.trim();
  if (lastUser !== user) p.push(`final USER is ${lastUser}, not the catalog's ${user}`);
  if (ins.some((i) => i.op === "ADD")) p.push("ADD is not used: COPY named files only");
  // Node: the job images' pin, verified the same way.
  for (const k of ["NODE22_VERSION", "NODE22_SHA256_X64", "NODE22_SHA256_ARM64"]) {
    const want = new RegExp(`^ARG ${k}=(\\S+)$`, "m").exec(f.flavors)?.[1];
    const got = new RegExp(`^ARG ${k}=(\\S+)$`, "m").exec(f.dockerfile)?.[1];
    if (!want || got !== want) p.push(`${k} is ${got ?? "missing"}, images/flavors.Dockerfile has ${want ?? "none"}`);
  }
  if (!/bash \/fetch\/fetch-toolchains\.sh node "\$NODE22_VERSION"/.test(f.dockerfile)) p.push("Node isn't fetched through fetch-toolchains.sh");
  // The context: deny everything, then allow exactly the copied files.
  const lines = f.dockerignore.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (lines[0] !== "*") p.push("the .dockerignore must start by excluding everything (*)");
  const allowed = lines.slice(1).map((l) => (l.startsWith("!") ? l.slice(1) : `<not an allow line: ${l}>`)).sort();
  const copied = contextCopies(f.dockerfile).sort();
  if (JSON.stringify(allowed) !== JSON.stringify(copied)) p.push(`the .dockerignore allows ${JSON.stringify(allowed)} but the COPY lines read ${JSON.stringify(copied)}`);
  for (const s of copied) if (/[*?]/.test(s) || s === "." || s.endsWith("/")) p.push(`COPY ${s}: a directory or glob`);
  // The shipped code imports only shipped files and Node built-ins.
  const shipped = new Set(copied.filter((s) => s.startsWith("packages/mirrors/src/")).map((s) => s.replace("packages/mirrors/src/", "./")));
  for (const [name, text] of Object.entries(f.sources)) {
    for (const m of text.matchAll(/^import\s+(type\s+)?[\s\S]*?\sfrom\s+"([^"]+)";/gm)) {
      const [, typeOnly, spec] = m;
      if (typeOnly) continue; // erased at run time
      if (spec!.startsWith("node:")) continue;
      if (!shipped.has(spec!)) p.push(`${name} imports ${spec}, which the image doesn't ship`);
    }
  }
  if (!/CMD \["node", "--disable-warning=ExperimentalWarning", "\/opt\/sdrr\/cache-mirror\/cache-mirror-server\.ts", "\/etc\/sdrr\/cache-mirror\.json"\]/.test(f.dockerfile)) {
    p.push(`CMD must run the server on ${cache.configPath}`);
  }
  return p;
}

const FILES = {
  dockerfile: read(DOCKERFILE),
  dockerignore: read(IGNORE),
  flavors: read("images/flavors.Dockerfile"),
  sources: Object.fromEntries(["cache-mirror-server.ts", "cache-mirror.ts", "network.ts"].map((f) => [f, read(`packages/mirrors/src/${f}`)])),
};

test("cache mirror image: own uid, the job images' Node pin, an exact build context, self-contained code", () => {
  assert.deepEqual(cacheMirrorImageProblems(FILES, cache.user), []);
  assert.equal(cache.user, "61023:61023");
  assert.equal(cache.image.dockerfile, DOCKERFILE);
  assert.equal(cache.configPath, "/etc/sdrr/cache-mirror.json");
  assert.equal(cache.dataPath, "/data");
  assert.match(FILES.dockerfile, /install -d -o 61023 -g 61023 -m 0700 \/data/, "the data volume starts owned by the mirror uid");
  assert.match(FILES.dockerfile, /find \/ -xdev \\\( -perm -4000 -o -perm -2000 \\\) -type f -exec chmod ug-s \{\} \+/, "setuid/setgid stripped");
  assert.match(FILES.dockerfile, /^EXPOSE 8088\/tcp$/m);
  assert.deepEqual(cache.ports, [{ port: 8088, proto: "tcp" }]);
});

test("cache mirror image checker catches each problem (negative cases)", () => {
  const cases: Array<[string, Partial<typeof FILES>, RegExp]> = [
    ["runs as root", { dockerfile: FILES.dockerfile.replace("USER 61023:61023", "USER 0:0") }, /final USER is 0:0/],
    ["runs as a possible host account", { dockerfile: FILES.dockerfile.replace("USER 61023:61023", "USER 1000:1000") }, /final USER is 1000:1000/],
    ["another Node", { dockerfile: FILES.dockerfile.replace(/^ARG NODE22_VERSION=.*$/m, "ARG NODE22_VERSION=v22.0.0") }, /NODE22_VERSION is v22\.0\.0/],
    ["another checksum", { dockerfile: FILES.dockerfile.replace(/^ARG NODE22_SHA256_X64=.*$/m, `ARG NODE22_SHA256_X64=${"0".repeat(64)}`) }, /NODE22_SHA256_X64/],
    ["Node not verified", { dockerfile: FILES.dockerfile.replace(/bash \/fetch\/fetch-toolchains\.sh node/, "true") }, /fetch-toolchains/],
    ["a whole directory in the context", { dockerignore: FILES.dockerignore.replace("!images/fetch-toolchains.sh", "!images/") }, /\.dockerignore allows/],
    ["no deny-all first", { dockerignore: FILES.dockerignore.replace(/^\*$/m, "") }, /must start by excluding everything/],
    ["an extra file allowed", { dockerignore: `${FILES.dockerignore}!packages/mirrors/src/catalog.ts\n` }, /\.dockerignore allows/],
    ["a COPY the context lacks", { dockerfile: FILES.dockerfile.replace("packages/mirrors/src/network.ts /opt", "packages/mirrors/src/network.ts packages/mirrors/src/configs.ts /opt") }, /\.dockerignore allows/],
    ["a glob COPY", { dockerfile: FILES.dockerfile.replace("packages/mirrors/src/network.ts /opt", "packages/mirrors/src/*.ts /opt"), dockerignore: FILES.dockerignore.replace("!packages/mirrors/src/network.ts", "!packages/mirrors/src/*.ts") }, /a directory or glob/],
    ["ADD", { dockerfile: FILES.dockerfile.replace("COPY --chown=0:0 --chmod=0644 packages", "ADD packages") }, /ADD is not used/],
    ["the server imports a file it doesn't ship", { sources: { ...FILES.sources, "cache-mirror-server.ts": `import { ORG } from "@sdrr/shared";\n${FILES.sources["cache-mirror-server.ts"]}` } }, /imports @sdrr\/shared/],
    ["a value import of configs.ts", { sources: { ...FILES.sources, "cache-mirror.ts": FILES.sources["cache-mirror.ts"]!.replace('import type { CacheMirrorSettings } from "./configs.ts";', 'import { renderConfig } from "./configs.ts";') } }, /cache-mirror\.ts imports \.\/configs\.ts/],
    ["another config path", { dockerfile: FILES.dockerfile.replace('"/etc/sdrr/cache-mirror.json"]', '"/tmp/c.json"]') }, /CMD must run the server/],
  ];
  for (const [name, over, want] of cases) {
    const p = cacheMirrorImageProblems({ ...FILES, ...over }, cache.user);
    assert.ok(p.some((x) => want.test(x)), `${name}: ${JSON.stringify(p)}`);
  }
});
