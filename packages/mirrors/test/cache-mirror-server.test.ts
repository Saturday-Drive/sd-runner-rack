/**
 * The GitHub cache mirror's process (cache-mirror-server.ts), as a real HTTP
 * server on loopback with a fake GitHub (an injected fetch: no network) and
 * the real disk store in a temp directory. Proves what the image adds around
 * the decision logic (cache-mirror.test.ts covers that):
 *   - the config is refused unless it's exactly what configs.ts writes
 *     (fixed GitHub hosts, its own sdrr-svc address, the job subnet);
 *   - only clients in the job subnet are answered;
 *   - every upstream URL is checked before it's sent and redirects aren't
 *     followed (C3);
 *   - objects reach disk only whole (temp file, then rename), never when
 *     cut off, over the cap, or abandoned by the job; and are served from
 *     disk only under a fresh grant (C1);
 *   - request bodies are capped; nothing secret is logged (C8).
 * The container itself (uid, read-only root, listening address) is checked
 * in runtime.test.ts against the built image.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest, type Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_NETWORK, LOOKUP_PATH, cacheMirrorConfig, cacheMirrorSettings, mirrorCatalog, type CacheMirrorSettings,
} from "../src/index.ts";
import {
  DiskBlobStore, MAX_REQUEST_BYTES, cacheMirrorSettingsProblems, createCacheMirrorServer, guardedFetch, main,
  parseCacheMirrorSettings, upstreamProblem,
} from "../src/cache-mirror-server.ts";

const cache = mirrorCatalog().find((m) => m.name === "cache")!;
const GENERATED = JSON.parse(cacheMirrorConfig(cache, true)) as CacheMirrorSettings;
const TOKEN = "job-token-" + "y".repeat(24);
const SAS = "sv=2025-01-05&sig=SERVERSECRETSIG";
const BLOB_URL = `https://acct1.blob.core.windows.net/cache/entry-xyz?${SAS}`;
const KEY = "acct1.blob.core.windows.net/cache/entry-xyz";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

test("config: exactly what configs.ts writes for the catalog entry is accepted", () => {
  assert.deepEqual(cacheMirrorSettingsProblems(GENERATED), []);
  const s = parseCacheMirrorSettings(cacheMirrorConfig(cache));
  assert.equal(s.enabled, false, "off unless the agent says otherwise");
  assert.equal(s.listenHost, DEFAULT_NETWORK.ips.cache);
  assert.equal(s.port, 8088);
  assert.equal(s.jobSubnet, DEFAULT_NETWORK.jobSubnet);
  assert.equal(s.publicBase, "http://cache.mirror.sdrr.internal:8088");
  assert.deepEqual(cacheMirrorSettings(cache, DEFAULT_NETWORK, true), GENERATED);
});

test("config: every unexpected value is refused (negative cases)", () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["another results host (C3)", { resultsHost: "evil.example" }, /resultsHost must be results-receiver/],
    ["a LAN results host", { resultsHost: "192.168.1.10" }, /resultsHost must be/],
    ["another storage suffix (C3)", { blobSuffix: ".example.com" }, /blobSuffix must be \.blob\.core\.windows\.net/],
    ["an empty storage suffix", { blobSuffix: "" }, /blobSuffix must be/],
    ["every interface", { listenHost: "0.0.0.0" }, /listenHost 0\.0\.0\.0 must be the mirror's private sdrr-svc address/],
    ["loopback", { listenHost: "127.0.0.1" }, /must be the mirror's private sdrr-svc address/],
    ["a public address", { listenHost: "8.8.8.8" }, /must be the mirror's private/],
    ["not an address", { listenHost: "cache.mirror.sdrr.internal" }, /listenHost must be an IPv4 address/],
    ["an address on the job bridge", { listenHost: "10.213.20.13" }, /inside jobSubnet/],
    ["a public job subnet", { jobSubnet: "8.8.0.0/16" }, /jobSubnet .* must be a private/],
    ["a huge job subnet", { jobSubnet: "10.0.0.0/8" }, /must be a private \/16 or smaller/],
    ["a malformed job subnet", { jobSubnet: "10.213.20.0" }, /jobSubnet must be a CIDR/],
    ["a privileged port", { port: 80 }, /port must be an integer from 1024/],
    ["a string port", { port: "8088" }, /port must be an integer/],
    ["another public base", { publicBase: "http://evil.example:8088" }, /publicBase must be http:\/\/cache\.mirror\.sdrr\.internal:8088/],
    ["a relative data path", { dataPath: "data" }, /dataPath must be an absolute plain path/],
    ["a data path with ..", { dataPath: "/data/../etc" }, /dataPath must be/],
    ["the root as data path", { dataPath: "/" }, /dataPath must be/],
    ["a zero quota", { quotaBytes: 0 }, /quotaBytes must be a positive integer/],
    ["enabled as a string", { enabled: "yes" }, /enabled must be true or false/],
    ["an extra field", { upstream: "http://10.0.0.1" }, /unknown field\(s\): upstream/],
  ];
  for (const [name, over, want] of cases) {
    const p = cacheMirrorSettingsProblems({ ...GENERATED, ...over });
    assert.ok(p.some((x) => want.test(x)), `${name}: ${JSON.stringify(p)}`);
  }
  const { jobSubnet: _j, ...missing } = GENERATED;
  assert.ok(cacheMirrorSettingsProblems(missing).some((x) => /missing field: jobSubnet/.test(x)));
  assert.deepEqual(cacheMirrorSettingsProblems([]), ["config must be a JSON object"]);
  assert.throws(() => parseCacheMirrorSettings("{"), /invalid JSON/);
  assert.throws(() => parseCacheMirrorSettings(JSON.stringify({ ...GENERATED, resultsHost: "x" })), /config refused/);
});

test("main: a bad config never starts a server (fail closed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-cm-main-"));
  try {
    const f = join(dir, "c.json");
    writeFileSync(f, JSON.stringify({ ...GENERATED, dataPath: dir, resultsHost: "evil.example" }));
    await assert.rejects(main([f], () => {}), /resultsHost must be/);
    await assert.rejects(main([], () => {}), /usage/);
    await assert.rejects(main([join(dir, "missing.json")], () => {}), /ENOENT/);
    // A valid config whose address isn't on this machine: listen fails, nothing is served.
    writeFileSync(f, JSON.stringify({ ...GENERATED, dataPath: join(dir, "data"), listenHost: "10.213.121.250" }));
    await assert.rejects(main([f], () => {}), /EADDRNOTAVAIL|EACCES|ENOTFOUND/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Upstream guard (C3)
// ---------------------------------------------------------------------------

test("upstream guard: only https to GitHub's results host or a storage host, port 443, no credentials", () => {
  assert.equal(upstreamProblem(`https://${GENERATED.resultsHost}${LOOKUP_PATH}`, GENERATED), null);
  assert.equal(upstreamProblem(BLOB_URL, GENERATED), null);
  assert.equal(upstreamProblem("https://acct1.blob.core.windows.net:443/x", GENERATED), null);
  for (const [bad, want] of [
    [`http://${GENERATED.resultsHost}/x`, /not https/],
    ["http://acct1.blob.core.windows.net/x", /not https/],
    ["https://acct1.blob.core.windows.net:8443/x", /not port 443/],
    ["https://u:p@acct1.blob.core.windows.net/x", /credentials/],
    ["https://blob.core.windows.net/x", /not GitHub/],
    ["https://.blob.core.windows.net/x", /not GitHub|not a URL/],
    ["https://acct1.blob.core.windows.net.evil.example/x", /not GitHub/],
    ["https://evil.example/x.blob.core.windows.net", /not GitHub/],
    ["https://192.168.1.1/x", /not GitHub/],
    ["https://10.213.21.10/x", /not GitHub/],
    [`https://${GENERATED.resultsHost}.evil.example/x`, /not GitHub/],
    ["file:///etc/passwd", /not https/],
    ["not a url", /not a URL/],
  ] as const) assert.match(upstreamProblem(bad, GENERATED) ?? "allowed", want, bad);
});

test("guardedFetch: a refused URL is never sent; redirects are never followed", async () => {
  const sent: Array<{ url: string; redirect?: RequestInit["redirect"] }> = [];
  const base = (async (url: string, init: RequestInit = {}) => {
    sent.push({ url, redirect: init.redirect });
    return new Response("ok");
  }) as typeof fetch;
  const f = guardedFetch(GENERATED, base);
  await assert.rejects(f("https://192.168.1.1/x"), /upstream refused/);
  await assert.rejects(f("http://acct1.blob.core.windows.net/x"), /upstream refused/);
  assert.equal(sent.length, 0, "nothing reached the network");
  await f(BLOB_URL, { method: "GET" });
  assert.deepEqual(sent, [{ url: BLOB_URL, redirect: "manual" }]);
});

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

interface FakeGithub {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  calls: string[];
}

const ETAG = '"0x8DCSERVER01"';

/**
 * GitHub authorizes key "deps-1" for TOKEN; the signed URL serves `blob()`,
 * with ETAG added unless `blob()` set one (or `etag` is null). A HEAD gets
 * the same status and headers without the body. `calls` records each URL
 * (HEADs as "HEAD <url>").
 */
