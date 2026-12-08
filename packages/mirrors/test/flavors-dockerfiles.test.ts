/**
 * Static checks on images/: the flavor contract, and every Dockerfile's pins,
 * users and download hygiene, plus agreement between the images and the
 * mirror table. Building and running the images is tested separately
 * (images/test-flavors-runtime.sh, test/runtime.test.ts).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FLAVORS, JOB_USER } from "@sdrr/shared";
import { JOB_ENV, VERDACCIO_IMAGE, flavorContractProblems, flavorImage, jitConfigFiles, mirrorCatalog, parseFlavorContract } from "../src/index.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const IMAGES = join(REPO, "images");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
const contractText = read("images/flavors.json");
const contract = parseFlavorContract(contractText);

import { instructions } from "./dockerfile-lib.ts";
export { instructions };

const DIGEST_REF = /@sha256:[0-9a-f]{64}$/;

/** Every hygiene problem in one Dockerfile ([] = clean). */
export function dockerfileProblems(text: string): string[] {
  const p: string[] = [];
  const ins = instructions(text);
  const argDefaults = new Map<string, string>();
  const stages = new Set<string>();
  for (const { op, args } of ins) {
    if (op === "ARG") {
      const [k, v] = args.split("=");
      if (v !== undefined) argDefaults.set(k!.trim(), v.trim());
    }
    if (op === "FROM") {
      const [ref, as, name] = args.split(/\s+/);
      const resolved = ref!.replace(/^\$\{(\w+)\}$/, (_, k: string) => argDefaults.get(k) ?? `<unset ${k}>`);
      // `scratch` is Docker's reserved empty base, never pulled (the named-context
      // placeholder stages of the wp-e2e flavor use it).
      if (!stages.has(resolved) && !DIGEST_REF.test(resolved) && resolved !== "scratch") p.push(`FROM ${ref} is not pinned by digest`);
      if (as?.toUpperCase() === "AS" && name) stages.add(name);
    }
    if (op === "ADD" && /https?:\/\//.test(args)) p.push("ADD from a URL (unverified download)");
    if (op === "RUN" && /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(args)) p.push("RUN pipes a download into a shell");
    // A download = curl/wget given a URL (a package NAME in an apt list isn't one).
    if (op === "RUN" && /\b(curl|wget)\b[^;&|]*\b(https?|ftp):\/\//.test(args) && !/fetch-toolchains\.sh/.test(args)) p.push("RUN downloads outside the verifying fetch script");
    if (op === "RUN" && /add-apt-repository|apt-key\b/.test(args)) p.push("adds an apt repository or key");
    if (op === "RUN" && /npm (i|install)\s+-g\b/.test(args)) p.push("global npm install without a pinned hash (use corepack +sha512)");
    if (op === "RUN" && /corepack install/.test(args)) {
      for (const spec of args.match(/\b(pnpm|yarn)@[^\s;&|]+/g) ?? []) {
        if (!/@\d+\.\d+\.\d+\+sha512\.[0-9a-f]{128}$/.test(spec)) p.push(`corepack install ${spec} without +sha512`);
      }
    }
  }
  if (/^#\s*syntax=/m.test(text)) p.push("a # syntax= line pulls an unpinned frontend image");
  return p;
}

/** The final USER of each target stage in a multi-stage file. */
function stageUsers(text: string): Map<string, string> {
  const users = new Map<string, string>();
  let stage = "";
  for (const { op, args } of instructions(text)) {
    if (op === "FROM") stage = args.split(/\s+/)[2] ?? "";
    if (op === "USER") users.set(stage, args.trim());
  }
  return users;
}

test("flavor contract: valid, matches the shared constants", () => {
  assert.deepEqual(flavorContractProblems(JSON.parse(contractText)), []);
  assert.equal(contract.user, JOB_USER);
  assert.deepEqual(contract.flavors.map((f) => f.name), [...FLAVORS]);
});

test("flavor contract: each broken field is caught (negative cases)", () => {
  const base = JSON.parse(contractText);
  const bad = (mut: (c: any) => void) => { const c = structuredClone(base); mut(c); return flavorContractProblems(c); };
  const cases: Array<[(c: any) => void, RegExp]> = [
    [(c) => { c.user = "1000:1000"; }, /never a possible host account/],
    [(c) => { c.configDir = "/etc"; }, /configDir/],
    [(c) => { c.runnerCommand = ["/home/runner/run.sh", "--jitconfig", "x"]; }, /--jitconfig/],
    [(c) => { c.flavors[1].label = "node"; }, /label must be img-node/],
    [(c) => { c.flavors[0].label = "img-base"; }, /base carries no label/],
    [(c) => { c.flavors[2].digest = "sha256:short"; }, /digest/],
    [(c) => { c.flavors.pop(); }, /exactly base, node, php, wp, wp-e2e/],
    [(c) => { c.flavors[4].image = "sdrr-wp"; }, /wp-e2e: image must be sdrr-<name>/],
    [(c) => { c.flavors[1].image = "sdrr-Node"; }, /node: image must be sdrr-<name>/],
    [(c) => { c.extra = 1; }, /unknown key extra/],
    [(c) => { c.jitConfigFiles = ["../x"]; }, /dot-file/],
    [(c) => { delete c.pinnedRunnerVersion; }, /pinnedRunnerVersion must be x\.y\.z/],
    [(c) => { c.pinnedRunnerVersion = "2.338"; }, /pinnedRunnerVersion must be x\.y\.z/],
    [(c) => { c.runnerVersion = "2.338.2"; c.pinnedRunnerVersion = "2.338.10"; }, /can't be newer than runnerVersion/],
  ];
  for (const [mut, want] of cases) {
    const problems = bad(mut);
    assert.ok(problems.some((x) => want.test(x)), `${want} in ${JSON.stringify(problems)}`);
  }
});

test("flavor contract: pinnedRunnerVersion may lag runnerVersion (between the runner PR and the digest PR)", () => {
  const c = structuredClone(JSON.parse(contractText));
  c.runnerVersion = "2.339.0"; c.pinnedRunnerVersion = "2.338.2";
  assert.deepEqual(flavorContractProblems(c), []);
  c.runnerVersion = "2.10.0"; c.pinnedRunnerVersion = "2.9.0";
  assert.deepEqual(flavorContractProblems(c), [], "numeric, not string, ordering");
});

test("flavorImage: refuses until a digest is pinned, then returns the pinned ref", () => {
  const unpinned = structuredClone(contract);
  for (const f of unpinned.flavors) f.digest = null;
  assert.deepEqual(flavorContractProblems(unpinned), [], "null is a valid contract: just not runnable");
  for (const n of FLAVORS) assert.throws(() => flavorImage(unpinned, n), /no pinned digest/, n);
  const pinned = structuredClone(unpinned);
  pinned.flavors[1]!.digest = "sha256:" + "f".repeat(64);
  assert.equal(flavorImage(pinned, "node"), `ghcr.io/saturday-drive/sdrr-node@sha256:${"f".repeat(64)}`);
});

test("images/flavors.json: every pinned flavor has a well-formed, distinct digest; an unpinned one has no image ref (the agent runs base by default)", () => {
  const pinned = contract.flavors.filter((f) => f.digest !== null);
  // base, node and php were pinned first; the others get theirs from a
  // person's first-pin PR (MANUAL-CHECKLIST 6.3), so which are pinned is read.
  for (const n of ["base", "node", "php"]) assert.ok(pinned.some((f) => f.name === n), `${n} is pinned`);
  for (const f of pinned) {
    assert.match(f.digest ?? "", /^sha256:[0-9a-f]{64}$/, `${f.name} has a published digest`);
    assert.equal(flavorImage(contract, f.name), `ghcr.io/saturday-drive/${f.image}@${f.digest}`);
  }
  // Not runnable while null: no image ref at all (the agent refuses the flavor).
  for (const f of contract.flavors.filter((x) => x.digest === null)) assert.throws(() => flavorImage(contract, f.name), /no pinned digest/, f.name);
  for (const n of ["wp", "wp-e2e"] as const) {
    const unpinned = structuredClone(contract);
    for (const f of unpinned.flavors) if (f.name === n) f.digest = null;
    assert.throws(() => flavorImage(unpinned, n), /no pinned digest/, `${n} with a null digest`);
  }
  const digests = pinned.map((f) => f.digest);
  assert.equal(new Set(digests).size, digests.length, "no digest pasted twice");
  // Each flavor is a matrix entry of the publish job (the digest comes from that
  // job; the key is a job-output identifier, so "-" becomes "_").
  const wf = read(".github/workflows/images.yml");
  for (const f of contract.flavors) assert.match(wf, new RegExp(`- \\{ name: ${f.image}, key: ${f.name.replaceAll("-", "_")}, file: images/flavors\\.Dockerfile, target: ${f.target},`), f.name);
});

test("JIT config: exactly the expected files, base64 only (fail closed)", () => {
  const b64 = (s: string) => btoa(s);
  const good = { ".runner": b64("{}"), ".credentials": b64("{}"), ".credentials_rsaparams": b64("{}") };
  const files = jitConfigFiles(contract, good);
  assert.deepEqual(files.map(([n]) => n), [".credentials", ".credentials_rsaparams", ".runner"]);
  assert.equal(new TextDecoder().decode(files[0]![1]), "{}");
  assert.throws(() => jitConfigFiles(contract, { ".runner": b64("{}") }), /expected exactly/);
  assert.throws(() => jitConfigFiles(contract, { ...good, "../../etc/passwd": b64("x") }), /expected exactly/);
  assert.throws(() => jitConfigFiles(contract, { ...good, ".runner": "not base64!" }), /not base64/);
  assert.throws(() => jitConfigFiles(contract, { ...good, ".runner": "" }), /not base64/);
  assert.throws(() => jitConfigFiles(contract, "string"), /not an object/);
});

const dockerfiles = ["images/flavors.Dockerfile", ...readdirSync(join(IMAGES, "mirrors")).filter((f) => f.endsWith(".Dockerfile")).map((f) => `images/mirrors/${f}`)];

test("every Dockerfile under images/ is clean: pinned FROMs, no unverified downloads", () => {
  for (const f of dockerfiles) assert.deepEqual(dockerfileProblems(read(f)), [], f);
});

test("dockerfile checker catches each problem (negative cases)", () => {
  const cases: Array<[string, RegExp]> = [
    ["FROM ubuntu:24.04\n", /not pinned by digest/],
    ["ARG B=ubuntu:noble\nFROM ${B}\n", /not pinned by digest/],
    ["FROM scratchy AS x\n", /not pinned by digest/],
    ["FROM scratch:latest\n", /not pinned by digest/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nADD https://example.com/x /x\n", /ADD from a URL/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN curl -fsSL https://get.example | sh\n", /pipes a download/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN curl -fsSLo /x https://example.com/x\n", /outside the verifying fetch script/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN apt-get install -y curl && wget -q http://example.com/x\n", /outside the verifying fetch script/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN corepack install -g yarn@1.22.22;\n", /without \+sha512/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN add-apt-repository ppa:x/y\n", /apt repository/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN npm install -g pnpm\n", /global npm install/],
    ["FROM x@sha256:" + "a".repeat(64) + "\nRUN corepack install -g pnpm@9.15.0\n", /without \+sha512/],
    ["# syntax=docker/dockerfile:1\nFROM x@sha256:" + "a".repeat(64) + "\n", /syntax=/],
  ];
  for (const [text, want] of cases) {
    const problems = dockerfileProblems(text);
    assert.ok(problems.some((x) => want.test(x)), `${want} in ${JSON.stringify(problems)}`);
  }
  // The empty `scratch` base is never pulled: no digest needed.
  assert.deepEqual(dockerfileProblems("FROM scratch AS ctx\nFROM x@sha256:" + "a".repeat(64) + "\nCOPY --from=ctx / /x\n"), []);
  // A package name in an apt list is not a download.
  assert.deepEqual(dockerfileProblems("FROM x@sha256:" + "a".repeat(64) + "\nRUN apt-get install -y curl gnupg\n"), []);
  // Continuation lines are joined, so a split command can't hide.
  assert.ok(dockerfileProblems("FROM x@sha256:" + "a".repeat(64) + "\nRUN set -e; \\\n  curl -fsSL https://x \\\n  | bash\n").some((x) => /pipes/.test(x)));
});

test("flavors: every target ends as the job user, mirrors as their own non-root user", () => {
  const users = stageUsers(read("images/flavors.Dockerfile"));
  for (const f of FLAVORS) assert.equal(users.get(f), JOB_USER, `target ${f}`);
  const catalog = Object.fromEntries(mirrorCatalog().map((m) => [m.name, m]));
  assert.equal([...stageUsers(read("images/mirrors/unbound.Dockerfile")).values()].at(-1), catalog.dns!.user);
  assert.equal([...stageUsers(read("images/mirrors/apt-cacher-ng.Dockerfile")).values()].at(-1), catalog.apt!.user);
  assert.equal([...stageUsers(read("images/mirrors/verdaccio.Dockerfile")).values()].at(-1), catalog.npm!.user);
  // Every catalog image we build has its Dockerfile.
  for (const m of Object.values(catalog)) if (m.image.dockerfile) assert.ok(dockerfiles.includes(m.image.dockerfile), m.image.dockerfile);
});

test("verdaccio: our image builds on exactly the pinned upstream, and hands its storage to the mirror uid", () => {
  const t = read("images/mirrors/verdaccio.Dockerfile");
  assert.ok(t.includes(`ARG BASE_IMAGE=${VERDACCIO_IMAGE.ref}@${VERDACCIO_IMAGE.digest}\n`), "BASE_IMAGE must equal VERDACCIO_IMAGE");
  const uid = mirrorCatalog().find((m) => m.name === "npm")!.user;
  assert.ok(t.includes(`chown ${uid} /verdaccio/storage`), "storage owned by the mirror uid");
});

/** Ways a build could un-block runner self-update: hand /home/runner (or any of it) to a non-root owner. */
export function selfUpdateSwitches(text: string): number {
  let n = 0;
  for (const { op, args } of instructions(text)) {
    if (op === "ARG" && /SELF_UPDATE/i.test(args)) n++;
    if (op === "RUN" && /\bchown\b[^;&|]*\b(?!root:root\b|0:0\b)[\w.-]+:[\w.-]+\s+\/home\/runner(\/(?!_work\b|_diag\b|_cfg\b)[^\s;]*)?(\s|;|$)/.test(args)) n++;
    if (op === "RUN" && /\bchmod\b[^;&|]*\b(?:[0-7]?[0-7][2367][0-7]|[0-7]?[0-7][0-7][2367]|[ugoa]*\+[rwxX]*w)\b[^;&|]*\/home\/runner(\s|\/bin|;|$)/.test(args)) n++;
  }
  return n;
}

test("self-update switch detector catches each way to un-block it (negative cases)", () => {
  const pre = "FROM x@sha256:" + "a".repeat(64) + "\n";
  for (const bad of [
    "ARG SDRR_BLOCK_SELF_UPDATE=true\n",
    "RUN chown -R 61000:61000 /home/runner\n",
    "RUN chown -R runner:runner /home/runner/bin\n",
    "RUN chmod -R 777 /home/runner\n",
    "RUN chmod -R go+w /home/runner\n",
  ]) assert.ok(selfUpdateSwitches(pre + bad) > 0, bad);
  for (const fine of [
    "RUN chown -R root:root /home/runner; chmod -R go-w /home/runner\n",
    "RUN install -d -o 61000 -g 61000 -m 0700 /home/runner/_work\n",
    "RUN chown 61000:61000 /home/runner/_work\n",
    "RUN chmod 0755 /home/runner\n",
  ]) assert.equal(selfUpdateSwitches(pre + fine), 0, fine);
});

test("flavors: the hardening steps are present in the Dockerfile", () => {
  const t = read("images/flavors.Dockerfile");
  assert.match(t, /apt-get purge -y --auto-remove sudo/);
  assert.match(t, /rm -f \/etc\/sudoers/);
  assert.match(t, /usermod -u 61000 -g 61000 -G ""/);
  // Self-update is blocked unconditionally: the runner files are root's and
  // not writable by others, with no build switch that could turn it off.
  // (The runtime test checks the result in a built image.)
  assert.match(t, /^\s*chown -R root:root \/home\/runner; chmod -R go-w \/home\/runner; \\$/m);
  assert.doesNotMatch(t, /SELF_UPDATE/);
  assert.equal(selfUpdateSwitches(t), 0);
  // A setuid/setgid strip right before USER in every target.
  const strips = t.match(/find \/ -xdev \\\( -perm -4000 -o -perm -2000 \\\) -type f -exec chmod ug-s \{\} \+/g) ?? [];
  assert.equal(strips.length, FLAVORS.length);
  // Links for every JIT config file the contract names.
  for (const f of contract.jitConfigFiles) assert.ok(t.includes(f), f);
  assert.match(t, /for f in \.runner \.credentials \.credentials_rsaparams; do ln -s "_cfg\/\$f"/);
});

test("flavors: the baked mirror env equals the mirror table (one source of truth)", () => {
  const t = read("images/flavors.Dockerfile");
  for (const [k, v] of Object.entries(JOB_ENV)) assert.ok(t.includes(`${k}=${v}`), `${k}=${v}`);
});

test("flavors: Node and Composer pins are full SHA-256 values and the runner version matches", () => {
  const t = read("images/flavors.Dockerfile");
  for (const k of ["NODE24_SHA256_X64", "NODE24_SHA256_ARM64", "NODE22_SHA256_X64", "NODE22_SHA256_ARM64", "COMPOSER_SHA256", "WPCLI_SHA256", "GH_SHA256_AMD64", "GH_SHA256_ARM64"]) {
    assert.match(t, new RegExp(`ARG ${k}=[0-9a-f]{64}\\n`), k);
  }
  assert.match(t, new RegExp(`actions-runner:${contract.runnerVersion.replace(/\./g, "\\.")}@sha256:`));
  // gh comes only through the verifying fetch, for the build's own arch.
  assert.match(t, /bash \/fetch\/fetch-toolchains\.sh gh "\$GH_VERSION" "\$\{TARGETARCH:-amd64\}" "\$sgh" \/out\/gh;/);
  assert.match(t, /^COPY --from=fetch \/out\/gh \/usr\/local\/bin\/gh$/m);
});

/** Problems with the read-only tool cache wiring in flavors.Dockerfile ([] = as designed). */
export function toolcacheProblems(text: string): string[] {
  const p: string[] = [];
  // One fixed cache root, set where every flavor inherits it (the base ENV).
  const roots = [...text.matchAll(/RUNNER_TOOL_CACHE=(\S+)/g)].map((m) => m[1]);
  if (roots.length !== 1 || roots[0] !== "/opt/hostedtoolcache") p.push(`RUNNER_TOOL_CACHE must be set once, to /opt/hostedtoolcache (got ${JSON.stringify(roots)})`);
  // Each baked Node is registered from its verified install, and checked.
  const stageOf = (re: RegExp): string | null => {
    let stage = "";
    for (const { op, args } of instructions(text)) {
      if (op === "FROM") stage = args.split(/\s+/)[2] ?? "";
      if (op === "RUN" && re.test(args)) return stage;
    }
    return null;
  };
  for (const [dir, stage] of [["/opt/node24", "base"], ["/opt/node22", "node"]] as const) {
    const re = new RegExp(`toolcache\\.sh add /opt/hostedtoolcache node "\\$\\{v#v\\}" "\\$\\{TARGETARCH:-amd64\\}" ${dir};[^;]*toolcache\\.sh verify /opt/hostedtoolcache`);
    const got = stageOf(re);
    if (got !== stage) p.push(`${dir} must be added to the tool cache and verified in the ${stage} stage (found in ${got ?? "no stage"})`);
  }
  // The cache is never handed to the job user.
  // Any chown/chgrp/chmod of it, or an install with an owner, group or mode:
  // only toolcache.sh writes there (root, 0755/0644), checked by its verify.
  if (/\b(chown|chgrp|chmod)\b[^;&|]*\/opt\/hostedtoolcache/.test(text) || /\binstall\b[^;&|]*\s-[ogm]\s*\S+[^;&|]*\/opt\/hostedtoolcache/.test(text)) p.push("the tool cache's owner or modes are changed: it must stay root's and read-only");
  // Nothing may point setup-* somewhere writable instead.
  if (/\b(RUNNER_TOOLSDIRECTORY|AGENT_TOOLSDIRECTORY)=/.test(text)) p.push("RUNNER_TOOLSDIRECTORY / AGENT_TOOLSDIRECTORY set: one cache root only");
  return p;
}

test("flavors: the read-only tool cache is wired as designed", () => {
  assert.deepEqual(toolcacheProblems(read("images/flavors.Dockerfile")), []);
});

test("tool cache checker catches each deviation (negative cases)", () => {
  const t = read("images/flavors.Dockerfile");
  const cases: Array<[string, RegExp]> = [
    [t.replace("RUNNER_TOOL_CACHE=/opt/hostedtoolcache", "RUNNER_TOOL_CACHE=/tmp/toolcache"), /must be set once, to \/opt\/hostedtoolcache/],
    [t.replace("RUNNER_TOOL_CACHE=/opt/hostedtoolcache", "RUNNER_TOOL_CACHE=/opt/hostedtoolcache \\\n    RUNNER_TOOL_CACHE=/opt/hostedtoolcache"), /must be set once/],
    [t.replace(/"\$\{TARGETARCH:-amd64\}" \/opt\/node22;/, '"${TARGETARCH:-amd64}" /opt/node22; true;'), /\/opt\/node22 must be added/],
    [t.replace(/bash \/sdrr\/toolcache\.sh add \/opt\/hostedtoolcache node "\$\{v#v\}" "\$\{TARGETARCH:-amd64\}" \/opt\/node24;/, ""), /\/opt\/node24 must be added/],
    [t.replace("ENV RUNNER_TOOL_CACHE", "ENV X") + "\nRUN chown -R 61000:61000 /opt/hostedtoolcache\n", /must stay root's/],
    [t + "\nRUN chmod -R a+w /opt/hostedtoolcache\n", /must stay root's/],
    [t + "\nRUN chown -R runner /opt/hostedtoolcache/node\n", /must stay root's/],
    [t + "\nRUN chown 61001:61001 /opt/hostedtoolcache\n", /must stay root's/],
    [t + "\nRUN chgrp -R 61000 /opt/hostedtoolcache\n", /must stay root's/],
    [t + "\nRUN install -d -o 61000 /opt/hostedtoolcache/node/20.0.0\n", /must stay root's/],
    [t + "\nENV AGENT_TOOLSDIRECTORY=/tmp/tools\n", /one cache root only/],
  ];
  for (const [text, want] of cases) {
    assert.notEqual(text, t, `mutation for ${want} changed nothing`);
    assert.ok(toolcacheProblems(text).some((x) => want.test(x)), `${want} in ${JSON.stringify(toolcacheProblems(text))}`);
  }
});

/**
 * Where one pin is written in more than one file, every copy must agree
 * ([] = they do). `dockerfiles` maps path -> text for every Dockerfile under
 * images/; `runtimeTest` is images/test-flavors-runtime.sh, whose expected
 * versions are written out by hand so it checks the built image independently.
 */
export function crossFilePinProblems(dockerfiles: Record<string, string>, runtimeTest: string): string[] {
  const p: string[] = [];
  // One Ubuntu base for every image we build on Ubuntu (tag and digest).
  const ubuntu = new Set<string>();
  for (const [path, text] of Object.entries(dockerfiles)) {
    for (const m of text.matchAll(/^ARG \w+=(ubuntu:[^\s@]+@sha256:[0-9a-f]{64})$/gm)) ubuntu.add(`${m[1]}`);
    if (/^ARG \w+=ubuntu:[^\s@]+$/m.test(text)) p.push(`${path}: Ubuntu base without a digest`);
  }
  if (ubuntu.size > 1) p.push(`Ubuntu base differs between images: ${[...ubuntu].join(", ")}`);
  // Toolchain versions: the runtime test expects exactly what the Dockerfile pins.
  const flavors = dockerfiles["images/flavors.Dockerfile"] ?? "";
  const arg = (k: string) => new RegExp(`^ARG ${k}=(\\S+)$`, "m").exec(flavors)?.[1];
  const want: Array<[string, RegExp]> = [
    ["NODE24_VERSION", /'node --version' '(v[\d.]+)'/],
    ["NODE22_VERSION", /'\/opt\/node22\/bin\/node --version' '(v[\d.]+)'/],
    ["COMPOSER_VERSION", /'Composer version ([\d.]+)'/],
    ["WPCLI_VERSION", /'WP-CLI ([\d.]+)'/],
    ["GH_VERSION", /'gh --version \| head -1 \| cut -d" " -f3' '([\d.]+)'/],
  ];
  for (const [k, re] of want) {
    const pinned = arg(k), expected = re.exec(runtimeTest)?.[1];
    if (!pinned || !expected || pinned !== expected) p.push(`${k}: Dockerfile ${pinned ?? "missing"}, test-flavors-runtime.sh expects ${expected ?? "nothing"}`);
  }
  // The tool cache entries the runtime test expects are the pinned Node versions.
  const tcExpected = [...new Set([...runtimeTest.matchAll(/\.\/node\/([\d.]+)\/ARCH/g)].map((m) => `v${m[1]}`))].sort();
  const tcPinned = [arg("NODE22_VERSION"), arg("NODE24_VERSION")].filter((v): v is string => !!v).sort();
  if (tcExpected.join(" ") !== tcPinned.join(" ")) p.push(`tool cache: Dockerfile pins ${tcPinned.join(" ")}, test-flavors-runtime.sh expects entries for ${tcExpected.join(" ") || "nothing"}`);
  // The php flavor's version list (a quoted word list, so not matched by `arg`).
  const versions = /^ARG PHP_VERSIONS="([^"]*)"$/m.exec(flavors)?.[1];
  const expectedVersions = /^\tphp_versions='([^']*)'$/m.exec(runtimeTest)?.[1];
  if (!versions || versions !== expectedVersions) p.push(`PHP_VERSIONS: Dockerfile "${versions ?? "missing"}", test-flavors-runtime.sh expects "${expectedVersions ?? "nothing"}"`);
  return p;
}

const allDockerfiles = () => Object.fromEntries(
  ["images/flavors.Dockerfile", ...readdirSync(join(IMAGES, "mirrors")).filter((f) => f.endsWith(".Dockerfile")).map((f) => `images/mirrors/${f}`)]
    .map((p) => [p, read(p)]));

test("pins written in several files agree: one Ubuntu base, and the runtime test expects the pinned versions", () => {
  assert.deepEqual(crossFilePinProblems(allDockerfiles(), read("images/test-flavors-runtime.sh")), []);
});

test("cross-file pin checker catches each disagreement (negative cases)", () => {
  const files = allDockerfiles();
  const rt = read("images/test-flavors-runtime.sh");
  const unbound = files["images/mirrors/unbound.Dockerfile"]!;
  const otherUbuntu = "ubuntu:noble-20990101@sha256:" + "a".repeat(64);
  const cases: Array<[Record<string, string>, string, RegExp]> = [
    [{ ...files, "images/mirrors/unbound.Dockerfile": unbound.replace(/ubuntu:\S+/, otherUbuntu) }, rt, /Ubuntu base differs/],
    [{ ...files, "images/mirrors/unbound.Dockerfile": unbound.replace(/(ubuntu:[^\s@]+)@sha256:[0-9a-f]{64}/, "$1") }, rt, /without a digest/],
    [files, rt.replace(/'node --version' 'v[\d.]+'/, "'node --version' 'v24.0.0'"), /NODE24_VERSION/],
    [files, rt.replace(/(cut -d" " -f3' )'[\d.]+'/, "$1'2.0.0'"), /GH_VERSION/],
    [{ ...files, "images/flavors.Dockerfile": files["images/flavors.Dockerfile"]!.replace(/^ARG GH_VERSION=.*$/m, "ARG GH_VERSION=2.0.0") }, rt, /GH_VERSION/],
    [files, rt.replaceAll("./node/22.23.5/ARCH", "./node/22.0.0/ARCH"), /tool cache: Dockerfile pins/],
    [{ ...files, "images/flavors.Dockerfile": files["images/flavors.Dockerfile"]!.replace(/^ARG NODE24_VERSION=.*$/m, "ARG NODE24_VERSION=v24.0.1") }, rt, /tool cache: Dockerfile pins/],
    [files, rt.replace(/(\/opt\/node22\/bin\/node --version' )'v[\d.]+'/, "$1'v22.0.0'"), /NODE22_VERSION/],
    [files, rt.replace(/Composer version [\d.]+/, "Composer version 2.0.0"), /COMPOSER_VERSION/],
    [files, rt.replace(/WP-CLI [\d.]+/, "WP-CLI 2.0.0"), /WPCLI_VERSION/],
    [files, rt.replace(/^\tphp_versions=.*$/m, "\tphp_versions='8.1 8.2 8.3 8.4 8.5'"), /PHP_VERSIONS/],
    [{ ...files, "images/flavors.Dockerfile": files["images/flavors.Dockerfile"]!.replace(/^ARG PHP_VERSIONS=.*$/m, 'ARG PHP_VERSIONS="8.0 8.1 8.2 8.3 8.4"') }, rt, /PHP_VERSIONS/],
    [{ ...files, "images/flavors.Dockerfile": files["images/flavors.Dockerfile"]!.replace(/^ARG COMPOSER_VERSION=.*$/m, "") }, rt, /COMPOSER_VERSION: Dockerfile missing/],
  ];
  for (const [f, r, want] of cases) assert.ok(crossFilePinProblems(f, r).some((p) => want.test(p)), String(want));
});

test("committed keyrings: fingerprint lists are well-formed", () => {
  const fprs = read("images/keys/nodejs-release-keys.fingerprints").trim().split("\n");
  assert.ok(fprs.length >= 5);
  for (const f of fprs) assert.match(f, /^[0-9A-F]{40}$/);
  assert.equal(read("images/keys/composer-release-key.fingerprint").trim(), "161DFBE342889F01DDAC4E61CBB3D576F2A0946F");
  assert.equal(read("images/keys/wp-cli-release-key.fingerprint").trim(), "63AF7AA15067C05616FDDD88A3A2E8F226F0BC06");
  assert.equal(read("images/keys/ondrej-php-ppa-key.fingerprint").trim(), "B8DC7E53946656EFBCE4C1DD71DAEAAB4AD4CAB6");
  for (const k of ["wp-cli-release-key.asc", "ondrej-php-ppa-key.asc"]) assert.match(read(`images/keys/${k}`), /^-----BEGIN PGP PUBLIC KEY BLOCK-----/, k);
  assert.match(read("images/keys/nodejs-release-keys.asc"), /^-----BEGIN PGP PUBLIC KEY BLOCK-----/);
});
