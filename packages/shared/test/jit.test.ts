/**
 * decodeJitConfig (#40): the runner's three config files out of a JIT config,
 * checked fail-closed, with errors that never carry content.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { JitConfigError, RUNNER_CONFIG_FILES, RUNNER_CONFIG_FILE_MAX, decodeJitConfig, runnerConfigBytes, runnerConfigWire, runnerConfigWireV, runnerJitOf } from "../src/index.ts";

const b64 = (s: string) => btoa(s);
const SECRET = "c2VjcmV0LXZhbHVlLW5ldmVyLWxvZ2dlZA";
const FILES: Record<string, string> = {
  ".runner": b64(JSON.stringify({ agentId: 7, agentName: "sdrr-x-0-1", serverUrl: "https://example.invalid/" })),
  ".credentials": b64(JSON.stringify({ scheme: "OAuth", data: { clientId: SECRET } })),
  ".credentials_rsaparams": b64(JSON.stringify({ d: SECRET, modulus: "AQAB" })),
};
const enc = (o: unknown) => b64(JSON.stringify(o));

test("a well-formed JIT config gives exactly the three files, in order, byte for byte", () => {
  const out = decodeJitConfig(enc(FILES));
  assert.deepEqual(out.map((f) => f.name), [...RUNNER_CONFIG_FILES]);
  for (const f of out) assert.equal(new TextDecoder().decode(f.bytes), atob(FILES[f.name]!));
  // Key order in the JSON doesn't matter; url-safe base64 is accepted too (GitHub's own alphabet isn't documented).
  const reordered = { ".credentials_rsaparams": FILES[".credentials_rsaparams"], ".runner": FILES[".runner"], ".credentials": FILES[".credentials"] };
  assert.deepEqual(decodeJitConfig(enc(reordered)).map((f) => f.name), [...RUNNER_CONFIG_FILES]);
  assert.equal(decodeJitConfig(enc(FILES).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")).length, 3);
});

test("anything else is refused, and the error never carries a value (negative cases)", () => {
  const cases: Array<[string, string, RegExp]> = [
    ["not base64", "not base64!", /not base64/],
    ["empty", "", /not base64/],
    ["base64 of junk", b64("junk"), /not a JSON object/],
    ["a JSON array", enc([FILES]), /not a JSON object/],
    ["a JSON string", enc("x"), /not a JSON object/],
    ["one file missing", enc({ ".runner": FILES[".runner"], ".credentials": FILES[".credentials"] }), /missing \.credentials_rsaparams/],
    ["an extra file", enc({ ...FILES, ".env": b64("{}") }), /exactly .*; 1 other file/],
    ["a path as a name", enc({ ...FILES, "../../etc/passwd": b64("{}") }), /1 other file/],
    ["a renamed file", enc({ ".runner": FILES[".runner"], ".credentials": FILES[".credentials"], ".rsaparams": FILES[".credentials_rsaparams"] }), /missing \.credentials_rsaparams; 1 other/],
    ["a value not base64", enc({ ...FILES, ".runner": "{not base64}" }), /\.runner is not base64/],
    ["an empty value", enc({ ...FILES, ".credentials": "" }), /\.credentials is not base64/],
    ["a number value", enc({ ...FILES, ".credentials": 5 }), /\.credentials is not base64/],
    ["a file that isn't JSON", enc({ ...FILES, ".runner": b64("plain text") }), /\.runner is not a JSON object/],
    ["a file that's a JSON array", enc({ ...FILES, ".runner": b64("[1]") }), /\.runner is not a JSON object/],
    ["a file over the cap", enc({ ...FILES, ".runner": b64(JSON.stringify({ x: "a".repeat(RUNNER_CONFIG_FILE_MAX) })) }), /\.runner is over 8192 bytes/],
    ["bytes that aren't UTF-8", enc({ ...FILES, ".runner": btoa("\xff\xfe{}") }), /\.runner is not a JSON object/],
  ];
  for (const [what, input, want] of cases) {
    assert.throws(() => decodeJitConfig(input), (e: unknown) => {
      assert.ok(e instanceof JitConfigError, what);
      assert.match((e as Error).message, want, what);
      assert.ok(!(e as Error).message.includes(SECRET) && !(e as Error).message.includes("passwd"), `${what}: the message carries content`);
      return true;
    }, what);
  }
});

test("the wire form (net -> root): the net side's files round-trip byte for byte; runnerJitOf never carries the encoded config", () => {
  const files = decodeJitConfig(enc(FILES));
  const wire = runnerConfigWire(files);
  assert.deepEqual(Object.keys(wire).sort(), [...RUNNER_CONFIG_FILES].sort());
  assert.ok(runnerConfigWireV(wire).ok);
  const back = runnerConfigBytes(wire);
  for (let i = 0; i < 3; i++) assert.deepEqual([...back[i]!.bytes], [...files[i]!.bytes]);
  // Root writes whatever bytes it got: content that isn't JSON passes the shape check (root never parses it).
  assert.ok(runnerConfigWireV({ ...wire, ".runner": btoa("\xff\x00{") }).ok);
  const rj = runnerJitOf({ runner_name: "sdrr-abcdefghij-0-1", labels: ["sd-rack"], expires_at: "2026-11-19T12:10:00Z", encoded_jit_config: enc(FILES) });
  assert.ok(!("encoded_jit_config" in rj) && !JSON.stringify(rj).includes(enc(FILES).slice(0, 40)));
  // The net side refuses a bad config before anything could be sent.
  assert.throws(() => runnerJitOf({ runner_name: "sdrr-abcdefghij-0-1", labels: ["sd-rack"], expires_at: "2026-11-19T12:10:00Z", encoded_jit_config: enc({ ...FILES, ".env": b64("{}") }) }), JitConfigError);
});

test("root's shape check (runnerConfigWireV) refuses anything but exactly three named blobs of 1..8 KiB (negative cases)", () => {
  const wire = runnerConfigWire(decodeJitConfig(enc(FILES)));
  const max = btoa("a".repeat(RUNNER_CONFIG_FILE_MAX));
  assert.ok(runnerConfigWireV({ ...wire, ".runner": max }).ok, "exactly 8 KiB is fine");
  const cases: Array<[string, unknown]> = [
    ["not an object", "x"], ["an array", [wire]], ["null", null],
    ["an extra name", { ...wire, ".env": "e30=" }],
    ["a missing name", { ".runner": wire[".runner"], ".credentials": wire[".credentials"] }],
    ["a renamed one", { ".runner": wire[".runner"], ".credentials": wire[".credentials"], ".rsa": wire[".credentials_rsaparams"] }],
    ["an oversize blob (8 KiB + 1)", { ...wire, ".runner": btoa("a".repeat(RUNNER_CONFIG_FILE_MAX + 1)) }],
    ["an empty blob", { ...wire, ".runner": "" }],
    ["not bytes (a number)", { ...wire, ".runner": 5 }],
    ["not bytes (an object)", { ...wire, ".runner": { a: 1 } }],
    ["url-safe base64", { ...wire, ".runner": "_-__" }],
    ["unpadded base64", { ...wire, ".runner": "e30" }],
    ["base64 with junk", { ...wire, ".runner": "e30=\n" }],
    ["non-canonical padding bits (one =)", { ...wire, ".runner": "e31=" }],
    ["non-canonical padding bits (two =)", { ...wire, ".runner": "QR==" }],
  ];
  for (const [what, v] of cases) {
    assert.equal(runnerConfigWireV(v).ok, false, what);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) assert.throws(() => runnerConfigBytes(v as never), JitConfigError, what);
  }
});
