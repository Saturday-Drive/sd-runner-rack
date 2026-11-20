/**
 * The GitHub cache mirror (docs/CACHING.md layer 4). OFF by default: how the
 * runner's cache calls get routed here is the open CACHING.md spike (🔶). This
 * is the part that decides what may be served, so it's built and tested now.
 *
 * The one rule (C1, C5): a job only ever receives bytes that GitHub
 * authorized for THAT job's token in THAT request.
 *
 *   1. Lookup. The job's lookup request is forwarded to GitHub unchanged,
 *      with the job's own token. GitHub decides (branch scoping, no cross-repo
 *      reads). Nothing is served from local disk at this step.
 *   2. Grant. Only if GitHub answers with a signed download URL does the
 *      mirror create a grant: a random, unguessable id, bound to the
 *      requesting client address, valid a few minutes, held in memory only.
 *      The job gets back a URL to this mirror carrying that id.
 *   3. Download. A blob request is served only with a live grant from the same
 *      client. The bytes come from local disk only if this exact storage
 *      object (keyed by the signed URL's host and path, without its query) is
 *      already stored AND a HEAD through the grant's signed URL returns the
 *      same ETag it had when it was stored: so C1 doesn't rest on GitHub never
 *      reusing a storage path for other bytes. Otherwise the bytes are fetched
 *      through the signed URL and served, and stored if they came with a
 *      strong ETag (without one they could never be revalidated, so they
 *      aren't kept).
 *   4. Uploads and everything else go straight to GitHub and are never
 *      stored. A new entry reaches local disk only later, through step 3,
 *      after GitHub authorizes some job to read it.
 *
 * Tokens (C8): the job's Authorization header is passed through to GitHub and
 * never stored or logged. The signed URL (itself a short-lived credential)
 * lives only in the in-memory grant; the store only ever sees the object key.
 * Signed URLs are fetched only if they're https and on the storage domain
 * GitHub uses (C3): a forged lookup answer can't make the mirror fetch an
 * arbitrary or LAN URL.
 */

// Type-only (erased): the mirror image (images/mirrors/cache-mirror.Dockerfile)
// ships this file without configs.ts and its @sdrr/shared import.
import type { CacheMirrorSettings } from "./configs.ts";

/** The only host lookups go to, and the suffix of the signed storage URLs it hands out (C3). */
export const GITHUB_RESULTS_HOST = "results-receiver.actions.githubusercontent.com";
export const GITHUB_BLOB_SUFFIX = ".blob.core.windows.net";

/** Bytes backed by a plain ArrayBuffer (what a Response body accepts). */
export type Bytes = Uint8Array<ArrayBuffer>;

/**
 * A stored object: its size, the storage host's ETag when it was fetched, and
 * a way to read its bytes (opened only once the ETag is revalidated).
 */
export interface StoredBlob { size: number; etag: string; open(): Bytes | ReadableStream<Uint8Array> }

/**
 * One object being written. `write` never throws: an over-size object or a
 * failing disk just stops storing (the job is still served). Nothing is
 * visible to `get` until `commit`; `abort` leaves nothing behind.
 */
export interface BlobWriter {
  write(chunk: Uint8Array): Promise<void>;
  commit(): Promise<void>;
  abort(): Promise<void>;
}

/** Where cached objects go. Keys are storage object identities, never URLs with credentials. */
export interface BlobStore {
  get(objectKey: string): Promise<StoredBlob | null>;
  /** Start writing objectKey with its ETag, at most maxBytes (more: nothing is stored). */
  begin(objectKey: string, maxBytes: number, etag: string): Promise<BlobWriter>;
}

/** The in-memory store the unit tests use. */
export class MemoryBlobStore implements BlobStore {
  readonly items = new Map<string, Bytes>();
  readonly etags = new Map<string, string>();
  async get(k: string): Promise<StoredBlob | null> {
    const b = this.items.get(k);
    return b ? { size: b.byteLength, etag: this.etags.get(k) ?? "", open: () => b } : null;
  }
  async put(k: string, b: Bytes, etag = "") { this.items.set(k, b); this.etags.set(k, etag); }
  async begin(k: string, maxBytes: number, etag: string): Promise<BlobWriter> {
    let parts: Uint8Array[] | null = [];
    let size = 0;
    return {
      write: async (c) => {
        if (!parts) return;
        size += c.byteLength;
        if (size > maxBytes) { parts = null; return; }
        parts.push(c.slice());
      },
      commit: async () => {
        if (!parts) return;
        const all = new Uint8Array(size);
        let at = 0;
        for (const p of parts) { all.set(p, at); at += p.byteLength; }
        this.items.set(k, all);
        this.etags.set(k, etag);
        parts = null;
      },
      abort: async () => { parts = null; },
    };
  }
}

export interface CacheMirrorDeps {
  /** fetch, injected (tests use a fake GitHub). */
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  store: BlobStore;
  /** 128-bit random id, hex. */
  randomId?: () => string;
  now?: () => number;
  /** Log lines: never receive tokens or signed URLs (tests check). */
  log?: (line: string) => void;
  /** The mirror's own base URL as jobs reach it. */
  publicBase: string;
}