function fakeGithub(blob: () => Response = () => new Response("CACHE-BYTES-ON-DISK"), etag: string | null = ETAG): FakeGithub {
  const calls: string[] = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(method === "HEAD" ? `HEAD ${url}` : url);
    const h = new Headers(init.headers);
    if (url.endsWith(LOOKUP_PATH)) {
      if (h.get("authorization") !== `Bearer ${TOKEN}`) return new Response('{"msg":"unauthorized"}', { status: 401 });
      const body = JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer)) as { key: string };
      if (body.key !== "deps-1") return new Response('{"ok":false}');
      return new Response(JSON.stringify({ ok: true, signed_download_url: BLOB_URL, matched_key: "deps-1" }));
    }
    if (url === BLOB_URL) {
      const r = blob();
      const headers = new Headers(r.headers);
      if (etag && !headers.has("etag")) headers.set("etag", etag);
      if (method === "HEAD") { await r.body?.cancel(); return new Response(null, { status: r.status, headers }); }
      return new Response(r.body, { status: r.status, headers });
    }
    return new Response("nope", { status: 404 });
  };
  return { fetch, calls };
}

interface Running { base: string; server: Server; dir: string; store: DiskBlobStore; logs: string[]; gh: FakeGithub; close: () => Promise<void> }

async function start(opts: { gh?: FakeGithub; settings?: Partial<CacheMirrorSettings>; fetch?: (url: string, init?: RequestInit) => Promise<Response> } = {}): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-cm-"));
  const logs: string[] = [];
  const gh = opts.gh ?? fakeGithub();
  // Loopback stands in for sdrr0 here (the parser refuses loopback in a real config).
  const s: CacheMirrorSettings = { ...GENERATED, dataPath: join(dir, "data"), listenHost: "127.0.0.1", port: 8088, jobSubnet: "127.0.0.0/8", ...opts.settings };
  const store = new DiskBlobStore(join(dir, "data"), s.quotaBytes, (l) => logs.push(l));
  await store.init();
  const server = createCacheMirrorServer(s, { fetch: opts.fetch ?? gh.fetch, store, log: (l) => logs.push(l) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    base: `http://127.0.0.1:${port}`, server, dir, store, logs, gh,
    close: async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); rmSync(dir, { recursive: true, force: true }); },
  };
}

