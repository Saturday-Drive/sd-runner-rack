/**
 * Static checks on the php flavor (docs/WP-TESTING.md 2.3): the PHP version
 * list, the pinned PPA key and its build-time fingerprint check, the apt
 * source and the preferences that limit it to exact php packages, and a
 * disable step for Xdebug and pcov that can't fail open. Building the image
 * and running every version is images/test-flavors-runtime.sh; the install
 * script's own checks are images/test-php-setup.sh.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

/** The versions the php flavor must ship, and the one plain `php` runs. */
export const PHP_VERSIONS = ["8.0", "8.1", "8.2", "8.3", "8.4", "8.5"];
export const PHP_DEFAULT = "8.3";
/** Launchpad ~ondrej/+archive/ubuntu/php signing_key_fingerprint (checked 2026-11-19). */
export const PPA_FINGERPRINT = "B8DC7E53946656EFBCE4C1DD71DAEAAB4AD4CAB6";
export const PPA_ORIGIN = "LP-PPA-ondrej-php";
export const PPA_URI = "https://ppa.launchpadcontent.net/ondrej/php/ubuntu/";
export const KEYRING = "/etc/apt/keyrings/ondrej-php.gpg";
/** The extension packages installed for every version (php-setup.sh EXT_PACKAGES, minus cli). */
const EXT = ["mbstring", "xml", "curl", "zip", "gd", "intl", "mysql", "sqlite3", "bcmath", "pcov", "xdebug"];

/**
 * Exactly what the PPA may supply: for each non-default version its CLI, the
 * CLI's php dependencies (-common, -readline, and -opcache up to 8.4; 8.5
 * builds opcache in) and the extensions; for the default (Ubuntu's) version
 * only Xdebug and pcov; and php-common.
 */
export function expectedPpaPackages(versions: string[], dflt: string): string[] {
  const out = new Set<string>(["php-common"]);
  for (const v of versions) {
    if (v === dflt) { out.add(`php${v}-pcov`); out.add(`php${v}-xdebug`); continue; }
    for (const p of ["cli", "common", "readline", ...EXT]) out.add(`php${v}-${p}`);
    if (Number(v.split(".")[1]) < 5 || v.startsWith("7")) out.add(`php${v}-opcache`);
  }
  return [...out].sort();
}

