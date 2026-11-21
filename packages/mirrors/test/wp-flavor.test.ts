/**
 * Static checks on the wp flavor (docs/WP-TESTING.md 2.5): the WordPress pin
 * file, the Dockerfile's wp and fetch-wp stages, the MariaDB settings (socket
 * only, throwaway durability, nothing on tmpfs) and the CI wiring. Each rule
 * checker has negative cases. The scripts themselves are tested by
 * images/test-wp-pins.sh, images/test-wp-db.sh and
 * images/test-wp-test-setup.sh; the built image by images/test-flavors-runtime.sh
 * and images/test-wp-smoke.sh (a real WP_UnitTestCase run).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { instructions } from "./dockerfile-lib.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(join(REPO, p), "utf8");

export interface WpPin { role: string; version: string; coreSha256: string; coreSha1: string; commit: string; developSha256: string }

/** Golden rows allowed after the three roles (MAX_GOLDEN in images/wp-pins.sh). */
export const MAX_GOLDEN = 4;

/**
 * The rows of images/wp/versions.txt, or the problems with it: latest,
 * previous, minimum (newest first), then up to MAX_GOLDEN golden rows (the
 * golden E2E matrix's exact versions, newest first); no version twice.
 */
export function parseWpPins(text: string): { pins: WpPin[]; problems: string[] } {
  const pins: WpPin[] = [], problems: string[] = [];
  const rows = text.split("\n").filter((l) => l.trim() && !/^\s*#/.test(l));
  const roles = ["latest", "previous", "minimum"];
  rows.forEach((l, n) => {
    const c = l.trim().split(/\s+/);
    if (c.length !== 6) { problems.push(`row ${n + 1}: ${c.length} columns, want 6`); return; }
    const [role, version, coreSha256, coreSha1, commit, developSha256] = c as [string, string, string, string, string, string];
    const want = n < roles.length ? roles[n] : "golden";
    if (role !== want) problems.push(`row ${n + 1}: role ${role}, want ${want}`);
    if (!/^\d+\.\d+(\.\d+)?$/.test(version)) problems.push(`${role}: version ${version}`);
    if (!/^[0-9a-f]{64}$/.test(coreSha256)) problems.push(`${role}: core_sha256`);
    if (!/^[0-9a-f]{40}$/.test(coreSha1)) problems.push(`${role}: core_sha1`);
    if (!/^[0-9a-f]{40}$/.test(commit)) problems.push(`${role}: develop_commit must be a full commit SHA`);
    if (!/^[0-9a-f]{64}$/.test(developSha256)) problems.push(`${role}: develop_sha256`);
    pins.push({ role, version, coreSha256, coreSha1, commit, developSha256 });
  });
  if (rows.length < roles.length) problems.push(`${rows.length} rows, want ${roles.length} before any golden row`);
  const golden = pins.filter((x) => x.role === "golden");
  if (golden.length > MAX_GOLDEN) problems.push(`${golden.length} golden rows, at most ${MAX_GOLDEN}`);
  const seen = new Set<string>();
  for (const x of pins) {
    if (seen.has(x.version)) problems.push(`version ${x.version} pinned twice`);
    seen.add(x.version);
  }
  const cmp = (a: string, b: string) => {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  };
  // The roles newest first, and the golden rows newest first among themselves.
  const ordered = (list: WpPin[]) => {
    for (let i = 1; i < list.length; i++) {
      if (cmp(list[i - 1]!.version, list[i]!.version) <= 0) problems.push(`${list[i - 1]!.role} ${list[i - 1]!.version} must be newer than ${list[i]!.role} ${list[i]!.version}`);
    }
  };
  ordered(pins.filter((x) => x.role !== "golden"));
  ordered(golden);
  return { pins, problems };
}

/** Why a MariaDB option file isn't fit for a rack job ([] = it is). */
export function mariadbCnfProblems(text: string): string[] {
  const p: string[] = [];
  const lines = text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
  const opts = new Map<string, string>();
  for (const l of lines) {
    if (/^\[.*\]$/.test(l)) { if (l !== "[mysqld]") p.push(`only a [mysqld] section (found ${l})`); continue; }
    const m = /^([a-z_-]+)\s*(?:=\s*(.*))?$/i.exec(l);
    if (!m) { p.push(`unreadable line: ${l}`); continue; }
    opts.set(m[1]!.toLowerCase().replaceAll("-", "_"), (m[2] ?? "").trim());
  }
  const need: Array<[string, string]> = [
    ["skip_networking", ""], ["skip_log_bin", ""], ["skip_grant_tables", ""],
    ["innodb_flush_log_at_trx_commit", "2"], ["innodb_doublewrite", "OFF"], ["local_infile", "OFF"],
  ];
  for (const [k, v] of need) if (opts.get(k) !== v) p.push(`${k} must be ${v === "" ? "set" : v}`);
  // An allowlist, not a denylist: any other option (a port, a bind address,
  // a binlog, a data or log directory that could sit on tmpfs, an init file,
  // a plugin) is refused. wp-db passes the per-job paths on the command line.
  const allowed = new Set([
    ...need.map(([k]) => k), "skip_name_resolve", "innodb_log_file_size", "innodb_buffer_pool_size", "performance_schema",
    "character_set_server", "collation_server", "max_allowed_packet",
  ]);
  for (const k of opts.keys()) if (!allowed.has(k)) p.push(`${k} is not an allowed option here (allowlist in wp-flavor.test.ts)`);
  return p;
}

test("images/wp/versions.txt: latest, previous and minimum, then golden rows, each fully pinned, newest first", () => {
  const { pins, problems } = parseWpPins(read("images/wp/versions.txt"));
  assert.deepEqual(problems, []);
  assert.deepEqual(pins.slice(0, 3).map((x) => x.role), ["latest", "previous", "minimum"]);
  assert.ok(pins.slice(3).every((x) => x.role === "golden"));
});

test("the golden E2E matrix's exact versions are baked (WP-TESTING 2.5; nf-workflows e2e-matrix.json 1.5.0)", () => {
  // Written out by hand from the matrix a person read. When its bot moves
  // them, `wp-pins.sh suggest --golden` proposes the new rows, and this list
  // moves in the same reviewed PR.
  const { pins } = parseWpPins(read("images/wp/versions.txt"));
  assert.deepEqual(pins.filter((x) => x.role === "golden").map((x) => x.version), ["7.0.4", "6.9.7"]);
});

test("versions.txt checker catches each problem (negative cases)", () => {
  const good = read("images/wp/versions.txt");
  const golden = (row: string, v: string) => row.replace(/^latest\s+\S+/, `golden ${v}`);
  const rows = good.split("\n").filter((l) => l.trim() && !/^\s*#/.test(l));
  const cases: Array<[string, RegExp]> = [
    [good.replace(rows[0]!, rows[0]!.replace(/^latest/, "newest")), /role newest/],
    [good.replace(rows[1]!, ""), /role minimum, want previous/],
    [`${rows[0]}\n${rows[1]}\n`, /2 rows, want 3/],
    [good.replace(rows[0]!, rows[0]!.replace(/ [0-9a-f]{40} ([0-9a-f]{64})$/, " abc123 $1")), /full commit SHA/],
    [good.replace(rows[0]!, rows[0]!.replace(/ [0-9a-f]{64} /, " abc ")), /core_sha256/],
    [good.replace(rows[0]!, `${rows[0]} extra`), /7 columns/],
    [good.replace(rows[2]!, rows[2]!.replace(/^minimum\s+\S+/, "minimum 99.0")), /must be newer than minimum 99\.0/],
    // Golden rows: newest first, never a version twice, only `golden` after the roles, capped.
    [`${good}${golden(rows[0]!, "1.0.1")}\n${golden(rows[0]!, "1.0.2")}\n`, /golden 1\.0\.1 must be newer than golden 1\.0\.2/],
    [`${good}${rows[2]!.replace(/^minimum/, "golden")}\n`, /pinned twice/],
    [`${good}${rows[0]!.replace(/^latest\s+\S+/, "extra 1.0.1")}\n`, /role extra, want golden/],
    [`${good}${[9, 8, 7, 6, 5].map((i) => golden(rows[0]!, `1.0.${i}`)).join("\n")}\n`, /golden rows, at most 4/],
    [good.replace(rows[2]!, rows[2]!.replace(/^minimum/, "golden")), /role golden, want minimum/],
  ];
  for (const [text, want] of cases) assert.ok(parseWpPins(text).problems.some((x) => want.test(x)), String(want));
});

test("the runtime test expects exactly the pinned versions (written out by hand there)", () => {
  const { pins } = parseWpPins(read("images/wp/versions.txt"));
  const rt = read("images/test-flavors-runtime.sh");
  const m = /^\twp_versions=\$'([^']*)'$/m.exec(rt);
  assert.ok(m, "wp_versions line in images/test-flavors-runtime.sh");
  assert.equal(m![1]!.replaceAll("\\n", "\n"), pins.map((x) => `${x.role} ${x.version}`).join("\n"));
  for (const x of pins) assert.match(rt, new RegExp(`for v in [^;]*\\b${x.version.replaceAll(".", "\\.")}\\b`), `runtime test sets up ${x.version}`);
});