async function lookup(r: Running, key = "deps-1", token = TOKEN): Promise<Response> {
  return fetch(`${r.base}${LOOKUP_PATH}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ key, version: "v1" }) });
}
/** The grant URL a lookup returns, pointed at the test server instead of the mirror's name. */
async function grantUrl(r: Running): Promise<string> {
  const j = await (await lookup(r)).json() as { signed_download_url: string };
  assert.match(j.signed_download_url, /^http:\/\/cache\.mirror\.sdrr\.internal:8088\/sdrr-blob\/[0-9a-f]{32}$/);
  return j.signed_download_url.replace("http://cache.mirror.sdrr.internal:8088", r.base);
}
const objectFile = (r: Running) => join(r.store.objects, createHash("sha256").update(KEY).digest("hex"));
/** A stored file: its JSON header line (ETag, size) and the bytes after it. */
function stored(r: Running): { meta: { etag: string; size: number }; bytes: Buffer } {
  const f = readFileSync(objectFile(r));
  const nl = f.indexOf(0x0a);
  return { meta: JSON.parse(f.subarray(0, nl).toString("utf8")), bytes: f.subarray(nl + 1) };
}
/**
 * Wait for the store to settle: with a content-length the job has every byte
 * before the mirror reads the end of the upstream body and commits.
 */
async function eventually(check: () => boolean, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await new Promise((d) => setTimeout(d, 10)); }
  return check();
}
const blobCalls = (r: Running) => r.gh.calls.filter((c) => c === BLOB_URL).length;

test("server: an authorized download is stored whole on disk, then served from disk only under a new grant", async () => {
  const r = await start();
  try {
    const res = await fetch(await grantUrl(r));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "CACHE-BYTES-ON-DISK");
    assert.equal(stored(r).bytes.toString("utf8"), "CACHE-BYTES-ON-DISK", "stored under the SHA-256 of its storage key");
    assert.deepEqual(stored(r).meta, { etag: ETAG, size: 19 }, "with the ETag it came with");
    assert.deepEqual(readdirSync(r.store.tmp), [], "no temp file left");
    // Another job, a new grant: served from disk, not downloaded again.
    const again = await fetch(await grantUrl(r));
    assert.equal(again.headers.get("content-length"), "19");
    assert.equal(await again.text(), "CACHE-BYTES-ON-DISK");
    assert.equal(blobCalls(r), 1);
    // The bytes are on disk, but without a grant nothing is served (C1).
    assert.equal((await fetch(`${r.base}/sdrr-blob/${"0".repeat(32)}`)).status, 403);
    const denied = await lookup(r, "deps-1", "another-repos-token");
    assert.equal(denied.status, 401);
  } finally { await r.close(); }
});

test("server: only clients in the job subnet are answered; GitHub is never asked for anyone else (negative case)", async () => {
  const r = await start({ settings: { jobSubnet: "10.213.20.0/24" } });
  try {
    const res = await lookup(r);
    assert.equal(res.status, 403);
    assert.equal(await res.text(), "not a rack job");
    assert.equal(r.gh.calls.length, 0);
  } finally { await r.close(); }
  // Positive control: the same request from inside the subnet is forwarded.
  const ok = await start();
  try {
    assert.equal((await lookup(ok)).status, 200);
    assert.equal(ok.gh.calls.length, 1);
  } finally { await ok.close(); }
});

test("server: a request body over the cap is refused before GitHub is asked (negative case)", async () => {
  const r = await start();
  try {
    const big = await fetch(`${r.base}${LOOKUP_PATH}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "x".repeat(MAX_REQUEST_BYTES + 1) });
    assert.equal(big.status, 413);
    assert.equal(r.gh.calls.length, 0);
    // Chunked (no content-length) is capped too.
    const chunks = new ReadableStream<Uint8Array>({
      start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(64 * 1024)); c.close(); },
    });
    const chunked = await fetch(`${r.base}${LOOKUP_PATH}`, { method: "POST", body: chunks, duplex: "half" } as RequestInit);
    assert.equal(chunked.status, 413);
    assert.equal(r.gh.calls.length, 0);
  } finally { await r.close(); }
});

