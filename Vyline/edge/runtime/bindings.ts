// Portable Edge runtime binding adapters.
// Defaults to native Cloudflare Workers / Takoform Edge 2.0.0 bindings
// (D1Database, R2Bucket, KVNamespace) while remaining backwards compatible
// with Takoform Edge 1.0.0 facades (edge.sql@1.0.0, edge.objects@1.0.0,
// edge.kv@1.0.0) used in existing tests and v1 deployments.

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

export interface D1LikeDatabase {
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

export interface R2LikeObjectHead {
  etag?: string;
  httpEtag?: string;
  size: number;
  httpMetadata?: { contentType?: string };
}

export interface R2LikeObjectBody extends R2LikeObjectHead {
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export interface R2LikeBucket {
  head(key: string): Promise<R2LikeObjectHead | null>;
  get(key: string, options?: unknown): Promise<R2LikeObjectBody | null>;
  put(
    key: string,
    value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array> | string | Blob,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2LikeObjectHead | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    objects: Array<{ key: string; size: number; etag?: string }>;
    truncated?: boolean;
    cursor?: string;
  }>;
}

export interface EdgeKvListResult {
  keys: Array<{ name: string; expiration?: number }>;
  listComplete?: boolean;
  cursor?: string;
}

export interface EdgeKvFacade {
  /** Optional marker selecting legacy Edge 1.0 `expirationTtlSeconds` instead of native Edge 2.0 `expirationTtl`. */
  readonly __edgeV1?: true;
  get(key: string): Promise<ArrayBuffer | Uint8Array | string | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { expirationTtlSeconds?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<EdgeKvListResult>;
}

export interface KvNamespaceLike {
  get(key: string): Promise<ArrayBuffer | Uint8Array | string | null>;
  put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<{
    keys: Array<{ name: string; expiration?: number }>;
    list_complete?: boolean;
    cursor?: string;
  }>;
}

export interface EdgeAssetsFetcher {
  fetch(request: Request | string, init?: RequestInit): Promise<Response>;
}

export interface VylineEnv {
  DB: EdgeSqlFacade | D1LikeDatabase;
  MEDIA: EdgeObjectsFacade | R2LikeBucket;
  KV: EdgeKvFacade | KvNamespaceLike;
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

export function createObjectStore(bucket: EdgeObjectsFacade | R2LikeBucket): ObjectStoreClient {
  return {
    async getBytes(key: string) {
      // Takoserver edge.objects@1.0.0 enforces exact arity (2 args for get),
      // while native Edge 2.0.0 / workerd R2Bucket.get has length 1.
      const obj =
        bucket.get.length >= 2
          ? await (bucket as EdgeObjectsFacade).get(key, undefined)
          : await (bucket as R2LikeBucket).get(key);
      if (!obj) return null;
      const ab =
        typeof (obj as R2LikeObjectBody).arrayBuffer === "function"
          ? await (obj as R2LikeObjectBody).arrayBuffer!()
          : await new Response(obj.body!).arrayBuffer();
      const contentType =
        (obj as R2LikeObjectBody).httpMetadata?.contentType ||
        (obj as EdgeObjectGetResult).contentType ||
        "application/octet-stream";
      return {
        bytes: new Uint8Array(ab),
        contentType,
        size: obj.size,
      };
    },
    async putBytes(key: string, bytes: Uint8Array, contentType = "application/octet-stream") {
      // Takoserver edge.objects@1.0.0 requires 3 args with explicit contentLength
      // (put.length >= 3). Native Edge 2.0.0 / workerd R2Bucket.put has length 2
      // and stores contentType under httpMetadata.
      if (bucket.put.length >= 3) {
        await (bucket as EdgeObjectsFacade).put(key, bytes, {
          contentLength: bytes.byteLength,
          contentType,
        });
      } else {
        await (bucket as R2LikeBucket).put(key, bytes, {
          httpMetadata: { contentType },
        });
      }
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

export function createKvClient(kv: EdgeKvFacade | KvNamespaceLike): KvClient {
  return {
    async getText(key: string): Promise<string | null> {
      // Both Edge 1.0 kv.get(key) and native Edge 2.0.0 KVNamespace.get(key) take 1 arg.
      const raw = await kv.get(key);
      if (raw === null || raw === undefined) return null;
      if (typeof raw === "string") return raw;
      if (raw instanceof Uint8Array) return textDecoder.decode(raw);
      return textDecoder.decode(new Uint8Array(raw));
    },
    async putText(key: string, value: string, ttlSeconds?: number): Promise<void> {
      const encoded = textEncoder.encode(value);
      if (ttlSeconds !== undefined) {
        // Both Edge 1.0 and Edge 2.0.0 KV require TTL in [60, 315360000] seconds.
        // Default to native Edge 2.0.0 / Cloudflare KV `{ expirationTtl }`; legacy
        // Edge 1.0 facades opt in to `{ expirationTtlSeconds }` via `__edgeV1: true`.
        const clamped = Math.min(315_360_000, Math.max(60, Math.floor(ttlSeconds)));
        if ((kv as EdgeKvFacade).__edgeV1 === true) {
          await (kv as EdgeKvFacade).put(key, encoded, { expirationTtlSeconds: clamped });
        } else {
          await (kv as KvNamespaceLike).put(key, encoded, { expirationTtl: clamped });
        }
      } else {
        await kv.put(key, encoded);
      }
    },
    async delete(key: string): Promise<void> {
      await kv.delete(key);
    },
  };
}
