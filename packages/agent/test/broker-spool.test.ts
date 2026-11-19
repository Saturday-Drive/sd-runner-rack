import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HEADERS, MAX_LOG_BYTES, MemoryNonceStore, fromBase64Url, generateMachineKey, utf8, verifyRequest } from "@sdrr/shared";
import { BrokerClient, BrokerError, enrollmentProof, type FetchLike } from "../src/broker.ts";
import { enforceCap, listSpool, readSpoolEntry, spoolDiag, uploadSpool } from "../src/spool.ts";
import { quietLog, withTmp } from "./helpers.ts";

const RUNNER = "sdrr-abcdefghij-0-1";
const JIT_OK = { runner_name: RUNNER, labels: ["self-hosted", "sd-rack", "linux", "x64"], encoded_jit_config: "eyJhIjoxfQ==", expires_at: "2026-11-19T12:00:00Z" };

/** A fake broker: records requests, answers with `reply`. */
function fakeFetch(reply: (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => { status: number; body: unknown }) {
  const reqs: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const f: FetchLike = async (url, init) => {
    reqs.push({ url, ...init });
    const r = reply(url, init);
    return { status: r.status, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  };
  return { f, reqs };
}

test("broker: machine calls are signed with the machine key and verify with the shared verifier", async () => {
  const key = await generateMachineKey();
  const { f, reqs } = fakeFetch(() => ({ status: 200, body: JIT_OK }));
  const b = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: f, identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  assert.deepEqual(await b.jit(0), JIT_OK);
  const r = reqs[0]!;
  assert.equal(r.url, "https://broker.example.org/jit");
  assert.deepEqual(JSON.parse(r.body!), { slot: 0 }, "the agent sends only the slot: never a group, labels or name");
  const v = await verifyRequest({
    method: "POST", path: "/jit", body: r.body!, header: (n) => r.headers[n] ?? null,
    publicKeyFor: async (id) => (id === "abcdefghij" ? key.publicKey : null), nonces: new MemoryNonceStore(),
  });
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.ok(r.headers[HEADERS.signature]);
});

test("broker: invalid, oversized and error responses are refused (the agent never trusts the network)", async () => {
  const key = await generateMachineKey();
  const mk = (status: number, body: unknown) => new BrokerClient({ baseUrl: "https://b.example.org", fetch: fakeFetch(() => ({ status, body })).f, identity: { machineId: "abcdefghij", privateKey: key.privateKey } });
  await assert.rejects(mk(200, { ...JIT_OK, runner_name: "my-laptop" }).jit(0), (e: unknown) => e instanceof BrokerError && e.code === "bad_response");
  await assert.rejects(mk(200, { ...JIT_OK, extra: "field" }).jit(0), /bad_response/);
  await assert.rejects(mk(200, "not json").jit(0), /bad_json/);
  // "forbidden" is the broker's code for a machine that isn't approved (shared ERROR_HTTP_STATUS).
  await assert.rejects(mk(403, { error: "forbidden", message: "pending approval" }).jit(0), (e: unknown) => e instanceof BrokerError && e.code === "forbidden" && e.status === 403);
  await assert.rejects(mk(500, "<html>").jit(0), /bad_json/);
  await assert.rejects(mk(200, "x".repeat(2 * 1024 * 1024)).jit(0), /response_too_large/);
});

test("broker: https bare origins only; enroll-finish sends the user token as a bearer, unsigned", async () => {
  assert.throws(() => new BrokerClient({ baseUrl: "http://broker.example.org" }), /must be https/);
  assert.throws(() => new BrokerClient({ baseUrl: "https://broker.example.org/api" }), /bare https origin/);
  assert.throws(() => new BrokerClient({ baseUrl: "https://u:p@broker.example.org" }), /bare https origin/);
  const { f, reqs } = fakeFetch(() => ({ status: 200, body: { machine_id: "abcdefghij", owner: "nico", status: "pending" } }));
  const b = new BrokerClient({ baseUrl: "https://broker.example.org", fetch: f });
  await b.enrollFinish({ enrollment_id: "x".repeat(20), proof: "p".repeat(86) }, "gho_usertoken");
  assert.equal(reqs[0]!.headers["authorization"], "Bearer gho_usertoken");
  assert.ok(!reqs[0]!.headers[HEADERS.signature]);
  await assert.rejects(new BrokerClient({ baseUrl: "https://b.example.org", fetch: f }).jit(0), /no machine identity/);
});

test("enrollment proof is an Ed25519 signature of the enrollment id under the machine key", async () => {
  const key = await generateMachineKey();
  const proof = await enrollmentProof(key.privateKey, "enroll-123456789012");
  const pub = await crypto.subtle.importKey("raw", fromBase64Url(key.publicKey), { name: "Ed25519" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "Ed25519" }, pub, fromBase64Url(proof), utf8("enroll-123456789012")));
  assert.ok(!(await crypto.subtle.verify({ name: "Ed25519" }, pub, fromBase64Url(proof), utf8("enroll-other"))));
});

test("spool: redacted .tar.gz per runner, oldest-first upload, deleted only once stored", () => withTmp(async (dir) => {
  const log = quietLog();
  const s = join(dir, "s"), spool = join(dir, "spool");
  mkdirSync(join(s, "diag"), { recursive: true });
  const tok = "gh" + "s_" + "B".repeat(36);
  writeFileSync(join(s, "diag", "Runner_1.log"), `connected with ${tok}\n`);
  const p = spoolDiag(s, spool, RUNNER, 1_763_550_000_000, log)!;
  assert.ok(p && existsSync(p));
  const raw = gunzipSync(readFileSync(p)).toString("latin1");
  assert.ok(!raw.includes(tok) && raw.includes("[REDACTED:github-token]"), "redacted before it rests on disk");
  assert.throws(() => spoolDiag(s, spool, "my-laptop", 1, log), /not a rack runner name/);
  spoolDiag(s, spool, "sdrr-abcdefghij-0-2", 1_763_550_000_001, log);
  assert.deepEqual(listSpool(spool).map((e) => e.runnerName), [RUNNER, "sdrr-abcdefghij-0-2"]);
  // First upload fails: nothing deleted, stops there.
  const sent: string[] = [];
  // root hands entries over by NAME; the net side reads them (readSpoolEntry).
  const failing = async (name: string) => { sent.push(readSpoolEntry(spool, name).runner_name); throw new Error("down"); };
  assert.equal(await uploadSpool(spool, failing, log), 0);
  assert.equal(listSpool(spool).length, 2);
  assert.deepEqual(sent, [RUNNER]);
  // Then the broker is back: both go, oldest first, and are deleted.
  const ok: Array<{ runner_name: string; sha256: string; content_base64: string }> = [];
  assert.equal(await uploadSpool(spool, async (name) => { ok.push(readSpoolEntry(spool, name)); return {}; }, log), 2);
  assert.deepEqual(ok.map((r) => r.runner_name), [RUNNER, "sdrr-abcdefghij-0-2"]);
  assert.ok(ok.every((r) => /^[0-9a-f]{64}$/.test(r.sha256) && Buffer.from(r.content_base64, "base64").length <= MAX_LOG_BYTES));
  assert.equal(listSpool(spool).length, 0);
}));

test("spool: no diag -> nothing spooled; the cap drops the oldest entries first", () => withTmp((dir) => {
  const log = quietLog();
  mkdirSync(join(dir, "empty"));
  assert.equal(spoolDiag(join(dir, "empty"), join(dir, "spool"), RUNNER, 1, log), null);
  mkdirSync(join(dir, "spool"), { recursive: true });
  for (let i = 1; i <= 3; i++) writeFileSync(join(dir, "spool", `${String(i).padStart(13, "0")}-sdrr-abcdefghij-0-${i}.tar.gz`), "x".repeat(100));
  writeFileSync(join(dir, "spool", "unrelated.txt"), "keep me");
  assert.equal(enforceCap(join(dir, "spool"), 250, log).length, 1);
  assert.deepEqual(listSpool(join(dir, "spool")).map((e) => e.runnerName), ["sdrr-abcdefghij-0-2", "sdrr-abcdefghij-0-3"]);
  assert.ok(existsSync(join(dir, "spool", "unrelated.txt")));
}));