test("server: a cut-off download is served as far as it got but never stored; the next job downloads again (negative case)", async () => {
  // GitHub's storage says 100 bytes, sends 40 and ends.
  const r = await start({ gh: fakeGithub(() => new Response("A".repeat(40), { headers: { "content-length": "100" } })) });
  try {
    const res = await fetch(await grantUrl(r)).then((x) => x.text()).catch((e: Error) => e);
    assert.ok(typeof res !== "string" || res.length < 100, "the job never gets a whole object");
    await new Promise((d) => setTimeout(d, 50));
    assert.deepEqual(readdirSync(r.store.objects), [], "nothing stored");
    assert.deepEqual(readdirSync(r.store.tmp), [], "no temp file left");
    await fetch(await grantUrl(r)).then((x) => x.text()).catch(() => "");
    assert.equal(blobCalls(r), 2);
  } finally { await r.close(); }
  // Positive control: a matching content-length is stored.
  const ok = await start({ gh: fakeGithub(() => new Response("A".repeat(40), { headers: { "content-length": "40" } })) });
  try {
    assert.equal((await (await fetch(await grantUrl(ok))).text()).length, 40);
    assert.ok(await eventually(() => readdirSync(ok.store.objects).length === 1), "stored");
  } finally { await ok.close(); }
});

