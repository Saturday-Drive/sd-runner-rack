/**
 * The GitHub cache mirror, against a fake GitHub cache service. Proves the
 * CACHING.md layer-4 rule: bytes are served only when GitHub authorized THAT
 * request, and no token or signed URL is ever stored or logged.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LOOKUP_PATH, MemoryBlobStore, createCacheMirror, objectKeyOf, type CacheMirrorSettings } from "../src/index.ts";

const SETTINGS: CacheMirrorSettings = {
  enabled: true,
  resultsHost: "results-receiver.actions.githubusercontent.com",
  blobSuffix: ".blob.core.windows.net",
  dataPath: "/data",
  quotaBytes: 1024 * 1024,
  listenHost: "10.213.21.13",
  port: 8088,
  jobSubnet: "10.213.20.0/24",
  publicBase: "http://cache.mirror.sdrr.internal:8088",
};
const TOKEN = "job-token-" + "x".repeat(20);
const SAS = "sv=2025-01-05&sig=SECRETSIG";
const BLOB_URL = `https://acct1.blob.core.windows.net/cache/entry-abc?${SAS}`;
const BASE = "http://cache.mirror.sdrr.internal:8088";
const ETAG = '"0x8DCAFE0001"';
const KEY = "acct1.blob.core.windows.net/cache/entry-abc";
/** GET downloads of the signed URL (HEAD revalidations not counted). */
const downloads = (gh: { calls: Array<{ url: string; method: string }> }) => gh.calls.filter((c) => c.url === BLOB_URL && c.method === "GET").length;

/**
 * A fake GitHub: authorizes a lookup only for TOKEN and key "deps-1"; serves
 * the blob only through the signed URL; records every call.
 */
function fakeGithub(opts: { downloadUrl?: string; blob?: string; etag?: string | null; headEtag?: string | null; headStatus?: number } = {}) {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const fetch = async (url: string, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    calls.push({ url, method: init.method ?? "GET", auth: h.get("authorization") });
    if (url.endsWith(LOOKUP_PATH)) {
      if (h.get("authorization") !== `Bearer ${TOKEN}`) return new Response('{"msg":"unauthorized"}', { status: 401 });
      const body = JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer));
      if (body.key !== "deps-1") return new Response('{"ok":false}', { status: 200 });
      return new Response(JSON.stringify({ ok: true, signed_download_url: opts.downloadUrl ?? BLOB_URL, matched_key: "deps-1" }), { status: 200 });
    }
    if (url === (opts.downloadUrl ?? BLOB_URL)) {
      // The storage host's ETag (strong by default); HEAD and GET agree unless a test says otherwise.
      const etag = opts.etag === undefined ? ETAG : opts.etag;
      const headEtag = opts.headEtag === undefined ? etag : opts.headEtag;
      if ((init.method ?? "GET") === "HEAD") return new Response(null, { status: opts.headStatus ?? 200, headers: headEtag ? { etag: headEtag } : {} });
      return new Response(opts.blob ?? "CACHE-BYTES", { status: 200, headers: etag ? { etag } : {} });
    }
    if (url.includes("/twirp/")) return new Response('{"passthrough":true}', { status: 200 });
    return new Response("nope", { status: 404 });
  };
  return { fetch, calls };
}

function setup(over: Partial<Parameters<typeof createCacheMirror>[1]> = {}, gh = fakeGithub(), settings = SETTINGS) {
  const store = new MemoryBlobStore();
  const logs: string[] = [];
  let n = 0;
  const mirror = createCacheMirror(settings, {
    fetch: gh.fetch, store, publicBase: BASE, log: (l) => logs.push(l),
    randomId: () => (n++).toString(16).padStart(32, "0"), ...over,
  });
  return { mirror, store, logs, gh };
}

const lookupReq = (key: string, token = TOKEN) => new Request(`${BASE}${LOOKUP_PATH}`, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  body: JSON.stringify({ key, version: "v1" }),
});
const blobReq = (url: string) => new Request(url);

test("authorized lookup: bytes fetched once via the signed URL, then served from disk", async () => {
  const { mirror, store, gh } = setup();
  const r1 = await mirror.handle(lookupReq("deps-1"), "10.213.20.5");
  const j1 = await r1.json() as { signed_download_url: string };
  assert.match(j1.signed_download_url, /^http:\/\/cache\.mirror\.sdrr\.internal:8088\/sdrr-blob\/[0-9a-f]{32}$/);
  assert.equal(await (await mirror.handle(blobReq(j1.signed_download_url), "10.213.20.5")).text(), "CACHE-BYTES");
  assert.equal(downloads(gh), 1);
  // A second authorized lookup (another job) is served locally: no second download.
  const j2 = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.6")).json() as { signed_download_url: string };
  assert.equal(await (await mirror.handle(blobReq(j2.signed_download_url), "10.213.20.6")).text(), "CACHE-BYTES");
  assert.equal(downloads(gh), 1);
  assert.deepEqual([...store.items.keys()], ["acct1.blob.core.windows.net/cache/entry-abc"]);
});

