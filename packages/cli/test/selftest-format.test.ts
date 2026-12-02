import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECK_DETAIL_MAX, checkLines, detailLine, formatSelftest } from "../src/commands.ts";

// The probe's output as runSelftest returns it (selftest.json): failures as
// the first real s5 enroll saw them (2026-12-02), with made-up details.
const output = {
  checks: [
    { check: "tcp:router", outcome: "pass", detail: { ip: "192.168.31.1" } },
    { check: "arp_table", outcome: "pass-unverified", detail: { entries: [] } },
    { check: "ping_sweep", outcome: "fail", detail: { unavailable: "ping: EPERM", targets: 12 } },
    { check: "github_reachable", outcome: "fail", detail: { error: "getaddrinfo EAI_AGAIN api.github.com" } },
    { check: "host_facts", outcome: "info", detail: { kernel: "7.0.0" } },
  ],
};

test("a failed check carries the probe's detail; a passed one doesn't", () => {
  const lines = checkLines(output);
  assert.deepEqual(lines.map((l) => l.check), ["tcp:router", "arp_table", "ping_sweep", "github_reachable"]);
  assert.equal(lines[0]!.detail, undefined);
  assert.equal(lines[1]!.detail, undefined);
  assert.equal(lines[2]!.detail, '{"unavailable":"ping: EPERM","targets":12}');
  assert.equal(lines[3]!.detail, '{"error":"getaddrinfo EAI_AGAIN api.github.com"}');
});

test("formatSelftest prints the detail under each failed check, and nothing under a pass", () => {
  const text = formatSelftest({ ok: false, problems: ["self-test: check ping_sweep failed", "self-test: check github_reachable failed"], checks: checkLines(output) });
  assert.equal(text, [
    "Self-test: FAIL",
    "  PASS  tcp:router",
    "  PASS  arp_table",
    "  FAIL  ping_sweep",
    '          {"unavailable":"ping: EPERM","targets":12}',
    "  FAIL  github_reachable",
    '          {"error":"getaddrinfo EAI_AGAIN api.github.com"}',
  ].join("\n"));
});

test("a failed check without a detail prints no empty line", () => {
  const lines = checkLines({ checks: [{ check: "interfaces", outcome: "fail" }, { check: "traceroute", outcome: "fail", detail: null }] });
  assert.deepEqual(lines, [{ check: "interfaces", ok: false }, { check: "traceroute", ok: false }]);
  assert.equal(formatSelftest({ ok: false, problems: [], checks: lines }), "Self-test: FAIL\n  FAIL  interfaces\n  FAIL  traceroute");
});

// The detail comes from inside the job container: untrusted. It must never
// put an escape sequence, a control byte or a second line on the terminal.
test("refuses to pass terminal escapes, control bytes or newlines from the probe through", () => {
  const evil = "\x1b]0;pwned\x07\x1b[2J\x1b[31mred\x1b[0m\rover\nFAKE  PASS  everything\x00\x9b";
  for (const detail of [evil, { error: evil }]) {
    const [line] = checkLines({ checks: [{ check: "github_reachable", outcome: "fail", detail }] });
    const shown = formatSelftest({ ok: false, problems: [], checks: [line!] });
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(shown, /[\x00-\x08\x0b-\x1f\x7f-\x9f]/, "no escape or control byte");
    assert.equal(shown.split("\n").length, 3, "the detail stays on one line");
    assert.doesNotMatch(shown, /\n {2}FAKE/, "can't forge a check line");
  }
  // A detail line handed to formatSelftest directly is cleaned again.
  const forged = formatSelftest({ ok: false, problems: [], checks: [{ check: "x", ok: false, detail: "a\n  PASS  y\x1b[2J" }] });
  assert.equal(forged.split("\n").length, 3);
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(forged, /\x1b/);
});

test("a long detail is cut to CHECK_DETAIL_MAX characters", () => {
  const shown = detailLine({ error: "x".repeat(5000) });
  assert.equal(shown.length, CHECK_DETAIL_MAX + 3);
  assert.ok(shown.endsWith("..."));
  assert.equal(detailLine("short"), "short");
});

test("an unserialisable detail doesn't break the report", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.equal(detailLine(cyclic), "(unreadable detail)");
  assert.equal(detailLine(undefined), "");
  assert.equal(detailLine(10n), "(unreadable detail)");
});
