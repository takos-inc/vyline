import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "./shims/prelude.js";
import { Thrift as LineThrift } from "../packages/protocol/stack/base/thrift/mod.js";
import { Protocols } from "../packages/protocol/stack/base/thrift/mod.js";
import { Thrift as def } from "../packages/line-types/thrift.js";
import { createEdgeApp } from "./app.js";
import type {
  D1LikeDatabase,
  EdgeKvFacade,
  EdgeObjectsFacade,
  EdgeSqlFacade,
  KvNamespaceLike,
  R2LikeBucket,
  SqlParam,
  VylineEnv,
} from "./runtime/bindings.js";
import { runScheduledBackgroundSync } from "./scheduled.js";

const MIGRATION_SQL = readFileSync(
  resolve(import.meta.dir, "../../deploy/takoform-edge-v1/migrations/0001_init.sql"),
  "utf8",
);

// Strict Takoserver edge.sql@1.0.0 harness backed by in-memory SQLite
function createStrictEdgeSql(): { db: Database; facade: EdgeSqlFacade } {
  const db = new Database(":memory:");
  db.exec(MIGRATION_SQL);

  const runStmt = (sql: string, params: readonly SqlParam[] = []) => {
    if (params.length > 100) {
      throw new Error(`edge.sql@1.0.0 violation: >100 params (${params.length})`);
    }
    for (const p of params) {
      if (typeof p === "boolean") {
        throw new Error("edge.sql@1.0.0 violation: booleans must be 0 or 1");
      }
    }
    const stmt = db.query(sql);
    const trimmed = sql.trim().toUpperCase();
    if (
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("WITH") ||
      trimmed.startsWith("PRAGMA")
    ) {
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { rows, rowsWritten: 0 };
    }
    const info = stmt.run(...(params as never[])) as { changes?: number };
    return { rows: [], rowsWritten: Number(info?.changes ?? 0) };
  };

  const facade: EdgeSqlFacade = {
    async execute(sql, params = []) {
      return runStmt(sql, params);
    },
    async query(sql, params = []) {
      return runStmt(sql, params);
    },
    async transaction(statements) {
      if (statements.length > 100) {
        throw new Error(`edge.sql@1.0.0 violation: >100 statements (${statements.length})`);
      }
      const results: Array<{ rows: Record<string, unknown>[]; rowsWritten: number }> = [];
      db.exec("BEGIN");
      try {
        for (const s of statements) {
          results.push(runStmt(s.sql, s.params ?? []));
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };

  return { db, facade };
}

// Strict Takoserver edge.objects@1.0.0 harness checking exact argument arities
function createStrictEdgeObjects(): {
  store: Map<string, { bytes: Uint8Array; contentType: string; etag: string }>;
  facade: EdgeObjectsFacade;
} {
  const store = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  const facade: EdgeObjectsFacade = {
    async head(key: string) {
      if (arguments.length !== 1) throw new Error("edge.objects.head requires exactly 1 arg");
      const item = store.get(key);
      if (!item) return null;
      return { etag: item.etag, size: item.bytes.byteLength, contentType: item.contentType };
    },
    async get(key: string, _options) {
      if (arguments.length !== 2) throw new Error("edge.objects.get requires exactly 2 args");
      const item = store.get(key);
      if (!item) return null;
      const bytes = new Uint8Array(item.bytes);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return {
        etag: item.etag,
        size: bytes.byteLength,
        contentType: item.contentType,
        body,
        partial: false,
      };
    },
    async put(key: string, body, options) {
      if (arguments.length !== 3) throw new Error("edge.objects.put requires exactly 3 args");
      if (!options || typeof options.contentLength !== "number") {
        throw new Error("edge.objects.put requires options.contentLength");
      }
      const bytes =
        body instanceof Uint8Array
          ? new Uint8Array(body)
          : body instanceof ArrayBuffer
            ? new Uint8Array(body)
            : new Uint8Array(await new Response(body).arrayBuffer());
      if (bytes.byteLength !== options.contentLength) {
        throw new Error("contentLength mismatch");
      }
      const etag = `"etag-${key.length}-${bytes.byteLength}"`;
      store.set(key, {
        bytes,
        contentType: options.contentType ?? "application/octet-stream",
        etag,
      });
      return { etag, size: bytes.byteLength, contentType: options.contentType };
    },
    async delete(key: string) {
      if (arguments.length !== 1) throw new Error("edge.objects.delete requires exactly 1 arg");
      store.delete(key);
    },
    async list(options) {
      if (arguments.length !== 1) throw new Error("edge.objects.list requires exactly 1 arg");
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const objects = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .slice(0, limit)
        .map(([key, v]) => ({ key, size: v.bytes.byteLength, etag: v.etag }));
      return { objects, truncated: false };
    },
  };
  return { store, facade };
}

// Strict Takoserver edge.kv@1.0.0 harness returning ArrayBuffer and enforcing TTL bounds
function createStrictEdgeKv(): {
  store: Map<string, Uint8Array>;
  facade: EdgeKvFacade;
} {
  const store = new Map<string, Uint8Array>();
  const facade: EdgeKvFacade = {
    __edgeV1: true,
    async get(key: string) {
      if (arguments.length !== 1) throw new Error("edge.kv.get requires exactly 1 arg");
      const val = store.get(key);
      if (!val) return null;
      return val.buffer.slice(val.byteOffset, val.byteOffset + val.byteLength);
    },
    async put(key: string, value, options) {
      if (options?.expirationTtlSeconds !== undefined) {
        if (options.expirationTtlSeconds < 60 || options.expirationTtlSeconds > 315_360_000) {
          throw new Error(`edge.kv TTL out of range: ${options.expirationTtlSeconds}`);
        }
      }
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      store.set(key, bytes);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(options) {
      const prefix = options?.prefix ?? "";
      const keys = [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, listComplete: true };
    },
  };
  return { store, facade };
}

// Helper to build Thrift Compact/Binary RPC responses matching @vyline/protocol wire format
const thriftCodec = new LineThrift();
thriftCodec.def = def;

function thriftReply(methodName: string, successStruct: unknown, protocolKey: 3 | 4 = 4): Response {
  const proto = Protocols[protocolKey];
  // Encode a REPLY struct where field 0 is success
  const bytes = thriftCodec.writeThrift([[12, 0, successStruct as never]], methodName, proto);
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { "content-type": "application/x-thrift" },
  });
}

function makeTestEnv(overrides: Partial<VylineEnv> = {}) {
  const sql = createStrictEdgeSql();
  const media = createStrictEdgeObjects();
  const kv = createStrictEdgeKv();
  const env: VylineEnv = {
    DB: sql.facade,
    MEDIA: media.facade,
    KV: kv.facade,
    ASSETS: {
      async fetch(req) {
        const u = new URL(typeof req === "string" ? req : req.url);
        return new Response(`<html>SPA:${u.pathname}</html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    },
    ENCRYPTION_KEY: "test-encryption-key-0123456789abcdef",
    VYLINE_DEVICE: "DESKTOPWIN",
    BACKGROUND_SYNC_CRON_PROVISIONED: "false",
    BACKGROUND_SYNC_CRON: "*/5 * * * *",
    ...overrides,
  };
  return { env, sql, media, kv };
}

describe("Vyline Edge 1.0 Worker & Runtime", () => {
  test("Health check, default background sync OFF, and zero-cost scheduled no-op", async () => {
    let lineCalls = 0;
    const { env } = makeTestEnv({
      LINE_FETCH: async () => {
        lineCalls++;
        return new Response("unexpected", { status: 500 });
      },
    });
    const app = createEdgeApp();

    const healthRes = await app.fetch(new Request("https://vyline.test/healthz"), env);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health).toEqual({
      ok: true,
      mode: "edge",
      backgroundSyncEnabled: false,
      cronProvisioned: false,
    });

    const getSetting = await app.fetch(
      new Request("https://vyline.test/api/settings/background-sync"),
      env,
    );
    expect(getSetting.status).toBe(200);
    expect(await getSetting.json()).toMatchObject({
      ok: true,
      enabled: false,
      cronProvisioned: false,
      cronExpression: "*/5 * * * *",
      lastSyncAt: null,
    });

    // Scheduled handler MUST exit immediately as a no-op with zero outbound LINE calls
    const summary = await runScheduledBackgroundSync(env);
    expect(summary.ran).toBe(false);
    expect(summary.reason).toBe("disabled_in_settings");
    expect(lineCalls).toBe(0);
  });

  test("Optional ACCESS_PASSCODE gate protects API & UI while bypassing /healthz and blocking open redirects", async () => {
    const { env } = makeTestEnv({ ACCESS_PASSCODE: "my-secret-pass-42" });
    const app = createEdgeApp();

    // /healthz always bypasses passcode
    const healthRes = await app.fetch(new Request("https://vyline.test/healthz"), env);
    expect(healthRes.status).toBe(200);

    // Unauthenticated API -> 401
    const apiBlocked = await app.fetch(new Request("https://vyline.test/api/auth/accounts"), env);
    expect(apiBlocked.status).toBe(401);

    // Unauthenticated UI -> 302 to unlock page
    const uiBlocked = await app.fetch(new Request("https://vyline.test/chat"), env);
    expect(uiBlocked.status).toBe(302);
    expect(uiBlocked.headers.get("location")).toBe("/_vyline/unlock?next=%2Fchat");

    // Wrong passcode via JSON -> 401
    const wrong = await app.fetch(
      new Request("https://vyline.test/_vyline/unlock", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ passcode: "wrong", next: "//evil.com" }),
      }),
      env,
    );
    expect(wrong.status).toBe(401);

    // Wrong passcode via HTML form -> 401 with accessible alert & label
    const wrongForm = await app.fetch(
      new Request("https://vyline.test/_vyline/unlock", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "passcode=wrong&next=/chat",
      }),
      env,
    );
    expect(wrongForm.status).toBe(401);
    const wrongHtml = await wrongForm.text();
    expect(wrongHtml).toContain('role="alert"');
    expect(wrongHtml).toContain(
      '<label class="sr-only" for="vyline-passcode">Access passcode</label>',
    );
    expect(wrongHtml).toContain('id="vyline-passcode"');

    // Correct passcode with open-redirect attempt -> sanitizes next to "/" and sets HttpOnly Secure cookie
    const okForm = await app.fetch(
      new Request("https://vyline.test/_vyline/unlock", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "passcode=my-secret-pass-42&next=//evil.example.com/phish",
      }),
      env,
    );
    expect(okForm.status).toBe(302);
    expect(okForm.headers.get("location")).toBe("/");
    const setCookie = okForm.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    const cookiePair = setCookie.split(";")[0]!;

    // Authenticated API succeeds
    const apiOk = await app.fetch(
      new Request("https://vyline.test/api/auth/accounts", {
        headers: { cookie: cookiePair },
      }),
      env,
    );
    expect(apiOk.status).toBe(200);
    expect(await apiOk.json()).toMatchObject({ ok: true, active: [], saved: [] });
  });

  test("Stateless KV QR login flow (encrypted KV state, PIN transition, completion into SQLite)", async () => {
    let qrVerified = false;
    let pinVerified = false;

    const mockLineFetch: typeof fetch = async (input) => {
      const req = input instanceof Request ? input : new Request(String(input));
      const body = new Uint8Array(await req.arrayBuffer());
      const parsed = thriftCodec.readThrift(body, Protocols[4]);
      const method = parsed._info.fname;

      if (method === "createSession") {
        return thriftReply(method, [[11, 1, "sqr-session-123"]]);
      }
      if (method === "createQrCodeForSecure") {
        return thriftReply(method, [
          [11, 1, "line://au/q/mock-callback"],
          [8, 2, 12],
          [8, 3, 30],
          [11, 4, "mock-nonce-abc"],
        ]);
      }
      if (method === "checkQrCodeVerified") {
        if (!qrVerified) {
          return new Response("timeout", { status: 408 });
        }
        return thriftReply(method, []);
      }
      if (method === "createPinCode") {
        return thriftReply(method, [[11, 1, "654321"]]);
      }
      if (method === "checkPinCodeVerified") {
        if (!pinVerified) {
          return new Response("timeout", { status: 408 });
        }
        return thriftReply(method, []);
      }
      if (method === "qrCodeLoginV2ForSecure") {
        return thriftReply(method, [
          [11, 1, "mock-qr-cert-pem"],
          [
            12,
            3,
            [
              [11, 1, "opaque-mock-access-token"],
              [11, 2, "mock-refresh-token"],
              [10, 3, 1700000000],
              [10, 6, 86400],
            ],
          ],
          [11, 4, "u11111111111111111111111111111111"],
        ]);
      }
      if (method === "registerE2EEPublicKey") {
        return thriftReply(method, [[8, 2, 42]]);
      }
      if (method === "getProfile") {
        return thriftReply(method, [
          [11, 1, "u11111111111111111111111111111111"],
          [11, 20, "Taro Edge"],
          [11, 24, "Hello from Edge"],
        ]);
      }
      throw new Error(`Unexpected Thrift RPC in QR test: ${method}`);
    };

    const { env, kv, sql } = makeTestEnv({
      LINE_FETCH: mockLineFetch,
      VYLINE_DEVICE: "DESKTOPWIN",
    });
    const app = createEdgeApp();

    // 1. Start QR login
    const startRes = await app.fetch(
      new Request("https://vyline.test/api/auth/login/qr", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "main" }),
      }),
      env,
    );
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { ok: boolean; qrUrl: string };
    expect(started.ok).toBe(true);
    expect(started.qrUrl).toContain("line://au/q/mock-callback?secret=");

    // Verify KV holds encrypted ciphertext (never plaintext authSessionId or secret)
    const rawKv = new TextDecoder().decode(kv.store.get("vyline:qr:main")!);
    expect(rawKv.startsWith("v1:")).toBe(true);
    expect(rawKv).not.toContain("sqr-session-123");

    // 2. Poll before scan -> waiting
    const poll1 = await (
      await app.fetch(new Request("https://vyline.test/api/auth/login/qr/main"), env)
    ).json();
    expect(poll1).toMatchObject({ ok: true, status: "waiting", pincode: null });

    // 3. Scan QR -> transitions to pending with 6-digit pincode
    qrVerified = true;
    const poll2 = await (
      await app.fetch(new Request("https://vyline.test/api/auth/login/qr/main"), env)
    ).json();
    expect(poll2).toMatchObject({ ok: true, status: "pending", pincode: "654321" });

    // 4. Confirm PIN -> completes and persists encrypted token in SQLite
    pinVerified = true;
    const poll3 = await (
      await app.fetch(new Request("https://vyline.test/api/auth/login/qr/main"), env)
    ).json();
    expect(poll3).toMatchObject({ ok: true, status: "completed", pincode: null });

    // Verify SQLite stores encrypted token (not plaintext!)
    const row = sql.db.query("SELECT * FROM accounts WHERE account_id = 'main'").get() as Record<
      string,
      unknown
    >;
    expect(row.mid).toBe("u11111111111111111111111111111111");
    expect(row.display_name).toBe("Taro Edge");
    expect(String(row.encrypted_auth_token).startsWith("v1:")).toBe(true);
    expect(String(row.encrypted_auth_token)).not.toContain("opaque-mock-access-token");
  });

  test("Token login, chats/messages CRUD, background sync ON scheduled catch-up, SSE & events poll", async () => {
    let syncCalls = 0;
    const mockLineFetch: typeof fetch = async (input) => {
      const req = input instanceof Request ? input : new Request(String(input));
      const body = new Uint8Array(await req.arrayBuffer());
      const parsed = thriftCodec.readThrift(body, Protocols[4]);
      const method = parsed._info.fname;

      if (method === "getProfile") {
        return thriftReply(method, [
          [11, 1, "u22222222222222222222222222222222"],
          [11, 20, "Hanako"],
        ]);
      }
      if (method === "sendMessage") {
        return thriftReply(method, [
          [11, 1, "u22222222222222222222222222222222"],
          [11, 2, "u33333333333333333333333333333333"],
          [11, 4, "msg-out-1"],
          [10, 5, 1700000100000],
          [11, 10, "Hello LINE!"],
          [8, 15, 0],
        ]);
      }
      if (method === "unsendMessage" || method === "sendChatChecked") {
        return thriftReply(method, []);
      }
      if (method === "sync") {
        syncCalls++;
        if (syncCalls === 1) {
          // Return an incoming message operation!
          return thriftReply(method, [
            [
              12,
              1,
              [
                [
                  15,
                  1,
                  [
                    12,
                    [
                      [
                        [10, 1, 101],
                        [10, 2, 1700000200000],
                        [8, 3, 26], // RECEIVE_MESSAGE
                        [
                          12,
                          20,
                          [
                            [11, 1, "u33333333333333333333333333333333"],
                            [11, 2, "u22222222222222222222222222222222"],
                            [11, 4, "msg-in-1"],
                            [10, 5, 1700000200000],
                            [11, 10, "Incoming background message!"],
                            [8, 15, 0],
                          ],
                        ],
                      ],
                    ],
                  ],
                ],
              ],
            ],
          ]);
        }
        return thriftReply(method, [[12, 1, []]]);
      }
      throw new Error(`Unexpected Thrift RPC: ${method}`);
    };

    const { env } = makeTestEnv({
      LINE_FETCH: mockLineFetch,
      VYLINE_DEVICE: "IOSIPAD",
      BACKGROUND_SYNC_CRON_PROVISIONED: "true",
    });
    const app = createEdgeApp();

    // 1. Login via token
    const loginRes = await app.fetch(
      new Request("https://vyline.test/api/auth/login/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: "acct1", authToken: "opaque-token-123" }),
      }),
      env,
    );
    expect(loginRes.status).toBe(200);

    // 2. Send a text message
    const sendRes = await app.fetch(
      new Request("https://vyline.test/api/line/acct1/sendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chatMid: "u33333333333333333333333333333333",
          text: "Hello LINE!",
        }),
      }),
      env,
    );
    expect(sendRes.status).toBe(200);
    expect(await sendRes.json()).toMatchObject({
      ok: true,
      message: { id: "msg-out-1", text: "Hello LINE!", isMyMessage: true },
    });

    // 3. Scheduled sync stays OFF until toggled ON
    const offRun = await runScheduledBackgroundSync(env);
    expect(offRun.ran).toBe(false);
    expect(syncCalls).toBe(0);

    // 4. Toggle background sync ON via UI API
    const toggleOn = await app.fetch(
      new Request("https://vyline.test/api/settings/background-sync", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
      env,
    );
    expect(toggleOn.status).toBe(200);
    expect(await toggleOn.json()).toMatchObject({
      ok: true,
      enabled: true,
      cronProvisioned: true,
    });

    // 5. Now scheduled handler runs bounded sync and persists incoming message!
    const onRun = await runScheduledBackgroundSync(env);
    expect(onRun.ran).toBe(true);
    expect(onRun.accountsSynced).toBe(1);
    expect(onRun.operationsApplied).toBe(1);
    expect(syncCalls).toBe(1);

    // 6. Verify incoming message is persisted in SQLite & searchable & exportable
    const msgsRes = await (
      await app.fetch(
        new Request(
          "https://vyline.test/api/line/acct1/getPreviousMessagesV2WithRequest/u33333333333333333333333333333333?local=1",
        ),
        env,
      )
    ).json();
    expect(msgsRes).toMatchObject({
      ok: true,
      fromCache: true,
    });
    expect((msgsRes as { messages: Array<{ text: string }> }).messages.map((m) => m.text)).toEqual([
      "Hello LINE!",
      "Incoming background message!",
    ]);

    const searchRes = await (
      await app.fetch(
        new Request(
          "https://vyline.test/api/line/acct1/messages/u33333333333333333333333333333333/search?q=background",
        ),
        env,
      )
    ).json();
    expect((searchRes as { messages: unknown[] }).messages).toHaveLength(1);

    // 7. Events poll drains the new incoming message event
    const pollRes = (await (
      await app.fetch(
        new Request("https://vyline.test/api/line/acct1/fetchOperations?cursor=0"),
        env,
      )
    ).json()) as { ok: boolean; cursor: number; events: Array<{ kind: string }> };
    expect(pollRes.ok).toBe(true);
    expect(pollRes.cursor).toBeGreaterThan(0);
    expect(pollRes.events[0]?.kind).toBe("message");

    // 8. SSE stream returns hello + heartbeat frames cleanly
    const sseRes = await app.fetch(
      new Request("https://vyline.test/api/line/acct1/events/stream?cycles=1&intervalMs=50"),
      env,
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await sseRes.text();
    expect(sseBody).toContain("event: hello");

    // 9. Mark read & unsend
    const readRes = await app.fetch(
      new Request("https://vyline.test/api/line/acct1/sendChatChecked", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chatMid: "u33333333333333333333333333333333",
          lastMessageId: "msg-in-1",
        }),
      }),
      env,
    );
    expect(readRes.status).toBe(200);

    const unsendRes = await app.fetch(
      new Request("https://vyline.test/api/line/acct1/unsendMessage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId: "msg-out-1" }),
      }),
      env,
    );
    expect(unsendRes.status).toBe(200);

    // 10. Toggle background sync back OFF -> scheduled becomes no-op again
    await app.fetch(
      new Request("https://vyline.test/api/settings/background-sync", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      env,
    );
    const offAgain = await runScheduledBackgroundSync(env);
    expect(offAgain.ran).toBe(false);
    expect(offAgain.reason).toBe("disabled_in_settings");
  });

  test("R2 CDN proxy caches allowlisted LINE CDN assets, blocks untrusted hosts, and returns 1x1 PNG on 404", async () => {
    let upstreamHits = 0;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const { env } = makeTestEnv({
      LINE_FETCH: async (input) => {
        upstreamHits++;
        const url = String(input);
        if (url.includes("missing.png")) {
          return new Response("not found", { status: 404 });
        }
        return new Response(pngBytes, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });
    const app = createEdgeApp();

    // Disallowed host -> 400
    const bad = await app.fetch(
      new Request(
        "https://vyline.test/api/cdn/line?u=" +
          encodeURIComponent("https://evil.example.com/a.png"),
      ),
      env,
    );
    expect(bad.status).toBe(400);

    // Allowed host -> MISS then R2 HIT (zero second upstream fetch!)
    const target =
      "https://stickershop.line-scdn.net/stickershop/v1/sticker/12345/android/sticker.png";
    const first = await app.fetch(
      new Request("https://vyline.test/api/cdn/line?u=" + encodeURIComponent(target)),
      env,
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("x-vyline-cdn-cache")).toBe("MISS");
    expect(upstreamHits).toBe(1);

    const second = await app.fetch(
      new Request("https://vyline.test/api/cdn/line?u=" + encodeURIComponent(target)),
      env,
    );
    expect(second.status).toBe(200);
    expect(second.headers.get("x-vyline-cdn-cache")).toBe("HIT");
    expect(upstreamHits).toBe(1);

    // 404 -> transparent 1x1 PNG fallback
    const miss404 = await app.fetch(
      new Request(
        "https://vyline.test/api/cdn/line?u=" +
          encodeURIComponent("https://stickershop.line-scdn.net/missing.png"),
      ),
      env,
    );
    expect(miss404.status).toBe(200);
    expect(miss404.headers.get("x-vyline-cdn-cache")).toBe("MISS-404");
    expect(miss404.headers.get("content-type")).toBe("image/png");

    // R2 storage report & cache clear
    const storageRes = (await (
      await app.fetch(new Request("https://vyline.test/api/line/acct1/vyline/storage"), env)
    ).json()) as { ok: boolean; cache: { cdn: number } };
    expect(storageRes.ok).toBe(true);
    expect(storageRes.cache.cdn).toBe(pngBytes.byteLength);

    const clearRes = (await (
      await app.fetch(
        new Request("https://vyline.test/api/line/acct1/vyline/cache", { method: "DELETE" }),
        env,
      )
    ).json()) as { ok: boolean; removed: number };
    expect(clearRes.ok).toBe(true);
    expect(clearRes.removed).toBe(1);
  });

  test("Container-only features return clean 501 / disabled stubs, and SPA routes fall through to ASSETS", async () => {
    const { env } = makeTestEnv();
    const app = createEdgeApp();

    for (const [method, path] of [
      ["POST", "/api/line/acct1/call"],
      ["POST", "/api/line/acct1/call/start"],
      ["GET", "/api/line/acct1/call/active"],
    ] as const) {
      const res = await app.fetch(new Request(`https://vyline.test${path}`, { method }), env);
      expect(res.status).toBe(501);
      expect(await res.json()).toMatchObject({ ok: false, code: "EDGE_MODE_UNSUPPORTED" });
    }

    const tsRes = await app.fetch(new Request("https://vyline.test/api/tailscale/status"), env);
    expect(tsRes.status).toBe(200);
    expect(await tsRes.json()).toMatchObject({
      ok: true,
      available: false,
      running: false,
      mode: "edge",
    });

    const updRes = await app.fetch(new Request("https://vyline.test/api/updater/capability"), env);
    expect(updRes.status).toBe(200);
    expect(await updRes.json()).toMatchObject({ ok: true, canLaunchInstaller: false });

    const spaRes = await app.fetch(new Request("https://vyline.test/settings"), env);
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toBe("<html>SPA:/settings</html>");
  });

  test("P1 #1 & P2 #6: Stored XSS prevention on media/CDN proxies, 413 on oversized CDN, no-store on token, no double-decode", async () => {
    let seenUrl = "";
    const { env, media } = makeTestEnv({
      LINE_FETCH: async (input) => {
        seenUrl = String(input);
        if (seenUrl.includes("huge.bin")) {
          return new Response("x", {
            status: 200,
            headers: {
              "content-type": "image/png",
              "content-length": String(11 * 1024 * 1024),
            },
          });
        }
        if (seenUrl.includes("evil.svg")) {
          return new Response("<svg onload=alert(1)></svg>", {
            status: 200,
            headers: { "content-type": "image/svg+xml" },
          });
        }
        if (seenUrl.includes("evil.html")) {
          return new Response("<script>alert(1)</script>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });
    const app = createEdgeApp();

    // CDN SVG and HTML MUST be forced to octet-stream + attachment + nosniff + sandbox CSP
    for (const badAsset of ["evil.svg", "evil.html"]) {
      const target = `https://stickershop.line-scdn.net/${badAsset}`;
      const res = await app.fetch(
        new Request("https://vyline.test/api/cdn/line?u=" + encodeURIComponent(target)),
        env,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    }

    // Oversized CDN response -> 413 JSON (not 500!)
    const huge = await app.fetch(
      new Request(
        "https://vyline.test/api/cdn/line?u=" +
          encodeURIComponent("https://stickershop.line-scdn.net/huge.bin"),
      ),
      env,
    );
    expect(huge.status).toBe(413);
    expect(await huge.json()).toMatchObject({ ok: false });

    // P2 #6: Single decoding preserves encoded percent sequences in upstream URL path
    const encodedTarget = "https://stickershop.line-scdn.net/path%20with%20space/img.png";
    const encRes = await app.fetch(
      new Request("https://vyline.test/api/cdn/line?u=" + encodeURIComponent(encodedTarget)),
      env,
    );
    expect(encRes.status).toBe(200);
    expect(seenUrl).toBe(encodedTarget);
    expect(encRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(encRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // Stored HTML media in R2 MUST be forced to attachment + octet-stream + nosniff + sandbox CSP
    const htmlBytes = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    await media.facade.put("media/acct1/msg-html-1", htmlBytes, {
      contentLength: htmlBytes.byteLength,
      contentType: "text/html",
    });
    const mediaRes = await app.fetch(
      new Request(
        "https://vyline.test/api/line/acct1/media/u33333333333333333333333333333333/msg-html-1",
      ),
      env,
    );
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(mediaRes.headers.get("content-disposition")).toBe("attachment");
    expect(mediaRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mediaRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // GET /api/auth/token/:accountId MUST return Cache-Control: no-store
    const { CryptoStore } = await import("./runtime/crypto-store.js");
    const { DbRepo } = await import("./runtime/db-repo.js");
    const { createSqlClient } = await import("./runtime/bindings.js");
    const crypto = new CryptoStore(env.ENCRYPTION_KEY);
    const repo = new DbRepo(createSqlClient(env.DB));
    await repo.upsertAccount({
      accountId: "acct1",
      encryptedAuthToken: await crypto.encrypt("secret-tok"),
    });
    const tokRes = await app.fetch(new Request("https://vyline.test/api/auth/token/acct1"), env);
    expect(tokRes.status).toBe(200);
    expect(tokRes.headers.get("cache-control")).toBe("no-store");
  });

  test("P1 #2: Passcode open-redirect hardening, malformed cookie handling (no 500), and brute-force 429 throttling", async () => {
    const { sanitizeNextPath } = await import("./runtime/passcode-gate.js");
    expect(sanitizeNextPath("/chat?id=1#top")).toBe("/chat?id=1#top");
    expect(sanitizeNextPath("//evil.com/phish")).toBe("/");
    expect(sanitizeNextPath("/\\evil.com")).toBe("/");
    expect(sanitizeNextPath("/ok\r\nSet-Cookie: a=1")).toBe("/");
    expect(sanitizeNextPath("https://evil.com")).toBe("/");

    const { env } = makeTestEnv({ ACCESS_PASSCODE: "strong-pass-999" });
    const app = createEdgeApp();

    // Malformed percent-encoded cookie must NOT throw URIError (500)
    const badCookie = await app.fetch(
      new Request("https://vyline.test/api/auth/accounts", {
        headers: { cookie: "vyline_edge_session=%E0%A4%A" },
      }),
      env,
    );
    expect(badCookie.status).toBe(401);

    // Unlock HTML title has zero em-dashes
    const unlockPage = await app.fetch(new Request("https://vyline.test/_vyline/unlock"), env);
    expect(await unlockPage.text()).not.toContain("—");

    // Brute-force throttling: 10 failed attempts -> 429 with Retry-After
    for (let i = 1; i <= 9; i++) {
      const r = await app.fetch(
        new Request("https://vyline.test/_vyline/unlock", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
          body: JSON.stringify({ passcode: `wrong-${i}` }),
        }),
        env,
      );
      expect(r.status).toBe(401);
    }
    const tenth = await app.fetch(
      new Request("https://vyline.test/_vyline/unlock", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
        body: JSON.stringify({ passcode: "wrong-10" }),
      }),
      env,
    );
    expect(tenth.status).toBe(429);
    expect(tenth.headers.get("retry-after")).toBe("900");

    // Subsequent x-vyline-passcode attempt from same throttled IP also gets 429
    const blockedHeader = await app.fetch(
      new Request("https://vyline.test/api/auth/accounts", {
        headers: { "cf-connecting-ip": "203.0.113.10", "x-vyline-passcode": "strong-pass-999" },
      }),
      env,
    );
    expect(blockedHeader.status).toBe(429);
  });

  test("P1 #4, P1 #5, P2 #7, P2 #8: Long multibyte search, route traversal checks, contact block preservation, upload cap & pairing expiry", async () => {
    const { env, kv } = makeTestEnv();
    const app = createEdgeApp();
    const { DbRepo } = await import("./runtime/db-repo.js");
    const { createSqlClient } = await import("./runtime/bindings.js");
    const { CryptoStore } = await import("./runtime/crypto-store.js");
    const repo = new DbRepo(createSqlClient(env.DB));

    // P2 #8: CryptoStore enforces >= 16 char key length
    expect(() => new CryptoStore("short-key")).toThrow();

    // P1 #4: Long multibyte Japanese query (>50 UTF-8 bytes) searches via instr() cleanly
    const longJp = "これはクラウドフレアD1の50バイトLIKE制限を超える日本語検索テスト文字列です";
    expect(new TextEncoder().encode(longJp).byteLength).toBeGreaterThan(50);
    await repo.upsertAccount({ accountId: "acct1", mid: "u11111111111111111111111111111111" });
    await repo.upsertMessage("acct1", {
      chatMid: "u22222222222222222222222222222222",
      messageId: "m-jp-1",
      senderMid: "u22222222222222222222222222222222",
      contentType: "NONE",
      text: `前置き ${longJp} 後書き`,
      createdTime: Date.now(),
    });
    const searchRes = await app.fetch(
      new Request(
        `https://vyline.test/api/line/acct1/messages/u22222222222222222222222222222222/search?q=${encodeURIComponent(longJp)}`,
      ),
      env,
    );
    expect(searchRes.status).toBe(200);
    expect(((await searchRes.json()) as { messages: unknown[] }).messages).toHaveLength(1);

    // P1 #5: Traversal & injection guards
    for (const badPath of [
      "/api/line/bad..acct/vyline/storage",
      "/api/auth/token/bad..acct",
      "/api/push/bad..acct/unsubscribe",
      `/api/line/acct1/export/${encodeURIComponent('bad"name;evil')}`,
      "/api/line/acct1/media/u22222222222222222222222222222222/msg..traversal",
    ]) {
      const r = await app.fetch(new Request(`https://vyline.test${badPath}`), env);
      expect(r.status).toBe(400);
    }

    // P2 #7: upsertContact without `blocked` preserves existing blocked = 1
    await repo.setContactBlocked("acct1", "u99999999999999999999999999999999", true);
    await repo.upsertContact("acct1", {
      mid: "u99999999999999999999999999999999",
      displayName: "Updated Name",
    });
    const blockedMids = await repo.listBlockedContactMids("acct1");
    expect(blockedMids).toContain("u99999999999999999999999999999999");

    // P2 #8: Oversized send-media rejected with 413 before atob
    const hugeUpload = await app.fetch(
      new Request("https://vyline.test/api/line/acct1/send-media", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chatMid: "u22222222222222222222222222222222",
          dataBase64: "A".repeat(14_000_004),
        }),
      }),
      env,
    );
    expect(hugeUpload.status).toBe(413);

    // P2 #8: Subdevice pairing ignores untrusted origin & rejects expired token
    const pairRes = (await (
      await app.fetch(
        new Request("https://vyline.test/api/auth/subdevices/pairing", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ accountId: "acct1", origin: "https://phish.example.com" }),
        }),
        env,
      )
    ).json()) as { ok: boolean; pairingUrl: string };
    expect(pairRes.ok).toBe(true);
    expect(pairRes.pairingUrl.startsWith("https://vyline.test/?pair=")).toBe(true);

    // Manually seed an expired pairing token in KV -> complete must return 404
    await kv.facade.put(
      "vyline:pairing:expired-tok",
      JSON.stringify({ accountId: "acct1", expiresAt: Date.now() - 1000 }),
    );
    const expiredComplete = await app.fetch(
      new Request("https://vyline.test/api/auth/subdevices/pairing/expired-tok/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Phone", platform: "ios" }),
      }),
      env,
    );
    expect(expiredComplete.status).toBe(404);
  });

  test("Native Edge 2.0.0 D1Database, R2Bucket, and KVNamespace adapters work without v1 shims", async () => {
    const { createKvClient, createObjectStore, createSqlClient } = await import(
      "./runtime/bindings.js"
    );

    // 1. Native D1Database mock (no execute/query/transaction methods)
    const db = new Database(":memory:");
    db.exec(MIGRATION_SQL);
    const makeBound = (sql: string, params: unknown[]) => ({
      async all() {
        const rows = db.query(sql).all(...(params as never[])) as Record<string, unknown>[];
        return { results: rows, meta: { changes: 0 } };
      },
      async run() {
        const info = db.query(sql).run(...(params as never[])) as { changes?: number };
        return { meta: { changes: Number(info?.changes ?? 0) } };
      },
    });
    const d1: D1LikeDatabase = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            return makeBound(sql, params);
          },
          all() {
            return makeBound(sql, []).all();
          },
          run() {
            return makeBound(sql, []).run();
          },
        };
      },
      async batch(statements) {
        const out: Array<{ results?: Record<string, unknown>[]; meta?: { changes?: number } }> = [];
        db.exec("BEGIN");
        try {
          for (const stmt of statements as Array<{
            run(): Promise<{ meta?: { changes?: number } }>;
          }>) {
            out.push(await stmt.run());
          }
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
        return out;
      },
    };
    const sqlClient = createSqlClient(d1);
    const changes = await sqlClient.run(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)",
      ["native_d1_test_key", "1", "2026-12-24T00:00:00Z"],
    );
    expect(changes).toBe(1);
    const setting = await sqlClient.first<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = ?",
      ["native_d1_test_key"],
    );
    expect(setting?.value).toBe("1");
    await sqlClient.transaction([
      {
        sql: "UPDATE app_settings SET value = ? WHERE key = ?",
        params: ["0", "native_d1_test_key"],
      },
    ]);
    const updated = await sqlClient.all<{ value: string }>(
      "SELECT value FROM app_settings WHERE key = ?",
      ["native_d1_test_key"],
    );
    expect(updated[0]?.value).toBe("0");

    // 2. Native R2Bucket mock matching workerd arities (get.length === 1, put.length === 2)
    const r2Store = new Map<
      string,
      { bytes: Uint8Array; httpMetadata?: { contentType?: string } }
    >();
    let seenPutOptions: Record<string, unknown> | undefined;
    let seenGetArgCount = -1;
    const r2: R2LikeBucket = {
      async head(key: string) {
        const entry = r2Store.get(key);
        if (!entry) return null;
        return { etag: "r2-etag", size: entry.bytes.byteLength, httpMetadata: entry.httpMetadata };
      },
      async get(key: string) {
        seenGetArgCount = arguments.length;
        const entry = r2Store.get(key);
        if (!entry) return null;
        const copy = new Uint8Array(entry.bytes);
        return {
          etag: "r2-etag",
          size: copy.byteLength,
          httpMetadata: entry.httpMetadata,
          async arrayBuffer() {
            return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
          },
        };
      },
      async put(key: string, value, options = undefined) {
        seenPutOptions = options as unknown as Record<string, unknown>;
        const bytes =
          value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : new Uint8Array(await new Response(value).arrayBuffer());
        r2Store.set(key, { bytes, httpMetadata: options?.httpMetadata });
        return { etag: "r2-etag", size: bytes.byteLength, httpMetadata: options?.httpMetadata };
      },
      async delete(key: string) {
        r2Store.delete(key);
      },
      async list(options) {
        const prefix = options?.prefix ?? "";
        const limit = options?.limit ?? 1000;
        const objects = [...r2Store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .slice(0, limit)
          .map(([key, v]) => ({ key, size: v.bytes.byteLength, etag: "r2-etag" }));
        return { objects, truncated: false };
      },
    };
    const r2Client = createObjectStore(r2);
    const sample = new Uint8Array([1, 2, 3, 4]);
    await r2Client.putBytes("media/test.png", sample, "image/png");
    expect(seenPutOptions).toEqual({ httpMetadata: { contentType: "image/png" } });
    expect("contentLength" in (seenPutOptions ?? {})).toBe(false);
    expect("contentType" in (seenPutOptions ?? {})).toBe(false);
    const loaded = await r2Client.getBytes("media/test.png");
    expect(seenGetArgCount).toBe(1);
    expect(loaded).not.toBeNull();
    expect(loaded!.contentType).toBe("image/png");
    expect(loaded!.size).toBe(4);
    expect([...loaded!.bytes]).toEqual([1, 2, 3, 4]);
    expect(await r2Client.list("media/")).toEqual([{ key: "media/test.png", size: 4 }]);
    await r2Client.delete("media/test.png");
    expect(await r2Client.getBytes("media/test.png")).toBeNull();

    // 3. Native KVNamespace mock (string get, default expirationTtl without __edgeV1 marker)
    const kvStore = new Map<string, string>();
    let seenKvPutOptions: Record<string, unknown> | undefined;
    const kvNs: KvNamespaceLike = {
      async get(key: string) {
        return kvStore.get(key) ?? null;
      },
      async put(key: string, value, options) {
        seenKvPutOptions = options as unknown as Record<string, unknown>;
        const text =
          typeof value === "string"
            ? value
            : new TextDecoder().decode(value instanceof Uint8Array ? value : new Uint8Array(value));
        kvStore.set(key, text);
      },
      async delete(key: string) {
        kvStore.delete(key);
      },
    };
    const kvClient = createKvClient(kvNs);
    await kvClient.putText("vyline:test", '{"ok":true}', 15);
    // Clamped to minimum 60 seconds and emitted as native `expirationTtl`
    expect(seenKvPutOptions).toEqual({ expirationTtl: 60 });
    expect("expirationTtlSeconds" in (seenKvPutOptions ?? {})).toBe(false);
    expect(await kvClient.getText("vyline:test")).toBe('{"ok":true}');
    await kvClient.delete("vyline:test");
    expect(await kvClient.getText("vyline:test")).toBeNull();
  });
});