test("server: a storage error mid-download stores nothing (negative case)", async () => {
  const failing = () => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode("partial")); },
    pull(c) { c.error(new Error("connection reset")); },
  }));
  const r = await start({ gh: fakeGithub(failing) });
  try {
    await fetch(await grantUrl(r)).then((x) => x.text()).catch(() => "");
    await new Promise((d) => setTimeout(d, 50));
    assert.deepEqual(readdirSync(r.store.objects), []);
    assert.deepEqual(readdirSync(r.store.tmp), []);
    assert.ok(!r.logs.join("\n").includes("connection reset"), "the upstream error's text isn't logged");
  } finally { await r.close(); }
});

test("server: a declared body over the cap is refused at once, without waiting for it (negative case)", async () => {
  const r = await start();
  try {
    // Says 2 MiB, sends 10 bytes and keeps the connection open: only the declared size can refuse it.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: new URL(r.base).port, path: LOOKUP_PATH, method: "POST", headers: { "content-length": String(2 * MAX_REQUEST_BYTES) } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); req.destroy(); });
      req.on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") reject(e); });
      req.write("0123456789");
      setTimeout(() => { req.destroy(); resolve(-1); }, 2000);
    });
    assert.equal(status, 413);
    assert.equal(r.gh.calls.length, 0);
  } finally { await r.close(); }
});

test("server: a storage answer other than a plain 200 (a 206 partial) is neither served nor stored (negative case)", async () => {
  const r = await start({ gh: fakeGithub(() => new Response("PART", { status: 206, headers: { "content-range": "bytes 0-3/100" } })) });
  try {
    assert.equal((await fetch(await grantUrl(r))).status, 502);
    await new Promise((d) => setTimeout(d, 50));
    assert.deepEqual(readdirSync(r.store.objects), []);
  } finally { await r.close(); }
});

test("server: an object over the cap is served whole but not stored", async () => {
  const r = await start({ settings: { quotaBytes: 1024 }, gh: fakeGithub(() => new Response("B".repeat(4096))) });
  try {
    assert.equal((await (await fetch(await grantUrl(r))).text()).length, 4096);
    assert.deepEqual(readdirSync(r.store.objects), []);
    assert.deepEqual(readdirSync(r.store.tmp), []);
  } finally { await r.close(); }
});

test("server: a big object streams through in chunks and lands on disk byte for byte", async () => {
  const data = randomBytes(6 * 1024 * 1024);
  const chunk = 256 * 1024;
  const r = await start({
    gh: fakeGithub(() => {
      let at = 0;
      return new Response(new ReadableStream<Uint8Array>({
        pull(c) {
          if (at >= data.length) { c.close(); return; }
          c.enqueue(new Uint8Array(data.subarray(at, at + chunk)));
          at += chunk;
        },
      }), { headers: { "content-length": String(data.length) } });
    }),
  });
  try {
    const got = Buffer.from(await (await fetch(await grantUrl(r))).arrayBuffer());
    assert.ok(got.equals(data), "the job got the exact bytes");
    assert.ok(await eventually(() => readdirSync(r.store.objects).length === 1), "stored");
    assert.ok(stored(r).bytes.equals(data), "the store has the exact bytes");
  } finally { await r.close(); }
});

