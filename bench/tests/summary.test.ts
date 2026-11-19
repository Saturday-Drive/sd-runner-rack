/** Tests for bench/lib/summary.ts: the decision rule, formatting, and parity with the Python harness. */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as summary from "../lib/summary.ts";

const BENCH = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (n: string) => readFileSync(join(BENCH, "tests", "fixtures", n), "utf8");

type R = Record<string, any>;
function result(rt: string, wl: string, st: string, total: number, o: { ok?: boolean; passed?: boolean; iso?: string; mem?: number | null } = {}): R {
  const r: R = {
    profile_id: "p1", profile: { ram_gib: 7.1, cpu: {} }, runtime: rt, workload: wl, cache_state: st, total_s: total,
    status: (o.ok ?? true) ? "ok" : "failed", phases: {}, isolation: o.iso ?? "nft",
    host_mem_delta_peak_mib: o.mem === undefined ? 2000 : o.mem, reference_runtimes: ["runc"],
  };
  if (wl === "W6") { r.passed = o.passed; r.selftest = { checks: [] }; }
  return r;
}
function rows(gvisorW1: number, kataW1: number, o: { kataW6?: boolean; kataMem?: number } = {}): R[] {
  const rs = [result("runc", "W6", "-", 1, { passed: false }), result("gvisor", "W6", "-", 1, { passed: true }),
    result("kata", "W6", "-", 1, { passed: o.kataW6 ?? true })];
  for (let n = 0; n < 3; n++) {
    rs.push(result("runc", "W1", "C2", 100), result("gvisor", "W1", "C2", gvisorW1), result("kata", "W1", "C2", kataW1, { mem: o.kataMem ?? 2000 }));
    for (const rt of ["runc", "gvisor", "kata"]) rs.push(result(rt, "W2", "C2", 50));
  }
  return rs;
}

test("fastest eligible runtime wins", () => {
  assert.ok(summary.summarize(rows(140, 120)).includes("**choice: kata**"));
});

test("a failed self-test is not eligible", () => {
  assert.ok(summary.summarize(rows(140, 120, { kataW6: false })).includes("**choice: gvisor**"));
});

test("memory limit on an 8 GB host", () => {
  assert.ok(summary.summarize(rows(140, 120, { kataMem: 7000 })).includes("**choice: gvisor**"));
});

test("speed bar", () => {
  assert.ok(summary.summarize(rows(200, 180)).includes("no runtime meets the speed bar"));
});

test("no runc reference never passes the bar", () => {
  const rs = rows(110, 110).filter((r) => !(r.runtime === "runc" && r.workload === "W1"));
  const text = summary.summarize(rs);
  assert.ok(!text.includes("**choice:"));
  assert.ok(text.includes("no runc reference"));
});

test("missing W2 means no decision", () => {
  const text = summary.summarize(rows(110, 120).filter((r) => r.workload !== "W2"));
  assert.ok(!text.includes("**choice:"));
  assert.ok(text.includes("W2 C2 not measured"));
});

test("unmeasured memory is not eligible", () => {
  const rs = rows(110, 110).map((r) => ({ ...r, host_mem_delta_peak_mib: null }));
  assert.ok(summary.summarize(rs).includes("no eligible runtime"));
});

test("unisolated results are never eligible", () => {
  const rs = rows(110, 110).map((r) => ({ ...r, isolation: "none" }));
  assert.ok(summary.summarize(rs).includes("no eligible runtime"));
});

test("output is identical to the Python harness (decision cases, incl. a .5 tie)", () => {
  for (const [name, c] of Object.entries<any>(JSON.parse(fixture("python-summary-cases.json")))) {
    assert.equal(summary.summarize(c.rows), c.text, name);
  }
});

test("output on the committed WSL dev results is identical to the Python harness", () => {
  const text = summary.summarize(summary.load(join(BENCH, "tests", "fixtures", "results"), "wsl-dev"));
  assert.equal(text + "\n", fixture("python-summary-wsl-dev.txt")); // print() added the final newline
});

test("fmt", () => {
  assert.equal(summary.fmt(null), "—");
  assert.equal(summary.fmt(1234.5, "s"), "1,234s");
  assert.equal(summary.fmt(99.95, " MiB"), "100.0 MiB"); // under 100 before rounding: one decimal, like Python
  assert.equal(summary.fmt(5), "5.0");
});

test("load: walks session/profile/runtime/cache/W*-*.json only", (t) => {
  const d = mkdtempSync(join(tmpdir(), "sdrr-sum-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const put = (p: string, v: unknown) => { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), JSON.stringify(v)); };
  put("s1/p/runc/C0/W1-1.json", { a: 1 });
  put("s1/p/runc/-/W6-1.json", { a: 2 });
  put("s1/p/profile.json", { not: "a result" });
  put("s1/p/runc/C0/notes.json", { not: "a result" });
  put("s2/p/runc/C0/W1-1.json", { a: 3 });
  assert.equal(summary.load(d, "s1").length, 2);
  assert.equal(summary.load(d).length, 3);
  assert.equal(summary.load(d, "missing").length, 0);
  assert.ok(summary.load(d, "s1").every((r) => r._path.startsWith(d)));
});

test("decision constants match docs/TEST-PLAN-M2.md (6 GiB on an 8 GB host, 1.5x runc)", () => {
  assert.equal(summary.MEM_LIMIT_MIB_8GB, 6 * 1024);
  assert.equal(summary.SPEED_BAR, 1.5);
});
