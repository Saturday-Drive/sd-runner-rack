/**
 * decodeJitConfig (#40): the runner's three config files out of a JIT config,
 * checked fail-closed, with errors that never carry content.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { JitConfigError, RUNNER_CONFIG_FILES, RUNNER_CONFIG_FILE_MAX, decodeJitConfig } from "../src/index.ts";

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
