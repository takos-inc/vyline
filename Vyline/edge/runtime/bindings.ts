// Portable Takoserver Edge 1.0 runtime binding adapters.
// Matches Takoserver edge.sql@1.0.0, edge.objects@1.0.0 (strict fixed arities!),
// and edge.kv@1.0.0, with transparent fallback to D1/R2/KV-like mocks in local tests.

export type SqlParam = null | number | string | Uint8Array;
export type SqlRow = Record<string, unknown>;

export interface EdgeSqlStatement {
  sql: string;
  params?: readonly SqlParam[];
}

export interface EdgeSqlResult {
  rows: SqlRow[];
  rowsWritten: number;
}

export interface EdgeSqlFacade {
  execute(sql: string, params?: readonly SqlParam[]): Promise<EdgeSqlResult>;
  query?(sql: string, params?: readonly SqlParam[]): Promise<EdgeSqlResult>;
  transaction?(statements: readonly EdgeSqlStatement[]): Promise<EdgeSqlResult[]>;
}

interface D1LikeDatabase {
  prepare(sql: string): {
    bind(...params: unknown[]): {
      all(): Promise<{ results?: SqlRow[]; meta?: { changes?: number } }>;
      run(): Promise<{ meta?: { changes?: number } }>;
    };
    all(): Promise<{ results?: SqlRow[]; meta?: { changes?: number } }>;
    run(): Promise<{ meta?: { changes?: number } }>;
  };
  batch?(statements: unknown[]): Promise<Array<{ results?: SqlRow[]; meta?: { changes?: number } }>>;
}

export interface EdgeObjectHead {
  etag: string;
  size: number;
  contentType?: string;
}

export interface EdgeObjectGetResult extends EdgeObjectHead {
  body: ReadableStream<Uint8Array>;
  partial?: boolean;
}

export interface EdgeObjectListResult {
  objects: Array<{ key: string; size: number; etag: string }>;
  truncated: boolean;
  cursor?: string;
}

export interface EdgeObjectsFacade {
  head(key: string): Promise<EdgeObjectHead | null>;
  get(key: string, options: { range?: { offset?: number; length?: number } } | undefined): Promise<EdgeObjectGetResult | null>;
  put(
    key: string,
    body: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>,
    options: { contentLength: number; contentType?: string },
  ): Promise<EdgeObjectHead>;
  delete(key: string): Promise<void>;
  list(options: { prefix?: string; cursor?: string; limit?: number } | undefined): Promise<EdgeObjectListResult>;
}

export interface EdgeKvListResult {
  keys: Array<{ name: string; expiration?: number }>;
  listComplete?: boolean;
  cursor?: string;
}

export interface EdgeKvFacade {
  get(key: string): Promise<ArrayBuffer | Uint8Array | string | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { expirationTtlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<EdgeKvListResult>;
}

export interface EdgeAssetsFetcher {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface VylineEnv {
  DB: EdgeSqlFacade | D1LikeDatabase;
  MEDIA: EdgeObjectsFacade;
  KV: EdgeKvFacade;
  ASSETS?: EdgeAssetsFetcher;
  ENCRYPTION_KEY: string;
  ACCESS_PASSCODE?: string;
  VYLINE_DEVICE?: string;
  BACKGROUND_SYNC_CRON_PROVISIONED?: string;
  BACKGROUND_SYNC_CRON?: string;
  /** Optional test hook to override outbound LINE HTTP fetch calls */
  LINE_FETCH?: typeof fetch;
}

export interface SqlClient {
  all<T extends SqlRow = SqlRow>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  first<T extends SqlRow = SqlRow>(sql: string, params?: readonly SqlParam[]): Promise<T | null>;
  run(sql: string, params?: readonly SqlParam[]): Promise<number>;
  transaction(statements: readonly EdgeSqlStatement[]): Promise<void>;
}

function isEdgeSqlFacade(db: EdgeSqlFacade | D1LikeDatabase): db is EdgeSqlFacade {
  return typeof (db as EdgeSqlFacade).execute === "function";
}

function normalizeParam(value: SqlParam): unknown {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  return value;
}

export function createSqlClient(db: EdgeSqlFacade | D1LikeDatabase): SqlClient {
  if (isEdgeSqlFacade(db)) {
    return {
      async all<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
        const res =
          typeof db.query === "function"
            ? await db.query(sql, params)
            : await db.execute(sql, params);
        return (res.rows ?? []) as T[];
      },
      async first<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): Promise<T | null> {
        const rows = await this.all<T>(sql, params);
        return rows[0] ?? null;
      },
      async run(sql: string, params: readonly SqlParam[] = []): Promise<number> {
        const res = await db.execute(sql, params);
        return Number(res.rowsWritten ?? 0);
      },
      async transaction(statements: readonly EdgeSqlStatement[]): Promise<void> {
        if (statements.length === 0) return;
        if (typeof db.transaction === "function") {
          // Takoserver edge.sql@1.0.0 enforces max 100 statements per transaction.
          for (let i = 0; i < statements.length; i += 100) {
            await db.transaction(statements.slice(i, i + 100));
          }
          return;
        }
        for (const stmt of statements) {
          await db.execute(stmt.sql, stmt.params ?? []);
        }
      },
    };
  }