test("images/wp/mariadb.cnf: socket only, throwaway durability, no binlog, no paths", () => {
  assert.deepEqual(mariadbCnfProblems(read("images/wp/mariadb.cnf")), []);
});

test("mariadb.cnf checker catches each problem (negative cases)", () => {
  const good = read("images/wp/mariadb.cnf");
  const cases: Array<[string, RegExp]> = [
    [good.replace(/^skip-networking$/m, ""), /skip_networking must be set/],
    [`${good}port = 3306\n`, /port is not an allowed option/],
    [`${good}bind-address = 0.0.0.0\n`, /bind_address is not an allowed option/],
    [`${good}extra-port = 3307\n`, /extra_port is not an allowed option/],
    [`${good}log-bin = mysql-bin\n`, /log_bin is not an allowed option/],
    [`${good}tmpdir = /dev/shm\n`, /tmpdir is not an allowed option/],
    [`${good}datadir = /dev/shm/db\n`, /datadir is not an allowed option/],
    [`${good}innodb_data_home_dir = /dev/shm\n`, /innodb_data_home_dir is not an allowed option/],
    [`${good}innodb_log_group_home_dir = /dev/shm\n`, /innodb_log_group_home_dir is not an allowed option/],
    [`${good}aria_log_dir_path = /dev/shm\n`, /aria_log_dir_path is not an allowed option/],
    [`${good}init_file = /tmp/x.sql\n`, /init_file is not an allowed option/],
    [good.replace(/^innodb_doublewrite = OFF$/m, "innodb_doublewrite = ON"), /innodb_doublewrite must be OFF/],
    [good.replace(/^skip-log-bin$/m, ""), /skip_log_bin must be set/],
    [`${good}[client]\nuser = root\n`, /only a \[mysqld\] section/],
    [`${good}plugin-load-add = auth_ed25519\n`, /plugin_load_add is not an allowed option/],
  ];
  for (const [text, want] of cases) assert.ok(mariadbCnfProblems(text).some((x) => want.test(x)), String(want));
});

