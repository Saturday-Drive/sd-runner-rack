/**
 * The GitHub cache mirror's process: what images/mirrors/cache-mirror.Dockerfile
 * runs (docs/CACHING.md layer 4). It wraps the decision logic in
 * cache-mirror.ts (what may be served: only bytes GitHub authorized for that
 * request, C1/C5) with the three things a real process needs, each fail closed:
 *
 *   - Its config (cache-mirror.json, written by configs.ts and mounted
 *     read-only) is checked field by field; anything unexpected and it
 *     refuses to start (exit 1). The two GitHub hosts must be exactly the
 *     fixed ones (C3): a changed config can't point it anywhere else.
 *   - It listens on its own sdrr-svc address only (never 0.0.0.0), and
 *     answers only clients inside the job subnet (sdrr0). The isolation rules
 *     already enforce both (C6); this is the second layer.
 *   - Every upstream request is checked again just before it's sent: https,
 *     port 443, the results host or a host under the storage suffix, no
 *     credentials in the URL, and redirects are never followed (C3: a 30x
 *     can't send it to a LAN or arbitrary host).
 *
 * Objects go to the data volume (DiskBlobStore): one file per storage object,
 * named by the SHA-256 of its key, holding the ETag it came with, written to
 * a temp file and renamed only when complete, so a half-written object is
 * never served; the total is capped at the catalog's quota. Request bodies are
 * capped (1 MiB: lookups and the other cache calls are small JSON; uploads go
 * from the job straight to the storage host's signed URL, never through
 * here). Logs carry no token, signed URL, grant id or request header (C8).
 *
 * Node only (node:http, node:fs). Shipped in the image with cache-mirror.ts
 * and network.ts and nothing else: keep its imports to those two.
 *
 * Usage: node cache-mirror-server.ts /etc/sdrr/cache-mirror.json
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  GITHUB_BLOB_SUFFIX, GITHUB_RESULTS_HOST, createCacheMirror,
  type BlobStore, type BlobWriter, type CacheMirrorDeps, type StoredBlob,
} from "./cache-mirror.ts";
import type { CacheMirrorSettings } from "./configs.ts";
import { MIRROR_DOMAIN, inSubnet, ipToInt, parseCidr } from "./network.ts";

/** Largest request body accepted from a job (lookups and cache calls are small JSON). */
export const MAX_REQUEST_BYTES = 1024 * 1024;
/** Lookups and other cache calls to GitHub: give up after this. */
const API_TIMEOUT_MS = 30_000;
/** A whole object download (up to the per-object cap): give up after this. */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

const KEYS = ["enabled", "resultsHost", "blobSuffix", "dataPath", "quotaBytes", "listenHost", "port", "jobSubnet", "publicBase"] as const;
const PRIVATE_V4 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;

const isPrivate = (ip: string) => PRIVATE_V4.some((c) => inSubnet(ip, c));

/**
 * Every problem with a parsed config ([] = usable). Only exactly what
 * configs.ts cacheMirrorSettings writes passes: fail closed on anything else.
 */