test("server: a job that hangs up mid-download leaves nothing stored (negative case)", async () => {
  let pulls = 0;
  const endless = () => new Response(new ReadableStream<Uint8Array>({
    async pull(c) {
      pulls++;
      await new Promise((d) => setTimeout(d, 2));
      c.enqueue(new Uint8Array(16 * 1024));
    },
  }));
  const r = await start({ gh: fakeGithub(endless) });
  try {
    const url = new URL(await grantUrl(r));
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname }, (res) => {
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.on("error", (e) => { if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") reject(e); });
      req.end();
    });
    await new Promise((d) => setTimeout(d, 200));
    const after = pulls;
    await new Promise((d) => setTimeout(d, 100));
    assert.equal(pulls, after, "it stopped reading from upstream");
    assert.deepEqual(readdirSync(r.store.objects), []);
    assert.deepEqual(readdirSync(r.store.tmp), [], "the temp file was removed");
  } finally { await r.close(); }
});

test("server: an upstream redirect is not followed and nothing is stored (C3, negative case)", async () => {
  const sent: string[] = [];
  const base = (async (url: string) => {
    sent.push(url);
    if (url.endsWith(LOOKUP_PATH)) return new Response(JSON.stringify({ ok: true, signed_download_url: BLOB_URL }));
    // The storage host answers with a redirect into the LAN.
    return new Response(null, { status: 302, headers: { location: "http://192.168.1.1/steal" } });
  }) as typeof fetch;
  const gh: FakeGithub = { fetch: async () => new Response(""), calls: [] };
  const r = await start({ gh, fetch: guardedFetch(GENERATED, base) });
  try {
    const res = await fetch(await grantUrl(r));
    assert.equal(res.status, 502);
    assert.ok(!sent.some((u) => u.includes("192.168.1.1")), "the redirect target was never fetched");
    assert.deepEqual(readdirSync(r.store.objects), []);
  } finally { await r.close(); }
});

test("server: tokens, signed URLs and grant ids are never logged or written to disk (C8)", async () => {
  const r = await start();
  try {
    const url = await grantUrl(r);
    const id = url.split("/").pop()!;
    await (await fetch(url)).text();
    await (await fetch(`${r.base}/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" })).text();
    const disk = readdirSync(r.store.objects).map((f) => f + readFileSync(join(r.store.objects, f), "utf8")).join("");
    const everything = r.logs.join("\n") + disk;
    for (const secret of [TOKEN, "SERVERSECRETSIG", id]) assert.ok(!everything.includes(secret), `${secret.slice(0, 12)}... leaked`);
    assert.ok(r.logs.some((l) => /granted/.test(l)), "it does log what it did (positive control)");
    assert.ok(!r.logs.join("\n").includes("entry-xyz"), "never the storage object's path");
  } finally { await r.close(); }
});

test("server: a request target that isn't a path is refused; disabled answers 503 without asking GitHub", async () => {
  const r = await start();
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: new URL(r.base).port, path: `http://evil.example${LOOKUP_PATH}`, method: "POST" }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end("{}");
    });
    assert.equal(status, 400);
    assert.equal(r.gh.calls.length, 0);
  } finally { await r.close(); }
  const off = await start({ settings: { enabled: false } });
  try {
    assert.equal((await lookup(off)).status, 503);
    assert.equal(off.gh.calls.length, 0);
  } finally { await off.close(); }
});

test("server: a stored copy whose ETag changed upstream is downloaded again, never served (C1, negative case)", async () => {
  let version = 1;
  const gh = fakeGithub(() => new Response(`BYTES-V${version}`, { headers: { etag: `"v${version}"` } }));
  const r = await start({ gh });
  try {
    assert.equal(await (await fetch(await grantUrl(r))).text(), "BYTES-V1");
    assert.equal(await (await fetch(await grantUrl(r))).text(), "BYTES-V1", "same ETag: a local hit");
    assert.equal(blobCalls(r), 1);
    version = 2; // the path now holds other bytes
    assert.equal(await (await fetch(await grantUrl(r))).text(), "BYTES-V2");
    assert.equal(blobCalls(r), 2);
    assert.ok(await eventually(() => stored(r).meta.etag === '"v2"'), "the copy was replaced");
  } finally { await r.close(); }
});

