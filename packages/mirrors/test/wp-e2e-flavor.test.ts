/**
 * Static checks on the wp-e2e flavor (docs/WP-TESTING.md 2.5): the E2E
 * toolkit's lockfile (images/wp-e2e/toolkit.package-lock.json) against the
 * reviewed snapshot's package.json (wp/e2e/toolkit), the Cypress and Chrome
 * pins, the Dockerfile's e2e stages and the CI wiring. Each rule checker has
 * negative cases. The scripts are tested by images/test-fetch-e2e.sh and
 * images/test-wp-e2e-setup.sh; the built image by images/test-flavors-runtime.sh
 * and images/test-wp-e2e-smoke.sh (real Cypress runs against WordPress).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");
const PKG = JSON.parse(read("wp/e2e/toolkit/package.json")) as Record<string, unknown>;
const LOCK = JSON.parse(read("images/wp-e2e/toolkit.package-lock.json")) as Record<string, unknown>;
const DOCKERFILE = read("images/flavors.Dockerfile");

/**
 * The packages in the lock that carry an install script. None of them runs
 * (the image installs with --ignore-scripts), but a NEW one is worth a look
 * in review: what did it want to do at install time, and does the toolkit
 * still work without it? The root entry is the toolkit itself (its
 * postinstall copies config into a project).
 *   canvas     native addon (node-pre-gyp download): NOT built, so the
 *              toolkit's PDF visual-regression tasks can't run on the rack
 *   cypress    downloads its binary: the image bakes it instead
 *   node       the peer `node` package: omitted (--omit=peer)
 *   fs-ext-extra-prebuilt, fsevents   optional / dev: omitted
 */
export const EXPECTED_INSTALL_SCRIPTS = ["", "node_modules/canvas", "node_modules/cypress", "node_modules/fs-ext-extra-prebuilt", "node_modules/fsevents", "node_modules/node"];

/** Peer-only packages (npm would install them; the image omits them). */
export const EXPECTED_PEER_ONLY = ["node_modules/@types/cypress", "node_modules/node", "node_modules/node-bin-setup"];

type Entry = Record<string, unknown>;
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