test("GitHub says no: nothing is served, even though the bytes are on disk", async () => {
  const { mirror, store } = setup();
  await store.put(KEY, new TextEncoder().encode("CACHE-BYTES"), ETAG);
  const denied = await mirror.handle(lookupReq("deps-1", "stolen-or-other-repo-token"), "10.213.20.5");
  assert.equal(denied.status, 401);
  const miss = await (await mirror.handle(lookupReq("other-key"), "10.213.20.5")).json() as { ok: boolean; signed_download_url?: string };
  assert.equal(miss.ok, false);
  assert.equal(miss.signed_download_url, undefined);
  assert.equal(mirror.grantCount(), 0);
});

test("blob requests without a live grant from the same client are refused", async () => {
  const { mirror, store } = setup();
  await store.put(KEY, new TextEncoder().encode("CACHE-BYTES"), ETAG);
  // Guessed or malformed ids.
  assert.equal((await mirror.handle(blobReq(`${BASE}/sdrr-blob/${"0".repeat(32)}`), "10.213.20.5")).status, 403);
  // Path tricks: the URL parser folds this to /etc, which isn't served at all.
  const tricky = await mirror.handle(blobReq(`${BASE}/sdrr-blob/../../etc`), "10.213.20.5");
  assert.ok([403, 404].includes(tricky.status), String(tricky.status));
  assert.notEqual(await tricky.text(), "CACHE-BYTES");
  assert.equal((await mirror.handle(blobReq(`${BASE}/sdrr-blob/${"0".repeat(31)}g`), "10.213.20.5")).status, 403);
  // A real grant used from another job's address.
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  assert.equal((await mirror.handle(blobReq(j.signed_download_url), "10.213.20.9")).status, 403);
});

test("grants expire", async () => {
  let t = 1_000_000;
  const { mirror } = setup({ now: () => t });
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  t += 5 * 60 * 1000 + 1;
  assert.equal((await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).status, 403);
});

test("a download URL outside GitHub's storage domain is never fetched (C3, no SSRF)", async () => {
  for (const bad of ["http://acct1.blob.core.windows.net/x?sig=1", "https://192.168.1.1/x", "https://evil.example/x.blob.core.windows.net",
    "https://blob.core.windows.net/x", "https://user:pw@acct1.blob.core.windows.net/x", "https://acct1.blob.core.windows.net:8443/x"]) {
    const gh = fakeGithub({ downloadUrl: bad });
    const { mirror } = setup({}, gh);
    const r = await mirror.handle(lookupReq("deps-1"), "10.213.20.5");
    assert.equal(r.status, 502, bad);
    assert.equal(gh.calls.filter((c) => c.url === bad).length, 0, bad);
    assert.equal(mirror.grantCount(), 0);
  }
  assert.equal(objectKeyOf(BLOB_URL, ".blob.core.windows.net"), "acct1.blob.core.windows.net/cache/entry-abc");
});

test("tokens and signed URLs are never stored or logged (C8)", async () => {
  const { mirror, store, logs } = setup();
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5");
  const everything = JSON.stringify([...store.items.keys()]) + new TextDecoder().decode([...store.items.values()][0]) + logs.join("\n");
  assert.ok(!everything.includes(TOKEN), "token leaked");
  assert.ok(!everything.includes("SECRETSIG"), "signed URL leaked");
  // The job never sees the signed URL either: it gets the mirror's own URL.
  assert.ok(!j.signed_download_url.includes("SECRETSIG"));
});

test("the job's token is passed to GitHub for lookups, never sent to the storage host", async () => {
  const { mirror, gh } = setup();
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5");
  assert.equal(gh.calls.find((c) => c.url.endsWith(LOOKUP_PATH))!.auth, `Bearer ${TOKEN}`);
  assert.ok(gh.calls.filter((c) => c.url === BLOB_URL).every((c) => c.auth === null));
});

test("uploads and other cache calls pass through and are never stored", async () => {
  const { mirror, store, gh } = setup();
  const up = new Request(`${BASE}/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry`, {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: '{"key":"new"}',
  });
  assert.equal((await mirror.handle(up, "10.213.20.5")).status, 200);
  assert.equal(store.items.size, 0);
  assert.ok(gh.calls.some((c) => c.url.endsWith("/CreateCacheEntry") && c.auth === `Bearer ${TOKEN}`));
  // Anything that isn't the cache service is not proxied at all.
  assert.equal((await mirror.handle(new Request(`${BASE}/anything/else`), "10.213.20.5")).status, 404);
});

test("objects over the quota are served but not stored", async () => {
  const big = "B".repeat(2048);
  const { mirror, store } = setup({}, fakeGithub({ blob: big }), { ...SETTINGS, quotaBytes: 1024 });
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  assert.equal((await (await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).text()).length, 2048);
  assert.equal(store.items.size, 0);
});

