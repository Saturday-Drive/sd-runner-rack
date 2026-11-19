/** Tests for bench/lib/util.ts. Run: node --test bench/tests/*.test.ts */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cmpTuple, die, Exit, isRoot, log, logSink, median, pyFixed, pyFixedGrouped, pyJsonDumps, pyRound, pyStrFloat, read, run, sh, TimeoutExpired,
} from "../lib/util.ts";

test("pyFixed: exact ties go to the even digit, like Python", () => {
  assert.equal(pyFixed(2.5, 0), "2");
  assert.equal(pyFixed(3.5, 0), "4");
  assert.equal(pyFixed(1400.5, 0), "1400");
  assert.equal(pyFixed(0.25, 1), "0.2"); // 0.25 is exact in binary: a real tie
  assert.equal(pyFixed(0.375, 2), "0.38");
});

test("pyFixed: non-ties round the exact binary value (no double rounding)", () => {
  assert.equal(pyFixed(0.15, 1), "0.1"); // 0.1499999… in binary
  assert.equal(pyFixed(2.675, 2), "2.67"); // 2.67499…
  assert.equal(pyFixed(1.005, 2), "1.00");
  assert.equal(pyFixed(7.66, 1), "7.7");
  assert.equal(pyFixed(-2.5, 0), "-2");
  assert.equal(pyFixed(-0.5, 0), "-0"); // Python keeps the sign on a tie to zero too
  assert.equal(pyFixed(-0.04, 1), "-0.0"); // Python keeps the sign: f"{-0.04:.1f}" == "-0.0"
  assert.equal(pyFixed(0, 2), "0.00");
});

test("pyRound and pyFixedGrouped", () => {
  assert.equal(pyRound(14.5), 14);
  assert.equal(pyRound(15.5), 16);
  assert.equal(pyRound(1.2345, 2), 1.23);
  assert.equal(pyFixedGrouped(1234567.5, 0), "1,234,568");
  assert.equal(pyFixedGrouped(999, 0), "999");
  assert.equal(pyFixedGrouped(-12345.6, 1), "-12,345.6");
});

test("median like statistics.median, ignoring nulls", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([null, 5, undefined]), 5);
  assert.equal(median([]), null);
  assert.equal(median([null]), null);
});

test("pyJsonDumps matches json.dumps(sort_keys=True) with ensure_ascii", () => {
  assert.equal(pyJsonDumps({ b: 1, a: "x" }), '{"a": "x", "b": 1}');
  assert.equal(pyJsonDumps({ k: null, t: true }), '{"k": null, "t": true}');
  assert.equal(pyJsonDumps("Ryzen™ «x»"), '"Ryzen\\u2122 \\u00abx\\u00bb"');
  assert.equal(pyJsonDumps('q"\\\n'), '"q\\"\\\\\\n"');
  assert.equal(pyJsonDumps([1, "a"]), '[1, "a"]');
  assert.throws(() => pyJsonDumps(1.5)); // the profile id never hashes floats
});

test("pyStrFloat keeps Python's .0 on whole floats", () => {
  assert.equal(pyStrFloat(8), "8.0");
  assert.equal(pyStrFloat(7.7), "7.7");
  assert.equal(pyStrFloat("?"), "?");
});

test("cmpTuple sorts like Python tuples of str", () => {
  const xs = [["W2", "C0", "runc"], ["W1", "C2", "kata"], ["W1", "C2", "gvisor"], ["W1", "-", "x"]];
  assert.deepEqual(xs.sort(cmpTuple), [["W1", "-", "x"], ["W1", "C2", "gvisor"], ["W1", "C2", "kata"], ["W2", "C0", "runc"]]);
  assert.equal(cmpTuple(["a"], ["a", "b"]) < 0, true);
});

test("sh: capture, check, missing command, timeout", () => {
  assert.equal(sh(["sh", "-c", "echo hi"], { capture: true }).stdout, "hi\n");
  assert.throws(() => sh(["sh", "-c", "exit 3"], { capture: true }), (e: unknown) => e instanceof Exit && /exit 3/.test((e as Error).message));
  assert.equal(sh(["sh", "-c", "exit 3"], { check: false, capture: true }).code, 3);
  assert.throws(() => sh(["sdrr-no-such-command"], { capture: true }), Exit);
  assert.equal(sh(["sdrr-no-such-command"], { check: false, capture: true }).code, 127);
  assert.throws(() => sh(["sleep", "5"], { capture: true, timeoutMs: 100 }), TimeoutExpired);
  assert.equal(sh(["cat"], { capture: true, input: "abc" }).stdout, "abc");
});

test("run and read never throw", () => {
  assert.equal(run(["sdrr-no-such-command"]), "");
  assert.equal(run(["sh", "-c", "echo ok"]), "ok\n");
  assert.equal(read("/nonexistent/sdrr", "dflt"), "dflt");
});

test("die throws Exit (so finally blocks still run)", () => {
  let cleaned = false;
  assert.throws(() => { try { die("stop"); } finally { cleaned = true; } }, (e: unknown) => e instanceof Exit && (e as Error).message === "stop");
  assert.equal(cleaned, true);
});

test("isRoot is a boolean; log writes [HH:MM:SS] lines", () => {
  assert.equal(typeof isRoot(), "boolean");
  const out: string[] = [];
  const real = logSink.write;
  logSink.write = (s) => { out.push(s); };
  try { log("hello"); } finally { logSink.write = real; }
  assert.match(out[0], /^\[\d\d:\d\d:\d\d\] hello\n$/);
});