/** The instructions of one stage, by name. */
function stage(text: string, name: string): Array<{ op: string; args: string }> {
  const out: Array<{ op: string; args: string }> = [];
  let cur = "";
  for (const i of instructions(text)) {
    if (i.op === "FROM") cur = i.args.split(/\s+/)[2] ?? "";
    if (cur === name) out.push(i);
  }
  return out;
}

test("Dockerfile: fetch-wp verifies with wp-pins.sh; wp builds on php, MariaDB from Ubuntu, bakes as the job user, ends as it", () => {
  const t = read("images/flavors.Dockerfile");
  const fw = stage(t, "fetch-wp");
  assert.equal(fw[0]?.args, "fetch AS fetch-wp");
  assert.ok(fw.some((i) => i.op === "RUN" && /^bash \/fetch\/wp-pins\.sh fetch \/fetch\/wp-versions\.txt \/out\/wordpress\b/.test(i.args)));
  const wp = stage(t, "wp");
  assert.equal(wp[0]?.args, "php AS wp");
  const runs = wp.filter((i) => i.op === "RUN").map((i) => i.args).join("\n");
  assert.match(runs, /apt-get install -y --no-install-recommends mariadb-server-core mariadb-client-core;/);
  assert.match(runs, /grep -qE '\^1:10\\\.11\\\.\[0-9\]\+-0ubuntu0\\\.24\\\.04\\\.\[0-9\]\+\$'/, "the build refuses a MariaDB that isn't Ubuntu 24.04's");
  const all = instructions(t).map((i) => `${i.op} ${i.args}`).join("\n");
  assert.doesNotMatch(all, /install-wp-tests/, "never the installer script (it downloads without checksums)");
  assert.doesNotMatch(runs, /\b(curl|wget)\b/, "the wp stage downloads nothing itself");
  assert.doesNotMatch(all, /type=tmpfs|\/dev\/shm/, "no tmpfs");
  assert.ok(wp.some((i) => i.op === "COPY" && i.args === "--from=fetch-wp /out/wordpress/ /opt/wp/"));
  // The bake runs as the job user, and the stage ends as the job user.
  const users = wp.map((i, n) => [i, n] as const).filter(([i]) => i.op === "USER");
  const bake = wp.findIndex((i) => i.op === "RUN" && /bake-db\.sh/.test(i.args));
  const before = users.filter(([, n]) => n < bake).at(-1)?.[0].args;
  assert.equal(before, "61000:61000", "bake-db.sh runs as the job user");
  assert.equal(users.at(-1)?.[0].args, "61000:61000");
  assert.ok(wp.some((i) => i.op === "LABEL" && /org\.saturdaydrive\.sdrr\.label="img-wp"/.test(i.args)));
  // No chown/chmod -R over /opt/wp after the copy: it would store every file twice.
  assert.doesNotMatch(runs, /ch(own|mod) -R [^;]*\/opt\/wp\b/);
});

test("the job-time helpers download nothing and refuse RAM filesystems", () => {
  for (const f of ["images/wp/wp-db", "images/wp/wp-test-setup", "images/wp/wp-tests-config"]) {
    const t = read(f);
    assert.doesNotMatch(t.replace(/^\s*#.*$/gm, ""), /\b(curl|wget|git clone|install-wp-tests)\b/, `${f} must not download`);
  }
  assert.match(read("images/wp/wp-db"), /tmpfs\|ramfs\) die/);
  assert.match(read("images/wp/wp-test-setup"), /"\$WP_DB" check-dir "\$DIR"/);
});

test("CI runs the wp tests: offline scripts, the built image at runtime, and the smoke test", () => {
  const wf = read(".github/workflows/images.yml");
  for (const s of ["images/test-wp-pins.sh", "images/test-wp-db.sh", "images/test-wp-test-setup.sh"]) assert.ok(wf.includes(`bash ${s}\n`), s);
  assert.match(wf, /for t in base node php wp; do/);
  assert.match(wf, /bash images\/test-wp-smoke\.sh sdrr-flavor\/wp:dev/);
  assert.match(read("images/test-flavors-runtime.sh"), /^for flavor in base node php wp wp-e2e; do$/m);
});