export function cacheMirrorSettingsProblems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["config must be a JSON object"];
  const c = raw as Record<string, unknown>;
  const p: string[] = [];
  const extra = Object.keys(c).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (extra.length) p.push(`unknown field(s): ${extra.join(", ")}`);
  for (const k of KEYS) if (!(k in c)) p.push(`missing field: ${k}`);
  if (p.length) return p;
  if (typeof c.enabled !== "boolean") p.push("enabled must be true or false");
  // C3: the upstreams are fixed in code, not chosen by the config.
  if (c.resultsHost !== GITHUB_RESULTS_HOST) p.push(`resultsHost must be ${GITHUB_RESULTS_HOST}`);
  if (c.blobSuffix !== GITHUB_BLOB_SUFFIX) p.push(`blobSuffix must be ${GITHUB_BLOB_SUFFIX}`);
  if (typeof c.dataPath !== "string" || !SAFE_PATH.test(c.dataPath) || c.dataPath.split("/").includes("..") || c.dataPath === "/") {
    p.push("dataPath must be an absolute plain path below /");
  }
  if (typeof c.quotaBytes !== "number" || !Number.isSafeInteger(c.quotaBytes) || c.quotaBytes <= 0) p.push("quotaBytes must be a positive integer");
  if (typeof c.port !== "number" || !Number.isInteger(c.port) || c.port < 1024 || c.port > 65535) p.push("port must be an integer from 1024 to 65535");
  let host: string | null = null;
  try {
    if (typeof c.listenHost !== "string") throw new Error();
    ipToInt(c.listenHost);
    host = c.listenHost;
  } catch { p.push("listenHost must be an IPv4 address"); }
  // Its own sdrr-svc address: never every interface, loopback or a public address.
  if (host !== null && !isPrivate(host)) p.push(`listenHost ${host} must be the mirror's private sdrr-svc address (not 0.0.0.0, loopback or public)`);
  try {
    if (typeof c.jobSubnet !== "string") throw new Error();
    const [net, prefix] = parseCidr(c.jobSubnet);
    const first = [net >>> 24, (net >>> 16) & 255, (net >>> 8) & 255, net & 255].join(".");
    if (prefix < 16 || !isPrivate(first)) p.push(`jobSubnet ${c.jobSubnet} must be a private /16 or smaller (sdrr0)`);
    else if (host !== null && inSubnet(host, c.jobSubnet)) p.push(`listenHost ${host} is inside jobSubnet ${c.jobSubnet}: the mirror lives on sdrr-svc`);
  } catch { p.push("jobSubnet must be a CIDR (a.b.c.d/n)"); }
  if (typeof c.port === "number" && c.publicBase !== `http://cache.${MIRROR_DOMAIN}:${c.port}`) p.push(`publicBase must be http://cache.${MIRROR_DOMAIN}:${c.port}`);
  return p;
}

/** Parse and check the config file's text; throws with every problem. */
export function parseCacheMirrorSettings(text: string): CacheMirrorSettings {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new Error("cache mirror config: invalid JSON"); }
  const p = cacheMirrorSettingsProblems(raw);
  if (p.length) throw new Error(`cache mirror config refused: ${p.join("; ")}`);
  return raw as CacheMirrorSettings;
}

/** Why an upstream URL may not be fetched, or null if it may (C3). */
export function upstreamProblem(url: string, s: Pick<CacheMirrorSettings, "resultsHost" | "blobSuffix">): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "not a URL"; }
  if (u.protocol !== "https:") return "not https";
  if (u.username || u.password) return "credentials in the URL";
  if (u.port !== "" && u.port !== "443") return "not port 443";
  const h = u.hostname;
  const storage = h.endsWith(s.blobSuffix) && h.length > s.blobSuffix.length && !h.slice(0, -s.blobSuffix.length).includes("..");
  if (h !== s.resultsHost && !storage) return "not GitHub's results host or storage domain";
  return null;
}

/**
 * fetch with the C3 check in front, redirects never followed, and a
 * timeout. A refused URL throws before anything is sent.
 */