/** Numeric x.y.z comparison (no pre-release tags expected in this lock). */
function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map(Number), pb = b.split(/[.+-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Every reason the lockfile isn't the reviewed, registry-only, integrity-checked tree for this package.json ([] = fine). */
export function lockProblems(pkg: Record<string, unknown>, lock: Record<string, unknown>): string[] {
  const p: string[] = [];
  if (lock.lockfileVersion !== 3) p.push(`lockfileVersion ${String(lock.lockfileVersion)}, want 3`);
  if (lock.name !== pkg.name || lock.version !== pkg.version) p.push("lock name/version differ from package.json");
  const pkgs = lock.packages as Record<string, Entry> | undefined;
  if (!pkgs || typeof pkgs !== "object") return [...p, "no packages map"];
  const root = pkgs[""];
  if (!root) return [...p, "no root entry"];
  // npm ci refuses a lock out of sync with package.json; this says why, in CI, before any build.
  // npm writes the root's dependency maps sorted by name: compare as sets of name -> range.
  const sorted = (o: unknown) => JSON.stringify(Object.entries((o ?? {}) as Record<string, string>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  for (const f of DEP_FIELDS) {
    if (sorted(root[f]) !== sorted(pkg[f])) p.push(`root ${f} differ from wp/e2e/toolkit/package.json (re-run images/wp-e2e/lock-toolkit.sh)`);
  }
  for (const [k, v] of Object.entries(pkgs)) {
    if (k === "") continue;
    if (!k.startsWith("node_modules/")) { p.push(`${k}: not under node_modules/ (a workspace or file: dependency)`); continue; }
    if (v.link) { p.push(`${k}: a link`); continue; }
    if (typeof v.resolved !== "string" || !v.resolved.startsWith("https://registry.npmjs.org/")) p.push(`${k}: resolved ${String(v.resolved)} is not the public npm registry`);
    if (typeof v.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(v.integrity)) p.push(`${k}: no sha512 integrity`);
    if (typeof v.version !== "string" || !/^\d+\.\d+\.\d+/.test(v.version)) p.push(`${k}: no exact version`);
  }
  const scripts = Object.entries(pkgs).filter(([, v]) => v.hasInstallScript).map(([k]) => k).sort();
  if (JSON.stringify(scripts) !== JSON.stringify(EXPECTED_INSTALL_SCRIPTS)) p.push(`install-script packages ${JSON.stringify(scripts)}, reviewed list ${JSON.stringify(EXPECTED_INSTALL_SCRIPTS)}: review the new one, then update EXPECTED_INSTALL_SCRIPTS`);
  const peers = Object.entries(pkgs).filter(([, v]) => v.peer).map(([k]) => k).sort();
  if (JSON.stringify(peers) !== JSON.stringify(EXPECTED_PEER_ONLY)) p.push(`peer-only packages ${JSON.stringify(peers)}, want ${JSON.stringify(EXPECTED_PEER_ONLY)}`);
  // The toolkit's yarn `resolutions` are security floors; npm ignores that
  // field, so every copy in the npm tree must be at least that version.
  for (const [name, floor] of Object.entries((pkg.resolutions ?? {}) as Record<string, string>)) {
    const copies = Object.entries(pkgs).filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`));
    if (!copies.length) p.push(`resolution ${name}: not in the lock at all`);
    for (const [k, v] of copies) if (cmpVersion(String(v.version), floor) < 0) p.push(`${k}@${String(v.version)} is below the toolkit's resolution ${floor}`);
  }
  return p;
}

const argOf = (name: string): string => {
  const m = new RegExp(`^ARG ${name}=(\\S+)$`, "m").exec(DOCKERFILE);
  assert.ok(m, `ARG ${name} in images/flavors.Dockerfile`);
  return m[1]!;
};

/** The instructions of one stage (FROM ... AS <name> up to the next FROM). */
function stage(name: string): Array<{ op: string; args: string }> {
  const all = instructions(DOCKERFILE);
  const i = all.findIndex((x) => x.op === "FROM" && new RegExp(`\\sAS ${name}$`).test(x.args));
  assert.ok(i >= 0, `stage ${name}`);
  const j = all.findIndex((x, n) => n > i && x.op === "FROM");
  return all.slice(i, j < 0 ? undefined : j);
}

test("toolkit lockfile: matches the snapshot's package.json, registry-only, sha512 everywhere, reviewed install scripts", () => {
  assert.deepEqual(lockProblems(PKG, LOCK), []);
});

test("toolkit lockfile checker: each problem is caught (negative cases)", () => {
  const mut = (f: (pkg: any, lock: any) => void) => { const pkg = structuredClone(PKG) as any, lock = structuredClone(LOCK) as any; f(pkg, lock); return lockProblems(pkg, lock); };
  const cases: Array<[(pkg: any, lock: any) => void, RegExp]> = [
    [(pkg) => { pkg.dependencies.cypress = "^15.0.0"; }, /root dependencies differ/],
    [(pkg) => { pkg.dependencies["left-pad"] = "1.3.0"; }, /root dependencies differ/],
    [(pkg) => { delete pkg.devDependencies.jest; }, /root devDependencies differ/],
    [(_, lock) => { lock.packages["node_modules/chalk"].resolved = "https://registry.example.com/chalk/-/chalk-4.1.2.tgz"; }, /chalk: resolved .* is not the public npm registry/],
    [(_, lock) => { lock.packages["node_modules/chalk"].resolved = "git+ssh://git@github.com/chalk/chalk.git#abc"; }, /not the public npm registry/],
    [(_, lock) => { delete lock.packages["node_modules/chalk"].integrity; }, /chalk: no sha512 integrity/],
    [(_, lock) => { lock.packages["node_modules/chalk"].integrity = "sha1-abc="; }, /chalk: no sha512 integrity/],
    [(_, lock) => { lock.packages["node_modules/chalk"].hasInstallScript = true; }, /install-script packages/],
    [(_, lock) => { lock.packages["node_modules/chalk"].peer = true; }, /peer-only packages/],
    [(_, lock) => { lock.packages["node_modules/simple-git"].version = "3.30.0"; }, /simple-git@3\.30\.0 is below the toolkit's resolution 3\.31\.1/],
    [(_, lock) => { lock.packages["node_modules/x/node_modules/fast-xml-parser"] = { ...lock.packages["node_modules/fast-xml-parser"], version: "4.5.0" }; }, /fast-xml-parser@4\.5\.0 is below/],
    [(_, lock) => { lock.packages["packages/local"] = { version: "1.0.0" }; }, /not under node_modules/],
    [(_, lock) => { lock.packages["node_modules/linked"] = { link: true, resolved: "../x" }; }, /a link/],
    [(_, lock) => { lock.lockfileVersion = 2; }, /lockfileVersion 2/],
    [(_, lock) => { lock.version = "9.9.9"; }, /name\/version differ/],
  ];
  for (const [f, want] of cases) {
    const problems = mut(f);
    assert.ok(problems.some((x) => want.test(x)), `${want} in ${JSON.stringify(problems)}`);
  }
});

test("Cypress: the Dockerfile's binary pin is the version the lock installs, matching the toolkit's range", () => {
  const v = argOf("CYPRESS_VERSION");
  const pkgs = LOCK.packages as Record<string, Entry>;
  assert.equal(pkgs["node_modules/cypress"]?.version, v, "lock and binary pin agree (Cypress refuses a binary of another version)");
  assert.equal(v, "14.5.4");
  assert.match(String((PKG.dependencies as Record<string, string>).cypress), /^\^14\./, "the toolkit asks for Cypress 14");
  assert.match(argOf("CYPRESS_SHA256_X64"), /^[0-9a-f]{64}$/);
  assert.match(argOf("CYPRESS_SHA512_X64"), /^[0-9a-f]{128}$/);
  // The version is also checked where it's written out by hand.
  const toolkit = stage("e2e-toolkit").map((x) => x.args).join("\n");
  assert.ok(toolkit.includes(`version')" = ${v}`), "the e2e-toolkit stage checks the installed cypress module version");
  const verify = stage("e2e-verify").map((x) => x.args).join("\n");
  assert.ok(verify.includes(`/opt/cypress-verify/${v}/binary_state.json`));
  assert.ok(DOCKERFILE.includes(`/opt/cypress-cache/${v}/binary_state.json`));
  const runtime = read("images/test-flavors-runtime.sh");
  assert.ok(runtime.includes(`cypress_version='${v}'`), "images/test-flavors-runtime.sh writes the same version out by hand");
});

/**
 * Chrome 158 rejects the CDP call every Cypress before 16.3.0 makes between
 * spec files (Storage.clearDataForOrigin with origin '*'; Chromium commit
 * bdfe61c, first in 158.0.8108.0; cypress-io/cypress#35195, fixed in 16.3.0):
 * `cypress run` stops at the second spec with "* is not a valid URL".
 * Why such a pair can't be baked ([] = fine).
 */
export function chromeCypressProblems(chrome: string, cypress: string): string[] {
  const major = Number(chrome.split(".")[0]);
  if (!Number.isInteger(major) || !/^\d+\.\d+\.\d+$/.test(cypress)) return [`unreadable versions: chrome '${chrome}', cypress '${cypress}'`];
  if (major >= 158 && cmpVersion(cypress, "16.3.0") < 0) {
    return [`Chrome ${chrome} with Cypress ${cypress}: Cypress before 16.3.0 stops at the second spec on Chrome 158+ (cypress-io/cypress#35195); hold Chrome at 157 or move Cypress first`];
  }
  return [];
}

test("Chrome and Cypress: the pinned pair runs more than one spec (Chrome 158+ needs Cypress 16.3.0+)", () => {
  assert.deepEqual(chromeCypressProblems(argOf("CHROME_VERSION"), argOf("CYPRESS_VERSION")), []);
  // Negative cases: the pairs that stop at the second spec are refused.
  for (const [chrome, cypress] of [["158.0.8127.36", "14.5.4"], ["158.0.8108.0", "16.2.1"], ["200.0.1.2", "15.9.9"]] as const) {
    assert.ok(chromeCypressProblems(chrome, cypress).some((x) => /#35195/.test(x)), `${chrome} + ${cypress} refused`);
  }
  for (const [chrome, cypress] of [["157.0.8103.78", "14.5.4"], ["158.0.8127.36", "16.3.0"], ["160.0.1.1", "17.0.0"]] as const) {
    assert.deepEqual(chromeCypressProblems(chrome, cypress), [], `${chrome} + ${cypress} allowed`);
  }
  assert.match(chromeCypressProblems("x", "14.5.4")[0] ?? "", /unreadable/);
});

test("wp-e2e-setup's offline WordPress.org mu-plugin is baked where the script looks for it", () => {
  const setup = read("images/wp-e2e/wp-e2e-setup");
  assert.ok(setup.includes('MU_PLUGIN="${SDRR_WP_E2E_MU_PLUGIN:-/opt/wp-e2e/sdrr-offline-wporg.php}"'));
  const final = stage("wp-e2e").map((x) => `${x.op} ${x.args}`).join("\n");
  assert.ok(final.includes("COPY --chmod=0644 wp-e2e/sdrr-offline-wporg.php /opt/wp-e2e/sdrr-offline-wporg.php"), "the wp-e2e stage copies it, 0644");
});

test("baked WordPress.org plugins: fetched only by plugin-pins.sh from the pin file, in a fetch stage, root-owned read-only, where wp-e2e-setup looks", () => {
  const setup = read("images/wp-e2e/wp-e2e-setup");
  assert.ok(setup.includes('PLUGINS_ROOT="${SDRR_WP_E2E_PLUGINS:-/opt/wp-e2e/plugins}"'));
  const fetch = stage("fetch-wp-plugins").map((x) => `${x.op} ${x.args}`);
  assert.match(fetch[0]!, /^FROM fetch AS fetch-wp-plugins$/, "built from the fetch stage, never a flavor");
  assert.ok(fetch.includes("COPY wp-e2e/plugin-pins.sh /fetch/plugin-pins.sh") && fetch.includes("COPY wp-e2e/plugins.txt /fetch/plugins.txt"));
  const runs = fetch.filter((l) => l.startsWith("RUN "));
  assert.ok(runs.some((l) => l.includes("bash /fetch/plugin-pins.sh fetch /fetch/plugins.txt /out/plugins") && l.includes("chown -R 0:0 /out/plugins") && l.includes("chmod -R a+rX,go-w /out/plugins")), "fetched by the script, then root's and read-only");
  // No other download in that stage (only apt for unzip, then the script).
  assert.ok(!fetch.join("\n").match(/\bcurl\b|\bwget\b/), "no curl/wget outside plugin-pins.sh");
  const fin = stage("wp-e2e").map((x) => `${x.op} ${x.args}`);
  assert.ok(fin.includes("COPY --from=fetch-wp-plugins /out/plugins /opt/wp-e2e/plugins"), "copied into the final wp-e2e stage");
  // Only the final stage takes them (wp, wp-e2e-libs and the verify stage never do).
  const copies = instructions(DOCKERFILE).filter((x) => x.op === "COPY" && x.args.includes("--from=fetch-wp-plugins"));
  assert.equal(copies.length, 1);
});

test("Chrome for Testing: a well-formed pin, the build checks the binary says that version, the runtime test agrees", () => {
  const v = argOf("CHROME_VERSION");
  assert.match(v, /^\d+\.\d+\.\d+\.\d+$/);
  assert.match(argOf("CHROME_SHA256_X64"), /^[0-9a-f]{64}$/);
  assert.ok(DOCKERFILE.includes(`grep -qE '^Google Chrome for Testing ${v.replaceAll(".", "\\.")} *$'`), "the build checks chrome --version");
  assert.ok(read("images/test-flavors-runtime.sh").includes(`chrome_version='${v}'`));
  // No Google apt repository, no google-chrome-stable .deb: see the Dockerfile comment for why.
  assert.doesNotMatch(DOCKERFILE, /dl\.google\.com|google-chrome-stable=/);
});

test("e2e stages: snapshots come only through empty named-context stages; npm ci with every script and extra off; no workflow template", () => {
  for (const name of ["wp-e2e-toolkit", "wp-e2e-data"]) {
    const s = stage(name);
    assert.deepEqual(s.map((x) => x.op), ["FROM"], `${name} is an empty stage`);
    assert.equal(s[0]!.args, `scratch AS ${name}`, `${name} is FROM scratch: without the build context the COPY fails, nothing is pulled`);
  }
  const t = stage("e2e-toolkit");
  const runs = t.filter((x) => x.op === "RUN").map((x) => x.args).join("\n");
  assert.match(runs, /npm ci --ignore-scripts --omit=dev --omit=optional --omit=peer --no-audit --no-fund/);
  assert.doesNotMatch(runs, /npm (i|install)\b/, "never npm install (it can rewrite the lock)");
  assert.match(runs, /NPM_CONFIG_REGISTRY=https:\/\/registry\.npmjs\.org\//);
  // No npm setting from anywhere but the build: no snapshot .npmrc, empty user and global configs.
  assert.match(runs, /test ! -e \/build\/toolkit\/\.npmrc;/);
  assert.match(runs, /NPM_CONFIG_USERCONFIG=\/build\/home\/user\.npmrc NPM_CONFIG_GLOBALCONFIG=\/build\/home\/global\.npmrc/);
  assert.match(runs, /: > \/build\/home\/user\.npmrc; : > \/build\/home\/global\.npmrc;/);
  assert.match(runs, /rm -f \/build\/toolkit\/templates\/github-workflow\.yml/);
  assert.match(runs, /test ! -e node_modules\/\.bin\/node/);
  assert.ok(t.some((x) => x.op === "COPY" && x.args === "wp-e2e/toolkit.package-lock.json /build/toolkit/package-lock.json"), "the lock goes in as package-lock.json");
  // The final image never copies the snapshot directly, only the installed stage.
  const fin = stage("wp-e2e").concat(stage("wp-e2e-libs"));
  for (const x of fin.filter((y) => y.op === "COPY")) assert.doesNotMatch(x.args, /--from=wp-e2e-(toolkit|data)\b/, x.args);
  // Ends as the job user with its label.
  const last = stage("wp-e2e");
  assert.equal(last.at(-1)!.op, "USER"); assert.equal(last.at(-1)!.args, "61000:61000");
  assert.ok(last.some((x) => x.op === "LABEL" && /org\.saturdaydrive\.sdrr\.label="img-wp-e2e"/.test(x.args)));
  // Jobs never download a Cypress binary, never send crash reports.
  const env = last.filter((x) => x.op === "ENV").map((x) => x.args).join(" ");
  for (const kv of ["CYPRESS_CACHE_FOLDER=/opt/cypress-cache", "CYPRESS_INSTALL_BINARY=0", "CYPRESS_CRASH_REPORTS=0"]) assert.ok(env.includes(kv), kv);
});

test("CI: images.yml builds wp-e2e with exactly the two snapshot contexts, tests it, and publishes it only after", () => {
  const wf = read(".github/workflows/images.yml");
  assert.ok(wf.includes("--build-context wp-e2e-toolkit=wp/e2e/toolkit --build-context wp-e2e-data=wp/e2e/data"), "test-wp-e2e build");
  assert.ok(wf.includes("build-contexts: |\n            wp-e2e-toolkit=wp/e2e/toolkit\n            wp-e2e-data=wp/e2e/data\n"), "publish build");
  assert.match(wf, /needs: \[test, test-wp, test-wp-e2e\]/);
  assert.match(wf, /if: matrix\.key == 'wp_e2e'\n\s+env:\n\s+RESULT: \$\{\{ needs\.test-wp-e2e\.result \}\}/);
  assert.match(wf, /continue-on-error: \$\{\{ [^}]*matrix\.key == 'wp_e2e'[^}]*\}\}/);
  for (const s of ["bash images/test-fetch-e2e.sh", "bash images/test-wp-e2e-setup.sh", "bash images/test-wp-e2e-smoke.sh sdrr-flavor/wp-e2e:dev"]) assert.ok(wf.includes(s), s);
  // A toolkit or data sync PR rebuilds and tests the image.
  assert.match(wf, /paths: \["images\/\*\*", [^\]]*"wp\/e2e\/toolkit\/\*\*", "wp\/e2e\/data\/\*\*"\]/);
});