test("disabled (the default): every request is refused and GitHub is never called", async () => {
  const gh = fakeGithub();
  const { mirror } = setup({}, gh, { ...SETTINGS, enabled: false });
  assert.equal((await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).status, 503);
  assert.equal(gh.calls.length, 0);
});

test("a stored copy is served only if the storage host still reports its ETag; otherwise it's downloaded again (C1 without trusting path reuse)", async () => {
  // Another entry once lived at this path with other bytes (say a PR job's): GitHub now
  // authorizes this request for the path, whose object has a new ETag.
  const gh = fakeGithub({ blob: "NEW-BYTES", etag: '"0x8DCNEW"' });
  const { mirror, store } = setup({}, gh);
  await store.put(KEY, new TextEncoder().encode("OLD-PR-BYTES"), ETAG);
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  assert.equal(await (await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).text(), "NEW-BYTES");
  assert.equal(downloads(gh), 1);
  assert.equal(new TextDecoder().decode(store.items.get(KEY)), "NEW-BYTES", "the stale copy was replaced");
  assert.equal(store.etags.get(KEY), '"0x8DCNEW"');
  // Positive control: an unchanged ETag is a local hit (a HEAD, no download).
  const j2 = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.6")).json() as { signed_download_url: string };
  assert.equal(await (await mirror.handle(blobReq(j2.signed_download_url), "10.213.20.6")).text(), "NEW-BYTES");
  assert.equal(downloads(gh), 1);
});

test("a revalidation that fails, or a weak or missing ETag, never serves the stored copy (negative cases)", async () => {
  for (const [name, opts] of [
    ["HEAD refused", { headStatus: 403 }],
    ["HEAD without ETag", { headEtag: null }],
    ["HEAD with a weak ETag", { headEtag: 'W/"0x8DCAFE0001"' }],
  ] as const) {
    const gh = fakeGithub({ ...opts, blob: "FRESH" });
    const { mirror, store } = setup({}, gh);
    await store.put(KEY, new TextEncoder().encode("STORED"), ETAG);
    const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
    assert.equal(await (await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).text(), "FRESH", name);
    assert.equal(downloads(gh), 1, name);
  }
  // A download without a strong ETag is served but never kept (it could never be revalidated).
  for (const etag of [null, 'W/"weak"', "unquoted"]) {
    const gh = fakeGithub({ etag });
    const { mirror, store } = setup({}, gh);
    const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
    assert.equal(await (await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).text(), "CACHE-BYTES");
    assert.equal(store.items.size, 0, String(etag));
  }
});

test("a signed URL naming a snapshot or version is never granted (the key couldn't tell them apart)", async () => {
  for (const q of ["snapshot=2026-01-01T00:00:00Z", "versionid=2026-01-01", "VersionId=1"]) {
    const url = `https://acct1.blob.core.windows.net/cache/entry-abc?${q}&${SAS}`;
    assert.equal(objectKeyOf(url, ".blob.core.windows.net"), null, q);
    const gh = fakeGithub({ downloadUrl: url });
    const { mirror } = setup({}, gh);
    assert.equal((await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).status, 502, q);
    assert.equal(mirror.grantCount(), 0);
  }
});

test("only POST reaches GitHub's cache service: a GET of the lookup path can't fetch a raw signed URL (negative case)", async () => {
  const { mirror, gh } = setup();
  const r = await mirror.handle(new Request(`${BASE}${LOOKUP_PATH}`, { headers: { authorization: `Bearer ${TOKEN}` } }), "10.213.20.5");
  assert.equal(r.status, 404);
  assert.equal(gh.calls.length, 0);
});

test("an oversized answer from GitHub's API is refused, not read into memory (negative case)", { timeout: 20_000 }, async () => {
  const huge = () => new Response(new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new Uint8Array(256 * 1024)); },
  }), { status: 200 });
  const store = new MemoryBlobStore();
  const mirror = createCacheMirror(SETTINGS, { fetch: async () => huge(), store, publicBase: BASE });
  assert.equal((await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).status, 502);
  const up = new Request(`${BASE}/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry`, { method: "POST", body: "{}" });
  assert.equal((await mirror.handle(up, "10.213.20.5")).status, 502);
  // Positive control: a declared-small answer passes.
  const ok = createCacheMirror(SETTINGS, { fetch: async () => new Response('{"ok":false}'), store, publicBase: BASE });
  assert.equal((await ok.handle(lookupReq("deps-1"), "10.213.20.5")).status, 200);
});

test("logs never name the storage object (its path can carry the repo's cache keys, C8)", async () => {
  const { mirror, logs } = setup();
  const j = await (await mirror.handle(lookupReq("deps-1"), "10.213.20.5")).json() as { signed_download_url: string };
  await (await mirror.handle(blobReq(j.signed_download_url), "10.213.20.5")).text();
  assert.ok(logs.length >= 2, "it logs what it did");
  assert.ok(!logs.join("\n").includes("entry-abc") && !logs.join("\n").includes("acct1"), logs.join("\n"));
});