interface Grant { objectKey: string; signedUrl: string; client: string; expiresAt: number }

/** GitHub's cache service (v2, Twirp). Only this lookup method creates grants. */
export const LOOKUP_PATH = "/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL";
const BLOB_PREFIX = "/sdrr-blob/";
const GRANT_TTL_MS = 5 * 60 * 1000;
/** Largest answer read from GitHub's cache API (lookups and the other calls are small JSON). */
export const MAX_API_ANSWER_BYTES = 1024 * 1024;
const MAX_GRANTS = 4096;

/** Storage identity of a signed URL: host + path, no query (the SAS signature lives in the query). */
export function objectKeyOf(signedUrl: string, blobSuffix: string): string | null {
  let u: URL;
  try { u = new URL(signedUrl); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (!u.hostname.endsWith(blobSuffix) || u.hostname === blobSuffix.slice(1)) return null;
  if (u.username || u.password || (u.port && u.port !== "443")) return null;
  // A snapshot or version selects other bytes at the same path: the key
  // (host + path) couldn't tell them apart, so such a URL is never granted.
  for (const k of u.searchParams.keys()) if (/^(snapshot|versionid)$/i.test(k)) return null;
  return `${u.hostname}${u.pathname}`;
}

function defaultRandomId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A strong ETag the storage host sent, or null (none, or a weak W/ one: it can't prove the same bytes). */
export function strongEtag(r: Response): string | null {
  const v = r.headers.get("etag");
  return v !== null && /^"[\x21\x23-\x7e]{1,200}"$/.test(v) ? v : null;
}

/** An answer's body, or null if it's over `max` bytes (declared or actually sent). */
async function readCapped(r: Response, max: number): Promise<Bytes | null> {
  const declared = declaredLength(r);
  if (declared !== null && declared > max) { await r.body?.cancel().catch(() => {}); return null; }
  if (!r.body) return new Uint8Array(0);
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { await reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const part of parts) { all.set(part, at); at += part.byteLength; }
  return all;
}

/** The storage host's content-length, if it sent a plain one. */
function declaredLength(r: Response): number | null {
  const v = r.headers.get("content-length");
  return v !== null && /^\d{1,15}$/.test(v) ? Number(v) : null;
}

/** The download's headers for the job: only its type and declared length. */
function downloadHeaders(upstream: Response): Headers {
  const h = new Headers({ "content-type": "application/octet-stream" });
  const len = declaredLength(upstream);
  if (len !== null) h.set("content-length", String(len));
  return h;
}

/** Headers forwarded to GitHub: the job's token and content negotiation, nothing hop-by-hop. */
function forwardHeaders(h: Headers): Headers {
  const out = new Headers();
  for (const k of ["authorization", "content-type", "accept", "user-agent"]) {
    const v = h.get(k);
    if (v !== null) out.set(k, v);
  }
  return out;
}

/** A writer that keeps nothing (an object that can't be revalidated). */
const NO_STORE: BlobWriter = { write: async () => {}, commit: async () => {}, abort: async () => {} };

export function createCacheMirror(settings: CacheMirrorSettings, deps: CacheMirrorDeps) {
  const grants = new Map<string, Grant>();
  const now = deps.now ?? Date.now;
  const randomId = deps.randomId ?? defaultRandomId;
  const log = deps.log ?? (() => {});
  const github = `https://${settings.resultsHost}`;

  function sweep() {
    const t = now();
    for (const [id, g] of grants) if (g.expiresAt <= t) grants.delete(id);
    // Hard cap: drop the oldest if a client floods lookups.
    while (grants.size > MAX_GRANTS) grants.delete(grants.keys().next().value as string);
  }

  async function lookup(req: Request, client: string): Promise<Response> {
    const body = await req.arrayBuffer();
    const upstream = await deps.fetch(`${github}${LOOKUP_PATH}`, { method: "POST", headers: forwardHeaders(req.headers), body });
    const raw = await readCapped(upstream, MAX_API_ANSWER_BYTES);
    if (raw === null) return new Response("upstream answer too large", { status: 502 });
    const text = new TextDecoder().decode(raw);
    if (!upstream.ok) {
      log(`lookup: GitHub answered ${upstream.status}`);
      return new Response(text, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" } });
    }
    let parsed: { ok?: boolean; signed_download_url?: string; matched_key?: string };
    try { parsed = JSON.parse(text); } catch { return new Response("bad upstream answer", { status: 502 }); }
    if (!parsed.ok || !parsed.signed_download_url) return new Response(text, { status: 200, headers: { "content-type": "application/json" } });
    const objectKey = objectKeyOf(parsed.signed_download_url, settings.blobSuffix);
    if (!objectKey) {
      log("lookup: refused a download URL outside the storage domain");
      return new Response("refused: download URL outside GitHub's storage domain", { status: 502 });
    }
    sweep();
    const id = randomId();
    grants.set(id, { objectKey, signedUrl: parsed.signed_download_url, client, expiresAt: now() + GRANT_TTL_MS });
    // Storage paths can name the repo's cache entries: never logged (C8).
    log("lookup: granted");
    const rewritten = { ...parsed, signed_download_url: `${deps.publicBase}${BLOB_PREFIX}${id}` };
    return new Response(JSON.stringify(rewritten), { status: 200, headers: { "content-type": "application/json" } });
  }

  async function blob(id: string, client: string): Promise<Response> {
    sweep();
    const g = grants.get(id);
    // No live grant for this client: nothing is served, whatever is on disk.
    if (!g || g.client !== client) return new Response("not authorized", { status: 403 });
    const local = await deps.store.get(g.objectKey);
    if (local && await stillTheSame(g.signedUrl, local.etag)) {
      log(`blob: local hit (${local.size} bytes)`);
      return new Response(local.open(), { status: 200, headers: { "content-type": "application/octet-stream", "content-length": String(local.size) } });
    }
    if (local) log("blob: the stored copy's ETag doesn't match (or couldn't be checked): downloading again");
    const upstream = await deps.fetch(g.signedUrl, { method: "GET" });
    // Only a plain, whole 200 is stored (a 206 partial or a redirect isn't the object).
    if (upstream.status !== 200 || !upstream.body) {
      await upstream.body?.cancel().catch(() => {});
      return new Response("upstream download failed", { status: 502 });
    }
    return new Response(storeWhileServing(g.objectKey, upstream), { status: 200, headers: downloadHeaders(upstream) });
  }

  /**
   * Does the storage object behind this signed URL still carry the ETag the
   * stored copy had? A HEAD through the grant's own signed URL (so GitHub's
   * authorization for this request covers it too). Anything but a 200 with
   * the identical strong ETag: no (fail closed: download instead).
   */
  async function stillTheSame(signedUrl: string, etag: string): Promise<boolean> {
    if (!etag) return false;
    try {
      const head = await deps.fetch(signedUrl, { method: "HEAD" });
      await head.body?.cancel().catch(() => {});
      return head.status === 200 && strongEtag(head) === etag;
    } catch { return false; }
  }

  /**
   * Streams the download to the job and to the store at once, one chunk at a
   * time at the job's pace (pull-based, nothing buffered beyond a chunk), so
   * memory stays flat whatever the object's size. The object is committed
   * only if the whole body arrived and, when the storage host sent a
   * content-length, matched it: a cut-off download never becomes a local hit.
   */
  function storeWhileServing(objectKey: string, upstream: Response): ReadableStream<Uint8Array> {
    const expected = declaredLength(upstream);
    const etag = strongEtag(upstream);
    const reader = upstream.body!.getReader();
    let writer: BlobWriter | null = null;
    let size = 0;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        try {
          // Without a strong ETag the copy could never be revalidated: serve, don't keep.
          writer ??= etag ? await deps.store.begin(objectKey, settings.quotaBytes, etag) : NO_STORE;
          const { done, value } = await reader.read();
          if (done) {
            if (expected === null || expected === size) {
              await writer.commit();
              log(`blob: fetched (${size} bytes${etag ? "" : ", no ETag: not stored"})`);
            } else {
              await writer.abort();
              log(`blob: ended at ${size} of ${expected} bytes, not stored`);
            }
            c.close();
            return;
          }
          size += value.byteLength;
          await writer.write(value);
          c.enqueue(value);
        } catch {
          await writer?.abort();
          log("blob: download failed, not stored");
          c.error(new Error("upstream download failed"));
        }
      },
      // The job went away mid-download: nothing is stored.
      async cancel() {
        await writer?.abort();
        await reader.cancel().catch(() => {});
      },
    }, { highWaterMark: 0 });
  }

  /**
   * The other cache calls (create, finalize, ...): POST only, as the Twirp
   * service is; straight to GitHub, never stored. (A GET of the lookup path
   * would otherwise return GitHub's raw signed URL, bypassing the grant.)
   */
  async function passthrough(req: Request, path: string): Promise<Response> {
    const upstream = await deps.fetch(`${github}${path}`, { method: "POST", headers: forwardHeaders(req.headers), body: await req.arrayBuffer() });
    const raw = await readCapped(upstream, MAX_API_ANSWER_BYTES);
    if (raw === null) return new Response("upstream answer too large", { status: 502 });
    return new Response(raw, { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" } });
  }

  async function handle(req: Request, client: string): Promise<Response> {
    if (!settings.enabled) return new Response("cache mirror disabled", { status: 503 });
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === LOOKUP_PATH) return lookup(req, client);
    if (req.method === "GET" && path.startsWith(BLOB_PREFIX)) {
      const id = path.slice(BLOB_PREFIX.length);
      if (!/^[0-9a-f]{32}$/.test(id)) return new Response("not authorized", { status: 403 });
      return blob(id, client);
    }
    if (req.method !== "POST" || !path.startsWith("/twirp/github.actions.results.api.v1.CacheService/")) return new Response("not found", { status: 404 });
    return passthrough(req, path);
  }

  return { handle, grantCount: () => grants.size };
}