  // Fallback for D1-style test bindings
  const d1 = db;
  return {
    async all<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
      const prepared = d1.prepare(sql);
      const bound = params.length > 0 ? prepared.bind(...params.map(normalizeParam)) : prepared;
      const res = await bound.all();
      return (res.results ?? []) as T[];
    },
    async first<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): Promise<T | null> {
      const rows = await this.all<T>(sql, params);
      return rows[0] ?? null;
    },
    async run(sql: string, params: readonly SqlParam[] = []): Promise<number> {
      const prepared = d1.prepare(sql);
      const bound = params.length > 0 ? prepared.bind(...params.map(normalizeParam)) : prepared;
      const res = await bound.run();
      return Number(res.meta?.changes ?? 0);
    },
    async transaction(statements: readonly EdgeSqlStatement[]): Promise<void> {
      if (statements.length === 0) return;
      if (typeof d1.batch === "function") {
        const bound = statements.map((stmt) => {
          const p = d1.prepare(stmt.sql);
          return stmt.params && stmt.params.length > 0
            ? p.bind(...stmt.params.map(normalizeParam))
            : p;
        });
        await d1.batch(bound);
        return;
      }
      for (const stmt of statements) {
        await this.run(stmt.sql, stmt.params ?? []);
      }
    },
  };
}

export interface ObjectStoreClient {
  getBytes(key: string): Promise<{ bytes: Uint8Array; contentType: string; size: number } | null>;
  putBytes(key: string, bytes: Uint8Array, contentType?: string): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string, limit?: number): Promise<Array<{ key: string; size: number }>>;
}

export function createObjectStore(bucket: EdgeObjectsFacade): ObjectStoreClient {
  return {
    async getBytes(key: string) {
      // CRITICAL: Takoserver edge.objects@1.0.0 checks exact argument count (2 args for get).
      const obj = await bucket.get(key, undefined);
      if (!obj) return null;
      const ab = await new Response(obj.body).arrayBuffer();
      return {
        bytes: new Uint8Array(ab),
        contentType: obj.contentType || "application/octet-stream",
        size: obj.size,
      };
    },
    async putBytes(key: string, bytes: Uint8Array, contentType = "application/octet-stream") {
      // CRITICAL: Takoserver edge.objects@1.0.0 requires 3 args with explicit contentLength.
      await bucket.put(key, bytes, {
        contentLength: bytes.byteLength,
        contentType,
      });
    },
    async delete(key: string) {
      await bucket.delete(key);
    },
    async list(prefix?: string, limit = 1000) {
      const res = await bucket.list({ prefix, limit });
      return (res.objects ?? []).map((o) => ({ key: o.key, size: o.size }));
    },
  };
}

export interface KvClient {
  getText(key: string): Promise<string | null>;
  putText(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function createKvClient(kv: EdgeKvFacade): KvClient {
  return {
    async getText(key: string): Promise<string | null> {
      // CRITICAL: Takoserver edge.kv@1.0.0 get(key) always takes 1 arg and returns ArrayBuffer | null.
      const raw = await kv.get(key);
      if (raw === null || raw === undefined) return null;
      if (typeof raw === "string") return raw;
      if (raw instanceof Uint8Array) return textDecoder.decode(raw);
      return textDecoder.decode(new Uint8Array(raw));
    },
    async putText(key: string, value: string, ttlSeconds?: number): Promise<void> {
      const encoded = textEncoder.encode(value);
      if (ttlSeconds !== undefined) {
        // Takoserver edge.kv@1.0.0 requires expirationTtlSeconds in [60, 315360000].
        const clamped = Math.min(315_360_000, Math.max(60, Math.floor(ttlSeconds)));
        await kv.put(key, encoded, { expirationTtlSeconds: clamped });
      } else {
        await kv.put(key, encoded);
      }
    },
    async delete(key: string): Promise<void> {
      await kv.delete(key);
    },
  };
}