test("server: a download without an ETag is served but never stored (it couldn't be revalidated)", async () => {
  const r = await start({ gh: fakeGithub(undefined, null) });
  try {
    assert.equal(await (await fetch(await grantUrl(r))).text(), "CACHE-BYTES-ON-DISK");
    await new Promise((d) => setTimeout(d, 50));
    assert.deepEqual(readdirSync(r.store.objects), []);
  } finally { await r.close(); }
});

test("server: the store's total stays under the quota: once full, objects are served but not kept (negative case)", async () => {
  let n = 0;
  const keys = ["a", "b", "c"].map((x) => `https://acct1.blob.core.windows.net/cache/${x}?${SAS}`);
  const gh: FakeGithub = { calls: [], fetch: async (url, init = {}) => {
    if (url.endsWith(LOOKUP_PATH)) return new Response(JSON.stringify({ ok: true, signed_download_url: keys[n++ % 3] }));
    const h = { etag: `"${url.slice(-60, -50)}"`, "content-length": "600" };
    return (init.method ?? "GET") === "HEAD" ? new Response(null, { headers: h }) : new Response("Z".repeat(600), { headers: h });
  } };
  const r = await start({ gh, settings: { quotaBytes: 1500 } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await (await fetch(await grantUrl(r))).text()).length, 600, `object ${i} served`);
    await new Promise((d) => setTimeout(d, 100));
    assert.equal(readdirSync(r.store.objects).length, 2, "the third would pass the cap");
    assert.ok(r.store.usedBytes() <= 1500, String(r.store.usedBytes()));
    assert.deepEqual(readdirSync(r.store.tmp), []);
    assert.ok(r.logs.some((l) => /disk cap is reached/.test(l)));
    // A restart counts what's already there.
    const again = new DiskBlobStore(join(r.dir, "data"), 1500);
    await again.init();
    assert.equal(again.usedBytes(), r.store.usedBytes());
  } finally { await r.close(); }
});

test("disk store: a file whose header doesn't match its bytes is never served (negative case)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-cm-hdr-"));
  try {
    const store = new DiskBlobStore(join(dir, "data"), 1024 * 1024);
    await store.init();
    const w = await store.begin("k", 100, ETAG);
    await w.write(new TextEncoder().encode("hello"));
    await w.commit();
    const got = await store.get("k");
    assert.ok(got && got.size === 5 && got.etag === ETAG);
    const f = join(store.objects, createHash("sha256").update("k").digest("hex"));
    writeFileSync(f, readFileSync(f).toString("utf8") + "extra");
    assert.equal(await store.get("k"), null, "a longer file than its header says");
    writeFileSync(f, "no header at all");
    assert.equal(await store.get("k"), null);
    writeFileSync(f, '{"size":3}\nabc');
    assert.equal(await store.get("k"), null, "no ETag");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("disk store: keys never name a path, temp files from a crash are cleared, over-cap writes leave nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdrr-cm-store-"));
  try {
    const store = new DiskBlobStore(join(dir, "data"), 1024 * 1024);
    await store.init();
    writeFileSync(join(store.tmp, "left-by-a-crash"), "x");
    mkdirSync(join(store.tmp, "a-dir"));
    await store.init();
    assert.deepEqual(readdirSync(store.tmp), []);
    const w = await store.begin("../../etc/passwd", 100, ETAG);
    await w.write(new TextEncoder().encode("hi"));
    await w.commit();
    assert.deepEqual(readdirSync(join(dir, "data")).sort(), ["objects", "tmp"], "nothing written outside objects/");
    assert.deepEqual(readdirSync(store.objects), [createHash("sha256").update("../../etc/passwd").digest("hex")]);
    const big = await store.begin("big", 4, ETAG);
    await big.write(new Uint8Array(5));
    await big.commit();
    assert.equal(await store.get("big"), null);
    assert.deepEqual(readdirSync(store.tmp), []);
    const aborted = await store.begin("aborted", 100, ETAG);
    await aborted.write(new Uint8Array(3));
    await aborted.abort();
    assert.equal(await store.get("aborted"), null);
    assert.deepEqual(readdirSync(store.tmp), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