type Record = Map<string, string>;
/** apt preferences / deb822 records: blank-line separated, # comments dropped. */
export function records(text: string): Record[] {
  const out: Record[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const r: Record = new Map();
    for (const line of block.split("\n")) {
      if (/^\s*#/.test(line) || !line.trim()) continue;
      const m = /^([A-Za-z-]+):\s*(.*)$/.exec(line);
      if (!m) { r.set("!invalid", line); continue; }
      r.set(m[1]!, m[2]!.trim());
    }
    if (r.size) out.push(r);
  }
  return out;
}

/** The text of one build stage (from its FROM to the next FROM). */
function stage(dockerfile: string, name: string): string {
  const re = new RegExp(`^FROM \\S+ AS ${name}$([\\s\\S]*?)(?=^FROM |$(?![\\s\\S]))`, "m");
  return re.exec(dockerfile)?.[1] ?? "";
}

/** Every problem with the php flavor's version list, PPA pin and coverage switch-off ([] = fine). */
export function phpFlavorProblems(f: { dockerfile: string; pref: string; sources: string; setup: string; fingerprint: string }): string[] {
  const p: string[] = [];
  const php = stage(f.dockerfile, "php");
  if (!php) return ["no php stage in images/flavors.Dockerfile"];
  const ins = instructions(php);
  const arg = (k: string) => ins.find((i) => i.op === "ARG" && i.args.startsWith(`${k}=`))?.args.slice(k.length + 1).replace(/^"|"$/g, "");

  // The version list and the default.
  const versions = (arg("PHP_VERSIONS") ?? "").split(/\s+/).filter(Boolean);
  if (versions.join(" ") !== PHP_VERSIONS.join(" ")) p.push(`PHP_VERSIONS is "${versions.join(" ")}", want "${PHP_VERSIONS.join(" ")}"`);
  if (arg("PHP_DEFAULT") !== PHP_DEFAULT) p.push(`PHP_DEFAULT is ${arg("PHP_DEFAULT") ?? "unset"}, want ${PHP_DEFAULT}`);
  if (!/^FROM node AS php$/m.test(f.dockerfile)) p.push("the php flavor must build on the node flavor (Node 22 + yarn 1 for JS unit tests)");

  // The install runs through php-setup.sh, which fails closed.
  const run = ins.filter((i) => i.op === "RUN").map((i) => i.args);
  if (!run.some((r) => /php-setup\.sh install "\$PHP_DEFAULT" \$PHP_VERSIONS$/.test(r))) p.push("php stage doesn't run php-setup.sh install \"$PHP_DEFAULT\" $PHP_VERSIONS");
  for (const r of run) if (/\|\|\s*(true|:)\b/.test(r)) p.push(`php stage RUN ignores a failure (|| true): ${r.slice(0, 80)}`);
  if (/\bphpdismod\b[^\n]*\|\|/.test(f.dockerfile)) p.push("phpdismod in the Dockerfile can fail open (||)");
  if (!/^set -Eeuo pipefail$/m.test(f.setup)) p.push("php-setup.sh must run with set -Eeuo pipefail");
  const dismod = f.setup.split("\n").filter((l) => /^\s*phpdismod\b/.test(l));
  if (dismod.length !== 1 || dismod[0]!.trim() !== "phpdismod -v ALL -s ALL xdebug pcov") p.push(`php-setup.sh must disable exactly "phpdismod -v ALL -s ALL xdebug pcov", found ${JSON.stringify(dismod)}`);
  if (/phpdismod[^\n]*(\|\||; *true|2>\/dev\/null)/.test(f.setup)) p.push("phpdismod in php-setup.sh can fail open");
  if (!/^\s*apt-get update --error-on=any$/m.test(f.setup)) p.push("php-setup.sh must run apt-get update --error-on=any (a missing source fails the build)");
  if (!/^\s*verify "\$default" "\$@"$/m.test(f.setup)) p.push("php-setup.sh install must end by verifying");

  // The key: pinned, fingerprint-checked in the fetch stage, used as Signed-By.
  if (f.fingerprint.trim() !== PPA_FINGERPRINT) p.push(`images/keys/ondrej-php-ppa-key.fingerprint is ${f.fingerprint.trim()}, want ${PPA_FINGERPRINT}`);
  if (!/fetch-toolchains\.sh aptkey\s+\/fetch\/keys\/ondrej-php-ppa-key\.asc \/fetch\/keys\/ondrej-php-ppa-key\.fingerprint \/out\/apt\/ondrej-php\.gpg/.test(instructions(stage(f.dockerfile, "fetch")).map((i) => i.args).join("\n"))) p.push("the fetch stage doesn't check the PPA key's fingerprint (fetch-toolchains.sh aptkey)");
  if (!ins.some((i) => i.op === "COPY" && i.args === `--from=fetch /out/apt/ondrej-php.gpg ${KEYRING}`)) p.push("the PPA keyring isn't copied from the fetch stage");
  if (ins.some((i) => i.op === "COPY" && /keys\/ondrej/.test(i.args))) p.push("the PPA key is copied in without the fingerprint check");

  // The source.
  const src = records(f.sources);
  const s = src[0];
  if (src.length !== 1 || !s) p.push(`ondrej-php.sources must hold exactly one record, has ${src.length}`);
  else {
    if (s.get("URIs") !== PPA_URI) p.push(`source URIs ${s.get("URIs")}, want ${PPA_URI}`);
    if (s.get("Suites") !== "noble") p.push(`source Suites ${s.get("Suites")}, want noble`);
    if (s.get("Signed-By") !== KEYRING) p.push(`source Signed-By ${s.get("Signed-By")}, want ${KEYRING}`);
    if (s.get("Types") !== "deb") p.push("source Types must be deb only");
    for (const k of ["Trusted", "Allow-Insecure", "Allow-Weak", "Allow-Downgrade-To-Insecure"]) if (s.has(k)) p.push(`source sets ${k}`);
  }
  for (const t of [f.dockerfile, f.setup, f.sources, f.pref]) {
    if (/trusted=yes|--allow-unauthenticated|AllowInsecureRepositories|AllowUnauthenticated/i.test(t)) p.push("apt signature checks are turned off somewhere");
  }
  if (!ins.some((i) => i.op === "COPY" && i.args === "apt/ondrej-php.sources /etc/apt/sources.list.d/ondrej-php.sources")) p.push("the PPA source isn't installed from images/apt/ondrej-php.sources");
  if (!ins.some((i) => i.op === "COPY" && i.args === "apt/ondrej-php.pref /etc/apt/preferences.d/ondrej-php.pref")) p.push("the PPA preferences aren't installed (the source would be unlimited)");

  // The preferences: exact packages at 500, everything else from the PPA at -1.
  const pref = records(f.pref);
  if (pref.length !== 2) p.push(`ondrej-php.pref must hold exactly two records, has ${pref.length}`);
  const [allow, deny] = pref;
  if (pref.some((r) => r.has("!invalid"))) p.push("ondrej-php.pref has a line that isn't a field");
  if (allow) {
    const pkgs = (allow.get("Package") ?? "").split(/\s+/).filter(Boolean);
    if (pkgs.some((x) => /[*?/\[]/.test(x))) p.push(`the allow record must list exact package names, not patterns: ${pkgs.filter((x) => /[*?/\[]/.test(x)).join(" ")}`);
    const want = expectedPpaPackages(PHP_VERSIONS, PHP_DEFAULT);
    const extra = pkgs.filter((x) => !want.includes(x)), missing = want.filter((x) => !pkgs.includes(x));
    if (extra.length) p.push(`the PPA may supply packages it shouldn't: ${extra.join(" ")}`);
    if (missing.length) p.push(`the allow record lacks: ${missing.join(" ")}`);
    if (new Set(pkgs).size !== pkgs.length) p.push("the allow record lists a package twice");
    if (allow.get("Pin") !== `release o=${PPA_ORIGIN}`) p.push(`allow record Pin ${allow.get("Pin")}, want release o=${PPA_ORIGIN}`);
    if (allow.get("Pin-Priority") !== "500") p.push(`allow record Pin-Priority ${allow.get("Pin-Priority")}, want 500 (never above, which would allow downgrades over Ubuntu)`);
  }
  if (deny) {
    if (deny.get("Package") !== "*") p.push("the second record must cover every other package (Package: *)");
    if (deny.get("Pin") !== `release o=${PPA_ORIGIN}`) p.push(`deny record Pin ${deny.get("Pin")}, want release o=${PPA_ORIGIN}`);
    if (deny.get("Pin-Priority") !== "-1") p.push(`deny record Pin-Priority ${deny.get("Pin-Priority")}, want -1`);
  }
  return p;
}

const real = () => ({
  dockerfile: read("images/flavors.Dockerfile"),
  pref: read("images/apt/ondrej-php.pref"),
  sources: read("images/apt/ondrej-php.sources"),
  setup: read("images/php-setup.sh"),
  fingerprint: read("images/keys/ondrej-php-ppa-key.fingerprint"),
});

test("php flavor: versions 8.0-8.5, default 8.3, PPA pinned and limited, coverage off without a fail-open path", () => {
  assert.deepEqual(phpFlavorProblems(real()), []);
});

test("php flavor checker catches each problem (negative cases)", () => {
  const r = real();
  const allowLine = /^Package: php-common .*$/m;
  const cases: Array<[Partial<ReturnType<typeof real>>, RegExp]> = [
    // Version list and default.
    [{ dockerfile: r.dockerfile.replace(/^ARG PHP_VERSIONS=.*$/m, 'ARG PHP_VERSIONS="8.1 8.2 8.3 8.4 8.5"') }, /PHP_VERSIONS is "8.1/],
    [{ dockerfile: r.dockerfile.replace(/^ARG PHP_VERSIONS=.*$/m, 'ARG PHP_VERSIONS="7.4 8.0 8.1 8.2 8.3 8.4 8.5"') }, /PHP_VERSIONS is "7.4/],
    [{ dockerfile: r.dockerfile.replace(/^ARG PHP_DEFAULT=.*$/m, "ARG PHP_DEFAULT=8.5") }, /PHP_DEFAULT is 8.5/],
    [{ dockerfile: r.dockerfile.replace(/^FROM node AS php$/m, "FROM base AS php") }, /build on the node flavor/],
    [{ dockerfile: r.dockerfile.replace(/^FROM node AS php$/m, "FROM node AS php7") }, /no php stage/],
    // The old fail-open disable step, in either file.
    [{ dockerfile: r.dockerfile.replace(/(\$PHP_VERSIONS)$/m, "$1; \\\n    phpdismod -v ALL -s ALL xdebug || true") }, /\|\| true|fail open/],
    [{ setup: r.setup.replace(/^(\s*)phpdismod -v ALL -s ALL xdebug pcov$/m, "$1phpdismod -v ALL -s ALL xdebug pcov || true") }, /fail open/],
    [{ setup: r.setup.replace(/^(\s*)phpdismod -v ALL -s ALL xdebug pcov$/m, "$1phpdismod -v ALL -s ALL xdebug") }, /disable exactly/],
    [{ setup: r.setup.replace(/^set -Eeuo pipefail$/m, "set -uo pipefail") }, /set -Eeuo pipefail/],
    [{ setup: r.setup.replace(/apt-get update --error-on=any/, "apt-get update") }, /--error-on=any/],
    [{ setup: r.setup.replace(/^\s*verify "\$default" "\$@"$/m, "") }, /end by verifying/],
    [{ dockerfile: r.dockerfile.replace(/bash \/sdrr\/php-setup\.sh install "\$PHP_DEFAULT" \$PHP_VERSIONS/, "bash /sdrr/php-setup.sh install 8.3 8.3") }, /doesn't run php-setup\.sh install/],
    // The key.
    [{ fingerprint: "14AA40EC0831756756D7F66C4F4EA0AAE5267A6C\n" }, /fingerprint is 14AA/],
    [{ dockerfile: r.dockerfile.replace(/bash \/fetch\/fetch-toolchains\.sh aptkey \\\n\s+\/fetch\/keys\/ondrej-php-ppa-key\.asc \/fetch\/keys\/ondrej-php-ppa-key\.fingerprint \/out\/apt\/ondrej-php\.gpg/, "true") }, /check the PPA key's fingerprint/],
    [{ dockerfile: r.dockerfile.replace(`COPY --from=fetch /out/apt/ondrej-php.gpg ${KEYRING}`, `COPY keys/ondrej-php-ppa-key.asc ${KEYRING}`) }, /without the fingerprint check|isn't copied from the fetch stage/],
    // The source.
    [{ sources: r.sources.replace(/^Signed-By: .*$/m, "Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg") }, /Signed-By/],
    [{ sources: r.sources.replace(/^Signed-By: .*$/m, "Trusted: yes") }, /Signed-By|Trusted/],
    [{ sources: r.sources.replace(/^URIs: .*$/m, "URIs: http://ppa.launchpadcontent.net/ondrej/php/ubuntu/") }, /source URIs/],
    [{ sources: r.sources.replace(/^URIs: .*$/m, "URIs: https://packages.sury.org/php/") }, /source URIs/],
    [{ sources: r.sources.replace(/^Suites: .*$/m, "Suites: resolute") }, /Suites/],
    [{ sources: r.sources + "\nTypes: deb\nURIs: https://example.invalid/\nSuites: noble\nComponents: main\n" }, /exactly one record/],
    [{ dockerfile: r.dockerfile.replace(/^COPY apt\/ondrej-php\.pref .*$/m, "") }, /preferences aren't installed/],
    [{ setup: r.setup.replace(/apt-get install -y/, "apt-get install -y --allow-unauthenticated") }, /signature checks are turned off/],
    // The preferences.
    [{ pref: r.pref.replace(allowLine, (l) => l + " libicu74") }, /shouldn't: libicu74/],
    [{ pref: r.pref.replace(allowLine, (l) => l + " php8.3-cli") }, /shouldn't: php8\.3-cli/],
    [{ pref: r.pref.replace(allowLine, (l) => l + " php8.5-opcache") }, /shouldn't: php8\.5-opcache/],
    [{ pref: r.pref.replace(allowLine, (l) => l + " php8.4-*") }, /not patterns/],
    [{ pref: r.pref.replace(allowLine, (l) => l.replace(" php8.0-gd", "")) }, /lacks: php8\.0-gd/],
    [{ pref: r.pref.replace(allowLine, (l) => l + " php8.0-gd") }, /twice/],
    [{ pref: r.pref.replace(/^Pin-Priority: -1$/m, "Pin-Priority: 100") }, /want -1/],
    [{ pref: r.pref.replace(/^Pin-Priority: 500$/m, "Pin-Priority: 1001") }, /want 500/],
    [{ pref: r.pref.replace(/\n\nPackage: \*\nPin: release o=LP-PPA-ondrej-php\nPin-Priority: -1\n/, "\n") }, /exactly two records/],
    [{ pref: r.pref.replace(/^Pin: release o=LP-PPA-ondrej-php$/m, "Pin: origin ppa.launchpadcontent.net") }, /allow record Pin/],
    [{ pref: r.pref.replace(/^Package: \*$/m, "Package: libgd3") }, /every other package/],
  ];
  for (const [mut, want] of cases) {
    const problems = phpFlavorProblems({ ...r, ...mut });
    assert.ok(problems.some((x) => want.test(x)), `${want} in ${JSON.stringify(problems)}`);
  }
});

test("expectedPpaPackages: the allowlist rule itself", () => {
  const got = expectedPpaPackages(["8.3", "8.4", "8.5"], "8.3");
  assert.ok(got.includes("php8.4-opcache") && !got.includes("php8.5-opcache"), "8.5 has no -opcache package");
  assert.ok(got.includes("php8.3-xdebug") && got.includes("php8.3-pcov") && !got.includes("php8.3-cli"), "the default version takes only xdebug and pcov");
  assert.ok(got.includes("php-common"));
});
