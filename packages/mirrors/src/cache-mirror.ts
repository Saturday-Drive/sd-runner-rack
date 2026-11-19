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
 *      client. The bytes come from local disk if this exact storage object
 *      (keyed by the signed URL's host and path, without its query) is already
 *      stored; otherwise they're fetched once through the signed URL, stored,
 *      and served.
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

import { type CacheMirrorSettings } from "./configs.ts";

/** Where cached objects go. Keys are storage object identities, never URLs with credentials. */
/** Bytes backed by a plain ArrayBuffer (what a Response body accepts). */
export type Bytes = Uint8Array<ArrayBuffer>;

export interface BlobStore {
  get(objectKey: string): Promise<Bytes | null>;
  put(objectKey: string, bytes: Bytes): Promise<void>;
}

export class MemoryBlobStore implements BlobStore {
  readonly items = new Map<string, Bytes>();
  async get(k: string) { return this.items.get(k) ?? null; }
  async put(k: string, b: Bytes) { this.items.set(k, b); }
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
const MAX_GRANTS = 4096;

/** Storage identity of a signed URL: host + path, no query (the SAS signature lives in the query). */
export function objectKeyOf(signedUrl: string, blobSuffix: string): string | null {
  let u: URL;
  try { u = new URL(signedUrl); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (!u.hostname.endsWith(blobSuffix) || u.hostname === blobSuffix.slice(1)) return null;
  if (u.username || u.password || (u.port && u.port !== "443")) return null;
  return `${u.hostname}${u.pathname}`;
}

function defaultRandomId(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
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
    const text = await upstream.text();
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
    log(`lookup: granted ${objectKey}`);
    const rewritten = { ...parsed, signed_download_url: `${deps.publicBase}${BLOB_PREFIX}${id}` };
    return new Response(JSON.stringify(rewritten), { status: 200, headers: { "content-type": "application/json" } });
  }

  async function blob(id: string, client: string): Promise<Response> {
    sweep();
    const g = grants.get(id);
    // No live grant for this client: nothing is served, whatever is on disk.
    if (!g || g.client !== client) return new Response("not authorized", { status: 403 });
    const local = await deps.store.get(g.objectKey);
    if (local) {
      log(`blob: local hit ${g.objectKey}`);
      return new Response(local, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    const upstream = await deps.fetch(g.signedUrl, { method: "GET" });
    if (!upstream.ok) return new Response("upstream download failed", { status: 502 });
    const bytes = new Uint8Array(await upstream.arrayBuffer());
    if (bytes.byteLength <= settings.quotaBytes) await deps.store.put(g.objectKey, bytes);
    log(`blob: fetched ${g.objectKey} (${bytes.byteLength} bytes)`);
    return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
  }

  /** Everything else (uploads, finalize, other methods): straight to GitHub, never stored. */
  async function passthrough(req: Request, path: string): Promise<Response> {
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    const upstream = await deps.fetch(`${github}${path}`, { method: req.method, headers: forwardHeaders(req.headers), body });
    return new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" } });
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
    if (!path.startsWith("/twirp/github.actions.results.api.v1.CacheService/")) return new Response("not found", { status: 404 });
    return passthrough(req, path);
  }

  return { handle, grantCount: () => grants.size };
}
