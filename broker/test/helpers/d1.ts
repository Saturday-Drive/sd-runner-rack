/**
 * A D1-shaped database over node:sqlite, so the tests run the broker's real
 * SQL and the real migration file (D1 is SQLite). Implements exactly the
 * slice of D1 the broker uses (src/env.ts): prepare/bind/first/all/run/batch.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Result } from "../../src/env.ts";

const MIGRATIONS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

type Param = string | number | null;

class Stmt implements D1PreparedStatement {
  private readonly db: SqliteD1;
  private readonly sql: string;
  private readonly params: Param[];
  constructor(db: SqliteD1, sql: string, params: Param[] = []) { this.db = db; this.sql = sql; this.params = params; }

  bind(...values: Param[]): D1PreparedStatement {
    for (const v of values) {
      // D1 rejects undefined; booleans are coerced by D1 but not by node:sqlite.
      // The broker binds neither: fail loudly if it ever does.
      if (v === undefined || typeof v === "boolean") throw new TypeError(`bad bind value: ${String(v)}`);
    }
    return new Stmt(this.db, this.sql, values);
  }
  private st(): StatementSync { return this.db.raw.prepare(this.sql); }
  async first<T>(): Promise<T | null> { return (this.st().get(...this.params) as T | undefined) ?? null; }
  async all<T>(): Promise<D1Result<T>> {
    return { results: this.st().all(...this.params) as T[], success: true, meta: { changes: 0, last_row_id: 0 } };
  }
  async run(): Promise<D1Result> {
    const r = this.st().run(...this.params);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export class SqliteD1 implements D1Database {
  readonly raw: DatabaseSync;
  constructor() {
    this.raw = new DatabaseSync(":memory:");
    for (const f of readdirSync(MIGRATIONS).filter((x) => x.endsWith(".sql")).sort()) {
      this.raw.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
    }
  }
  prepare(sql: string): D1PreparedStatement { return new Stmt(this, sql); }
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.raw.exec("BEGIN");
    try {
      const out: D1Result[] = [];
      for (const s of statements) out.push(await s.run());
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }
}

/** A Map-backed R2 bucket. */
export class MemoryR2 {
  readonly objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
  /** Keys starting with one of these prefixes fail to write (R2 outage in tests). */
  readonly failPrefixes = new Set<string>();
  async put(key: string, value: ArrayBuffer | Uint8Array, options?: { customMetadata?: Record<string, string> }): Promise<unknown> {
    for (const p of this.failPrefixes) if (key.startsWith(p)) throw new Error("R2 down");
    const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
    this.objects.set(key, { bytes, ...(options?.customMetadata ? { customMetadata: options.customMetadata } : {}) });
    return {};
  }
  async get(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.bytes.byteLength, arrayBuffer: async () => o.bytes.slice().buffer as ArrayBuffer, ...(o.customMetadata ? { customMetadata: o.customMetadata } : {}) };
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
}