export function guardedFetch(s: Pick<CacheMirrorSettings, "resultsHost" | "blobSuffix">, base: typeof fetch = fetch): CacheMirrorDeps["fetch"] {
  return async (url, init = {}) => {
    const why = upstreamProblem(url, s);
    if (why) throw new Error(`upstream refused (${why})`);
    const timeout = new URL(url).hostname === s.resultsHost ? API_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS;
    return base(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  };
}

/**
 * Objects on the data volume: <dataPath>/objects/<sha256 of the key>, mode
 * 0600, written via <dataPath>/tmp and renamed when complete. Never a path
 * built from the key itself, so no key can name a file outside objects/.
 *
 * Each file is one JSON header line ({"etag", "size"}) and then the bytes,
 * so the ETag and the bytes it vouches for arrive together in one rename.
 * A file whose header doesn't match its length is ignored (never served).
 *
 * `totalBytes` caps everything stored (the catalog's quota): once full,
 * nothing more is kept (still served). There's no eviction yet; `sdrr cache
 * purge` empties it.
 */
export class DiskBlobStore implements BlobStore {
  readonly objects: string;
  readonly tmp: string;
  private readonly log: (l: string) => void;
  private readonly totalBytes: number;
  /** Bytes in objects/ (committed) and in temp files being written. */
  private used = 0;
  private inFlight = 0;
  constructor(dataPath: string, totalBytes: number, log: (l: string) => void = () => {}) {
    this.objects = join(dataPath, "objects");
    this.tmp = join(dataPath, "tmp");
    this.totalBytes = totalBytes;
    this.log = log;
  }

  /** Create the directories, drop temp files a crash left behind, and count what's stored. */
  async init(): Promise<void> {
    await mkdir(this.objects, { recursive: true, mode: 0o700 });
    await mkdir(this.tmp, { recursive: true, mode: 0o700 });
    for (const f of await readdir(this.tmp)) await rm(join(this.tmp, f), { force: true, recursive: true });
    this.used = 0;
    for (const f of await readdir(this.objects)) {
      try { this.used += (await stat(join(this.objects, f))).size; } catch { /* gone meanwhile */ }
    }
  }

  /** Bytes stored now (for tests and the log). */
  usedBytes(): number { return this.used; }

  private file(key: string): string {
    return join(this.objects, createHash("sha256").update(key).digest("hex"));
  }

  async get(key: string): Promise<StoredBlob | null> {
    const f = this.file(key);
    let fh: FileHandle | null = null;
    try {
      fh = await open(f, "r");
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const head = Buffer.alloc(Math.min(HEADER_MAX, st.size));
      await fh.read(head, 0, head.length, 0);
      const nl = head.indexOf(0x0a);
      if (nl < 0) return null;
      const meta = JSON.parse(head.subarray(0, nl).toString("utf8")) as { etag?: unknown; size?: unknown };
      const start = nl + 1;
      if (typeof meta.etag !== "string" || !meta.etag || typeof meta.size !== "number" || meta.size !== st.size - start) return null;
      const size = meta.size;
      return { size, etag: meta.etag, open: () => Readable.toWeb(createReadStream(f, { start })) as ReadableStream<Uint8Array> };
    } catch { return null; } finally { await fh?.close().catch(() => {}); }
  }

  async begin(key: string, maxBytes: number, etag: string): Promise<BlobWriter> {
    const tmp = join(this.tmp, randomBytes(16).toString("hex"));
    let fh: FileHandle | null = null;
    let size = 0;
    let dead = false;
    const drop = async () => {
      if (!dead) this.inFlight -= size;
      dead = true;
      const h = fh;
      fh = null;
      await h?.close().catch(() => {});
      await rm(tmp, { force: true }).catch(() => {});
    };
    try { fh = await open(tmp, "wx", 0o600); } catch { dead = true; this.log("store: can't create a temp file, not storing"); }
    // The header's size is written last-known at commit; reserve its place now.
    const header = (n: number) => Buffer.from(`${JSON.stringify({ etag, size: n })}\n`);
    let headerLen = 0;
    return {
      write: async (chunk) => {
        if (dead || !fh) return;
        size += chunk.byteLength;
        this.inFlight += chunk.byteLength;
        if (size > maxBytes || this.used + this.inFlight > this.totalBytes) {
          if (this.used + this.inFlight > this.totalBytes) this.log("store: the cache mirror's disk cap is reached, not storing");
          await drop();
          return;
        }
        try {
          if (headerLen === 0) {
            // Fixed-width size field, so the header doesn't move when the real size is known.
            const h = header(Number.MAX_SAFE_INTEGER);
            headerLen = h.length;
            await fh.write(Buffer.alloc(headerLen, 0x20), 0, headerLen, 0);
          }
          await fh.write(chunk, 0, chunk.byteLength, headerLen + size - chunk.byteLength);
        } catch { this.log("store: write failed, not storing"); await drop(); }
      },
      commit: async () => {
        if (dead || !fh) return;
        try {
          if (headerLen === 0) { await drop(); return; } // an empty object isn't worth a file
          const h = header(size);
          // Pad the JSON to the reserved width with spaces before the newline (still one valid JSON line).
          const padded = Buffer.concat([h.subarray(0, h.length - 1), Buffer.alloc(headerLen - h.length, 0x20), Buffer.from("\n")]);
          await fh.write(padded, 0, padded.length, 0);
          await fh.datasync();
          await fh.close();
          fh = null;
          const dest = this.file(key);
          let replaced = 0;
          try { replaced = (await stat(dest)).size; } catch { /* new object */ }
          await rename(tmp, dest);
          this.inFlight -= size;
          this.used += headerLen + size - replaced;
          dead = true;
        } catch { this.log("store: commit failed, not storing"); await drop(); }
      },
      abort: drop,
    };
  }
}

/** Room for the JSON header line (an ETag is at most 202 characters here). */
const HEADER_MAX = 512;

/** The client's IPv4 address, or null (IPv6 and anything odd are refused). */
function clientIp(req: IncomingMessage): string | null {
  const a = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  try { ipToInt(a); return a; } catch { return null; }
}

function send(res: ServerResponse, status: number, text: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

/** Read the body, at most MAX_REQUEST_BYTES; null when it's larger. */
async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (!Number.isFinite(declared) || declared > MAX_REQUEST_BYTES) return null;
  const parts: Buffer[] = [];
  let n = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    n += chunk.byteLength;
    if (n > MAX_REQUEST_BYTES) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

export interface ServerDeps {
  fetch: CacheMirrorDeps["fetch"];
  store: BlobStore;
  log: (line: string) => void;
  now?: () => number;
  randomId?: () => string;
}

/** The HTTP server (not yet listening). */
export function createCacheMirrorServer(s: CacheMirrorSettings, deps: ServerDeps): Server {
  const mirror = createCacheMirror(s, { fetch: deps.fetch, store: deps.store, log: deps.log, now: deps.now, randomId: deps.randomId, publicBase: s.publicBase });
  const server = createServer(async (req, res) => {
    try {
      const client = clientIp(req);
      // Only rack jobs (C6). Nothing about the request is logged (C8).
      if (!client || !inSubnet(client, s.jobSubnet)) return send(res, 403, "not a rack job");
      if (!req.url || !req.url.startsWith("/")) return send(res, 400, "bad request");
      const method = req.method ?? "GET";
      let body: Buffer | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const b = await readBody(req);
        if (b === null) return send(res, 413, "request too large");
        body = b;
      }
      const headers = new Headers();
      for (const k of ["authorization", "content-type", "accept", "user-agent"]) {
        const v = req.headers[k];
        if (typeof v === "string") headers.set(k, v);
      }
      const request = new Request(new URL(req.url, s.publicBase), { method, headers, body });
      const response = await mirror.handle(request, client);
      const out: Record<string, string> = { "content-type": response.headers.get("content-type") ?? "application/octet-stream" };
      const len = response.headers.get("content-length");
      if (len !== null) out["content-length"] = len;
      res.writeHead(response.status, out);
      if (!response.body || method === "HEAD") { await response.body?.cancel(); res.end(); return; }
      const stream = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
      // The job hung up: stop reading upstream (the store discards the partial object).
      res.on("close", () => { if (!res.writableFinished) stream.destroy(); });
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    } catch (e) {
      // Only the error's class: a message could carry a URL (C8).
      deps.log(`request failed: ${(e as Error)?.name ?? "error"}`);
      send(res, 502, "upstream failed");
    }
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 30_000;
  return server;
}

/** Start from a config file: refuse a bad config, prepare the store, listen on listenHost only. */
export async function main(argv: string[], log: (l: string) => void = (l) => process.stdout.write(`${l}\n`)): Promise<Server> {
  const [configPath, ...rest] = argv;
  if (!configPath || rest.length) throw new Error("usage: cache-mirror-server.ts <config.json>");
  const s = parseCacheMirrorSettings(readFileSync(configPath, "utf8"));
  const store = new DiskBlobStore(s.dataPath, s.quotaBytes, log);
  await store.init();
  const server = createCacheMirrorServer(s, { fetch: guardedFetch(s), store, log });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: s.listenHost, port: s.port, exclusive: true }, () => resolve());
  });
  log(`cache mirror listening on ${s.listenHost}:${s.port} (${s.enabled ? "enabled" : "disabled: every request answers 503"})`);
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((e: Error) => {
    process.stderr.write(`cache mirror: ${e.message}\n`);
    process.exit(1);
  });
}
