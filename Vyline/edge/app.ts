// Vyline Edge 1.0 Hono HTTP Router.
// 100% pure Web-standard ESM — zero Containers, zero node:* imports.

import { Hono, type Context } from "../backend/node_modules/hono/dist/index.js";
import type { AccountSettings, Chat, LineProfile, Message } from "../packages/types/src/index.js";
import {
  createKvClient,
  createObjectStore,
  createSqlClient,
  type VylineEnv,
} from "./runtime/bindings.js";
import { buildSafeMediaHeaders, clearMediaPrefix, proxyLineCdn } from "./runtime/cdn-media.js";
import { CryptoStore, sha256Hex } from "./runtime/crypto-store.js";
import {
  DbRepo,
  rowToChat,
  rowToMessage,
  rowToSavedSession,
} from "./runtime/db-repo.js";
import {
  fetchLineMessageMedia,
  loadAuthenticatedClient,
  loginWithToken,
  pollEmailLogin,
  pollQrLogin,
  profilePictureUrl,
  refreshChatsFromLine,
  refreshMessagesFromLine,
  sendLineMediaMessage,
  sendLineStickerMessage,
  sendLineTextMessage,
  startEmailLogin,
  startQrLogin,
  syncAccountOps,
  type EdgeRuntimeContext,
} from "./runtime/line-client.js";
import { passcodeGateMiddleware, registerPasscodeRoutes } from "./runtime/passcode-gate.js";

type AppContext = Context<{ Bindings: VylineEnv }>;

const VALID_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_MID = /^[ucrpmst][0-9a-f]{32}$/i;
const VALID_CHAT_MID = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_UPLOAD_BASE64_CHARS = 14_000_000; // ~10 MiB decoded
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function isValidAccountId(value: string): boolean {
  return VALID_ACCOUNT_ID.test(value) && !value.includes("..");
}

function isValidMessageId(value: string): boolean {
  return VALID_MESSAGE_ID.test(value) && !value.includes("..");
}

function makeRuntime(c: AppContext): EdgeRuntimeContext {
  const sql = createSqlClient(c.env.DB);
  return {
    env: c.env,
    sql,
    repo: new DbRepo(sql),
    kv: createKvClient(c.env.KV),
    media: createObjectStore(c.env.MEDIA),
    crypto: new CryptoStore(c.env.ENCRYPTION_KEY),
  };
}

function isCronProvisioned(env: VylineEnv): boolean {
  return env.BACKGROUND_SYNC_CRON_PROVISIONED === "true" || env.BACKGROUND_SYNC_CRON_PROVISIONED === "1";
}

function cronExpression(env: VylineEnv): string {
  return env.BACKGROUND_SYNC_CRON?.trim() || "*/5 * * * *";
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function jsonError(c: AppContext, err: unknown, status: 400 | 401 | 404 | 500 | 501 | 502 = 500) {
  const message = err instanceof Error ? err.message : String(err);
  return c.json({ ok: false, error: message }, status);
}

function buildApiRouter(): Hono<{ Bindings: VylineEnv }> {
  const api = new Hono<{ Bindings: VylineEnv }>();

  // Enforce strict accountId validation across all parameterized account routes
  const validateAccountParam = async (c: AppContext, next: () => Promise<void>) => {
    const accountId = c.req.param("accountId");
    if (!accountId || !isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    return next();
  };
  api.use("/line/:accountId", validateAccountParam);
  api.use("/line/:accountId/*", validateAccountParam);
  api.use("/auth/token/:accountId", validateAccountParam);
  api.use("/auth/accounts/:accountId", validateAccountParam);
  api.use("/auth/sessions/:accountId", validateAccountParam);
  api.use("/auth/logout/:accountId", validateAccountParam);
  api.use("/auth/switch/:accountId", validateAccountParam);
  api.use("/push/:accountId/*", validateAccountParam);

  // ─── Settings: Background Sync (常駐同期 ON/OFF) ──────────

  api.get("/settings/background-sync", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const [enabled, lastSyncAt] = await Promise.all([
      repo.getBackgroundSyncEnabled(),
      repo.getLastBackgroundSyncAt(),
    ]);
    return c.json({
      ok: true,
      enabled,
      cronProvisioned: isCronProvisioned(c.env),
      cronExpression: cronExpression(c.env),
      lastSyncAt,
      mode: "edge",
    });
  });

  api.put("/settings/background-sync", async (c) => {
    const body = await c.req.json<{ enabled?: unknown }>().catch(() => null);
    if (!body || typeof body.enabled !== "boolean") {
      return c.json({ ok: false, error: "enabled must be a boolean" }, 400);
    }
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.setBackgroundSyncEnabled(body.enabled);
    const lastSyncAt = await repo.getLastBackgroundSyncAt();
    return c.json({
      ok: true,
      enabled: body.enabled,
      cronProvisioned: isCronProvisioned(c.env),
      cronExpression: cronExpression(c.env),
      lastSyncAt,
      mode: "edge",
    });
  });

  // ─── Settings: Per-Account Settings ───────────────────────

  api.get("/settings/accounts/:mid", async (c) => {
    const mid = c.req.param("mid");
    if (!VALID_MID.test(mid)) return c.json({ ok: false, error: "invalid account MID" }, 422);
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const settings = await repo.getAccountSettings(mid);
    return c.json({ ok: true, settings });
  });

  api.put("/settings/accounts/:mid", async (c) => {
    const mid = c.req.param("mid");
    if (!VALID_MID.test(mid)) return c.json({ ok: false, error: "invalid account MID" }, 422);
    const body = await c.req.json<Partial<AccountSettings>>().catch(() => ({}));
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const settings = await repo.saveAccountSettings(mid, body);
    return c.json({ ok: true, settings });
  });

  api.patch("/settings/accounts/:mid/setup", async (c) => {
    const mid = c.req.param("mid");
    if (!VALID_MID.test(mid)) return c.json({ ok: false, error: "invalid account MID" }, 422);
    const body = await c.req
      .json<{ step?: number; settings?: Partial<AccountSettings> }>()
      .catch(() => ({}));
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const step = Number.isInteger(body.step) ? Number(body.step) : 0;
    const settings = await repo.saveAccountSettings(mid, {
      ...(body.settings ?? {}),
      setup: { completed: step >= 3, step, ...(step >= 3 ? { completedAt: new Date().toISOString() } : {}) },
    });
    return c.json({ ok: true, settings });
  });

  // ─── Auth Routes ──────────────────────────────────────────

  api.get("/auth/accounts", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const rows = await repo.listAccounts();
    const sessions = rows.map(rowToSavedSession);
    return c.json({
      ok: true,
      active: sessions.filter((s) => s.active && s.hasToken).map((s) => s.accountId),
      saved: sessions.map((s) => s.accountId),
      sessions,
    });
  });

  api.get("/auth/sessions", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const rows = await repo.listAccounts();
    return c.json({ ok: true, sessions: rows.map(rowToSavedSession) });
  });

  api.post("/auth/login/qr", async (c) => {
    const body = await c.req.json<{ accountId?: string; deviceMode?: string }>().catch(() => ({}));
    const accountId = (body.accountId ?? "default").trim();
    if (!isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const started = await startQrLogin(ctx, accountId, body.deviceMode);
      return c.json({ ok: true, accountId, qrUrl: started.qrUrl, message: "QR session started" });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.get("/auth/login/qr/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    if (!isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const result = await pollQrLogin(ctx, accountId);
      return c.json(result);
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/auth/login/email", async (c) => {
    const body = await c.req
      .json<{ accountId?: string; email?: string; password?: string; deviceMode?: string }>()
      .catch(() => ({}));
    const accountId = (body.accountId ?? "default").trim();
    if (!isValidAccountId(accountId) || !body.email || !body.password) {
      return c.json({ ok: false, error: "accountId, email, and password are required" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const res = await startEmailLogin(ctx, accountId, body.email, body.password, body.deviceMode);
      return c.json({ ok: true, accountId, ...res });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.get("/auth/login/email/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    if (!isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const res = await pollEmailLogin(ctx, accountId);
      return c.json(res);
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/auth/login/token", async (c) => {
    const body = await c.req
      .json<{ accountId?: string; authToken?: string; deviceMode?: string }>()
      .catch(() => ({}));
    const accountId = (body.accountId ?? "default").trim();
    if (!isValidAccountId(accountId) || !body.authToken?.trim()) {
      return c.json({ ok: false, error: "accountId and authToken are required" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const res = await loginWithToken(ctx, accountId, body.authToken.trim(), body.deviceMode);
      return c.json({ ok: true, accountId: res.accountId, message: "logged in" });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/auth/restore", async (c) => {
    const body = await c.req.json<{ accountId?: string }>().catch(() => ({}));
    const accountId = (body.accountId ?? "default").trim();
    if (!isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const { account } = await loadAuthenticatedClient(ctx, accountId);
      await ctx.repo.upsertAccount({
        accountId,
        deviceMode: account.device_mode,
        active: true,
        reauthRequired: false,
      });
      return c.json({ ok: true, accountId, message: "session restored" });
    } catch (err) {
      return jsonError(c, err, 404);
    }
  });

  api.post("/auth/switch/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const account = await repo.getAccount(accountId);
    if (!account || !account.encrypted_auth_token) {
      return c.json({ ok: false, accountId, error: "account session not found" }, 404);
    }
    await repo.upsertAccount({ accountId, deviceMode: account.device_mode, active: true });
    return c.json({ ok: true, accountId, restored: true });
  });

  api.get("/auth/token/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account?.encrypted_auth_token) {
      return c.json({ ok: false, error: "token not found" }, 404);
    }
    const token = await ctx.crypto.decrypt(account.encrypted_auth_token);
    c.header("Cache-Control", "no-store");
    return c.json({ ok: true, token });
  });

  api.post("/auth/logout/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.clearAccountSession(accountId);
    return c.json({ ok: true, accountId });
  });

  api.delete("/auth/sessions/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.clearAccountSession(accountId);
    return c.json({ ok: true });
  });

  api.delete("/auth/accounts/:accountId", async (c) => {
    const accountId = c.req.param("accountId");
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.deleteAccount(accountId);
    return c.json({ ok: true });
  });

  api.get("/auth/windows-line-tokens", (c) =>
    c.json({ ok: true, tokens: [], error: "Windows desktop scan is unavailable in Edge mode" }),
  );

  // Subdevices
  api.get("/auth/subdevices", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const rows = await repo.listSubdevices();
    return c.json({
      ok: true,
      devices: rows.map((r) => ({
        id: r.id,
        accountId: r.account_id,
        name: r.name,
        platform: r.platform,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        blocked: r.blocked === 1,
      })),
    });
  });

  api.post("/auth/subdevices/pairing", async (c) => {
    const body = await c.req.json<{ accountId?: string }>().catch(() => ({}));
    const accountId = (body.accountId ?? "default").trim();
    if (!isValidAccountId(accountId)) {
      return c.json({ ok: false, error: "invalid accountId" }, 400);
    }
    const token = globalThis.crypto.randomUUID().replace(/-/g, "");
    const expiresAt = Date.now() + 5 * 60_000;
    const kv = createKvClient(c.env.KV);
    await kv.putText(`vyline:pairing:${token}`, JSON.stringify({ accountId, expiresAt }), 300);
    // Always derive pairing URL origin from the verified request URL, never untrusted body.origin.
    const origin = new URL(c.req.url).origin;
    return c.json({
      ok: true,
      token,
      expiresAt,
      pairingUrl: `${origin}/?pair=${encodeURIComponent(token)}`,
      lanAccessRequired: false,
    });
  });

  api.get("/auth/subdevices/pairing/:token", async (c) => {
    const token = c.req.param("token");
    const kv = createKvClient(c.env.KV);
    const raw = await kv.getText(`vyline:pairing:${token}`);
    if (!raw) return c.json({ ok: false, error: "pairing token expired" }, 404);
    const parsed = JSON.parse(raw) as { expiresAt: number };
    if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= Date.now()) {
      await kv.delete(`vyline:pairing:${token}`).catch(() => undefined);
      return c.json({ ok: false, error: "pairing token expired" }, 404);
    }
    return c.json({ ok: true, expiresAt: parsed.expiresAt });
  });

  api.post("/auth/subdevices/pairing/:token/complete", async (c) => {
    const token = c.req.param("token");
    const kv = createKvClient(c.env.KV);
    const raw = await kv.getText(`vyline:pairing:${token}`);
    if (!raw) return c.json({ ok: false, error: "pairing token expired" }, 404);
    const parsed = JSON.parse(raw) as { accountId: string; expiresAt: number };
    if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= Date.now()) {
      await kv.delete(`vyline:pairing:${token}`).catch(() => undefined);
      return c.json({ ok: false, error: "pairing token expired" }, 404);
    }
    const body = await c.req.json<{ name?: string; platform?: string }>().catch(() => ({}));
    const sessionToken = `${globalThis.crypto.randomUUID()}.${globalThis.crypto.randomUUID()}`;
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.createSubdevice({
      id: globalThis.crypto.randomUUID(),
      accountId: parsed.accountId,
      name: (body.name ?? "Browser").slice(0, 64),
      platform: body.platform ?? "web",
      tokenHash: await sha256Hex(sessionToken),
    });
    await kv.delete(`vyline:pairing:${token}`);
    return c.json({ ok: true, sessionToken, device: { accountId: parsed.accountId } });
  });

  api.post("/auth/subdevices/heartbeat", async (c) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) return c.json({ ok: false, error: "missing bearer token" }, 401);
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const found = await repo.findSubdeviceByTokenHash(await sha256Hex(token));
    if (!found) return c.json({ ok: false, error: "invalid subdevice session" }, 401);
    await repo.touchSubdevice(found.id);
    return c.json({ ok: true, device: { accountId: found.account_id } });
  });

  api.post("/auth/subdevices/:id/block", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.setSubdeviceBlocked(c.req.param("id"), true);
    return c.json({ ok: true });
  });

  api.delete("/auth/subdevices/:id/block", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.setSubdeviceBlocked(c.req.param("id"), false);
    return c.json({ ok: true });
  });

  api.delete("/auth/subdevices/:id", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.deleteSubdevice(c.req.param("id"));
    return c.json({ ok: true });
  });

  // ─── LINE Routes ──────────────────────────────────────────

  // Explicit Container-only stub for voice/video calls (UDP/RTP unavailable on Edge Workers)
  const callUnsupportedHandler = (c: AppContext) =>
    c.json(
      {
        ok: false,
        code: "EDGE_MODE_UNSUPPORTED",
        error: "Voice and video calls require UDP/RTP and are unavailable in Vyline Edge mode.",
      },
      501,
    );
  api.all("/line/:accountId/call", callUnsupportedHandler);
  api.all("/line/:accountId/call/*", callUnsupportedHandler);

  api.get("/line/:accountId/getProfile", async (c) => {
    const accountId = c.req.param("accountId");
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) return c.json({ ok: false, error: "account not found" }, 404);
    try {
      if (account.encrypted_auth_token) {
        const { client } = await loadAuthenticatedClient(ctx, accountId);
        const raw = (await client.talk.getProfile()) as unknown as Record<string, unknown>;
        const picturePath = String(raw.picturePath ?? account.picture_path ?? "");
        const profile: LineProfile = {
          mid: String(raw.mid ?? account.mid ?? ""),
          userid: String(raw.userid ?? ""),
          displayName: String(raw.displayName ?? account.display_name ?? ""),
          phoneticName: String(raw.phoneticName ?? ""),
          pictureStatus: String(raw.pictureStatus ?? ""),
          thumbnailUrl: picturePath ? profilePictureUrl(picturePath) : "",
          statusMessage: String(raw.statusMessage ?? account.status_message ?? ""),
          picturePath,
          musicProfile: String(raw.musicProfile ?? ""),
          videoProfile: String(raw.videoProfile ?? ""),
          profileId: String(raw.profileId ?? ""),
        };
        await ctx.repo.upsertAccount({
          accountId,
          mid: profile.mid,
          displayName: profile.displayName,
          picturePath: profile.picturePath || null,
          statusMessage: profile.statusMessage || null,
          deviceMode: account.device_mode,
        });
        return c.json({ ok: true, profile });
      }
    } catch {
      // Fallback to cached profile if LINE is momentarily unreachable
    }
    const profile: LineProfile = {
      mid: account.mid ?? "",
      userid: "",
      displayName: account.display_name ?? "",
      phoneticName: "",
      pictureStatus: "",
      thumbnailUrl: account.picture_path ? profilePictureUrl(account.picture_path) : "",
      statusMessage: account.status_message ?? "",
      picturePath: account.picture_path ?? "",
      musicProfile: "",
      videoProfile: "",
      profileId: "",
    };
    return c.json({ ok: true, profile });
  });

  api.patch("/line/:accountId/updateProfileAttributes", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{ displayName?: string; statusMessage?: string }>()
      .catch(() => ({}));
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) return c.json({ ok: false, error: "account not found" }, 404);
    await ctx.repo.upsertAccount({
      accountId,
      displayName: body.displayName ?? account.display_name,
      statusMessage: body.statusMessage ?? account.status_message,
      deviceMode: account.device_mode,
    });
    const updated = (await ctx.repo.getAccount(accountId))!;
    return c.json({
      ok: true,
      profile: {
        mid: updated.mid ?? "",
        userid: "",
        displayName: updated.display_name ?? "",
        phoneticName: "",
        pictureStatus: "",
        thumbnailUrl: updated.picture_path ? profilePictureUrl(updated.picture_path) : "",
        statusMessage: updated.status_message ?? "",
        picturePath: updated.picture_path ?? "",
        musicProfile: "",
        videoProfile: "",
        profileId: "",
      },
    });
  });

  api.get("/line/:accountId/bootstrap", async (c) => {
    const accountId = c.req.param("accountId");
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) return c.json({ ok: false, error: "account not found" }, 404);
    let chatRows = await ctx.repo.listChats(accountId, 100);
    let fromCache = true;
    if (chatRows.length === 0 && account.encrypted_auth_token) {
      try {
        await refreshChatsFromLine(ctx, accountId);
        chatRows = await ctx.repo.listChats(accountId, 100);
        fromCache = false;
      } catch {
        // Return empty cached bootstrap if LINE refresh fails
      }
    }
    const chats: Chat[] = chatRows.map(rowToChat);
    const messagesByChat: Record<string, Message[]> = {};
    for (const chat of chats.slice(0, 20)) {
      const msgRows = await ctx.repo.listMessages(accountId, chat.mid, 20);
      messagesByChat[chat.mid] = msgRows.reverse().map((r) => rowToMessage(r, account.mid));
    }
    const syncedAt = new Date().toISOString();
    return c.json({
      ok: true,
      chats,
      messagesByChat,
      syncedAt,
      chatsSyncedAt: syncedAt,
      fromCache,
    });
  });

  api.get("/line/:accountId/getMessageBoxes", async (c) => {
    const accountId = c.req.param("accountId");
    const refresh = c.req.query("refresh") === "1" || c.req.query("force") === "1";
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) return c.json({ ok: false, error: "account not found" }, 404);

    if (!refresh) {
      const cached = await ctx.repo.listChats(accountId, 200);
      if (cached.length > 0) {
        return c.json({ ok: true, chats: cached.map(rowToChat), fromCache: true });
      }
    }

    if (account.encrypted_auth_token) {
      try {
        const chats = await refreshChatsFromLine(ctx, accountId);
        return c.json({ ok: true, chats, fromCache: false });
      } catch (err) {
        const fallback = await ctx.repo.listChats(accountId, 200);
        if (fallback.length > 0) {
          return c.json({ ok: true, chats: fallback.map(rowToChat), fromCache: true });
        }
        return jsonError(c, err, 502);
      }
    }
    return c.json({ ok: true, chats: [], fromCache: true });
  });

  api.get("/line/:accountId/getPreviousMessagesV2WithRequest/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? "30") || 30));
    const beforeDeliveredTime = Number(c.req.query("beforeDeliveredTime") ?? "0") || undefined;
    const localOnly = c.req.query("local") === "1";
    const force = c.req.query("force") === "1";
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) return c.json({ ok: false, error: "account not found" }, 404);

    if (!force) {
      const cached = await ctx.repo.listMessages(accountId, chatMid, limit, beforeDeliveredTime);
      if (cached.length > 0 || localOnly) {
        return c.json({
          ok: true,
          messages: cached.reverse().map((r) => rowToMessage(r, account.mid)),
          hasMore: cached.length >= limit,
          fromCache: true,
        });
      }
    }

    if (account.encrypted_auth_token) {
      try {
        const messages = await refreshMessagesFromLine(
          ctx,
          accountId,
          chatMid,
          limit,
          beforeDeliveredTime,
        );
        return c.json({ ok: true, messages, hasMore: messages.length >= limit, fromCache: false });
      } catch (err) {
        const fallback = await ctx.repo.listMessages(accountId, chatMid, limit, beforeDeliveredTime);
        if (fallback.length > 0) {
          return c.json({
            ok: true,
            messages: fallback.reverse().map((r) => rowToMessage(r, account.mid)),
            hasMore: fallback.length >= limit,
            fromCache: true,
          });
        }
        return jsonError(c, err, 502);
      }
    }
    return c.json({ ok: true, messages: [], hasMore: false, fromCache: true });
  });

  api.get("/line/:accountId/getMessageDelta/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const after = c.req.query("after") ?? "";
    const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? "25") || 25));
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    const rows = await ctx.repo.listMessagesAfter(accountId, chatMid, after, limit);
    return c.json({ ok: true, messages: rows.map((r) => rowToMessage(r, account?.mid)) });
  });

  api.get("/line/:accountId/messages/:chatMid/search", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const q = (c.req.query("q") ?? "").trim().slice(0, 200);
    if (!q) return c.json({ ok: true, messages: [], truncated: false });
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    const rows = await ctx.repo.searchMessages(accountId, chatMid, q, 100);
    return c.json({
      ok: true,
      messages: rows.map((r) => rowToMessage(r, account?.mid)),
      truncated: rows.length >= 100,
    });
  });

  api.get("/line/:accountId/export/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    if (!VALID_CHAT_MID.test(chatMid)) {
      return c.json({ ok: false, error: "invalid chatMid" }, 400);
    }
    const format = c.req.query("format") === "txt" ? "txt" : "json";
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    const rows = await ctx.repo.listMessages(accountId, chatMid, 200);
    const messages = rows.reverse().map((r) => rowToMessage(r, account?.mid));
    if (format === "txt") {
      const text = messages
        .map((m) => `[${new Date(m.createdTime).toISOString()}] ${m.from}: ${m.text ?? `[${m.contentType}]`}`)
        .join("\n");
      return new Response(text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Content-Type-Options": "nosniff",
          "Content-Disposition": `attachment; filename="vyline-${chatMid}.txt"`,
        },
      });
    }
    return new Response(JSON.stringify({ chatMid, exportedAt: new Date().toISOString(), messages }, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `attachment; filename="vyline-${chatMid}.json"`,
      },
    });
  });

  api.post("/line/:accountId/sendMessage", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{
        chatMid?: string;
        text?: string;
        relatedMessageId?: string;
        contentMetadata?: Record<string, string>;
      }>()
      .catch(() => ({}));
    if (!body.chatMid || typeof body.text !== "string") {
      return c.json({ ok: false, error: "chatMid and text are required" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const message = await sendLineTextMessage(ctx, accountId, body.chatMid, body.text, {
        relatedMessageId: body.relatedMessageId,
        contentMetadata: body.contentMetadata,
      });
      return c.json({ ok: true, message });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/line/:accountId/send-sticker", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{ chatMid?: string; packageId?: string; stickerId?: string }>()
      .catch(() => ({}));
    if (!body.chatMid || !body.packageId || !body.stickerId) {
      return c.json({ ok: false, error: "chatMid, packageId, and stickerId are required" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const message = await sendLineStickerMessage(
        ctx,
        accountId,
        body.chatMid,
        body.packageId,
        body.stickerId,
      );
      return c.json({ ok: true, message });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/line/:accountId/send-emoji", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{ chatMid?: string; packageId?: string; sticonId?: string }>()
      .catch(() => ({}));
    if (!body.chatMid || !body.packageId || !body.sticonId) {
      return c.json({ ok: false, error: "chatMid, packageId, and sticonId are required" }, 400);
    }
    try {
      const ctx = makeRuntime(c);
      const message = await sendLineTextMessage(ctx, accountId, body.chatMid, "(emoji)", {
        contentMetadata: {
          REPLACE: JSON.stringify({
            sticon: {
              resources: [{ S: 0, E: 7, productId: body.packageId, sticonId: body.sticonId }],
            },
          }),
        },
      });
      return c.json({ ok: true, message });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/line/:accountId/send-media", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{
        chatMid?: string;
        dataBase64?: string;
        mimeType?: string;
        filename?: string;
        mediaType?: string;
      }>()
      .catch(() => ({}));
    if (!body.chatMid || typeof body.dataBase64 !== "string" || !body.dataBase64) {
      return c.json({ ok: false, error: "chatMid and dataBase64 are required" }, 400);
    }
    if (body.dataBase64.length > MAX_UPLOAD_BASE64_CHARS) {
      return c.json({ ok: false, error: "media payload exceeds 10 MiB limit" }, 413);
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64Bytes(body.dataBase64);
    } catch {
      return c.json({ ok: false, error: "invalid base64 payload" }, 400);
    }
    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      return c.json({ ok: false, error: "media payload exceeds 10 MiB limit" }, 413);
    }
    try {
      const ctx = makeRuntime(c);
      const message = await sendLineMediaMessage(ctx, accountId, body.chatMid, bytes, {
        mimeType: body.mimeType,
        filename: body.filename,
        mediaType: body.mediaType,
      });
      return c.json({ ok: true, message });
    } catch (err) {
      return jsonError(c, err, 502);
    }
  });

  api.post("/line/:accountId/unsendMessage", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req.json<{ messageId?: string }>().catch(() => ({}));
    if (!body.messageId) return c.json({ ok: false, error: "messageId is required" }, 400);
    const ctx = makeRuntime(c);
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      await client.talk.unsendMessage({ messageId: body.messageId });
    } catch (err) {
      return jsonError(c, err, 502);
    }
    await ctx.repo.markMessageRevoked(accountId, body.messageId);
    return c.json({ ok: true });
  });

  api.delete("/line/:accountId/messages/:chatMid/:messageId", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.deleteMessage(c.req.param("accountId"), c.req.param("chatMid"), c.req.param("messageId"));
    return c.json({ ok: true });
  });

  api.post("/line/:accountId/sendChatChecked", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req.json<{ chatMid?: string; lastMessageId?: string }>().catch(() => ({}));
    if (!body.chatMid) return c.json({ ok: false, error: "chatMid is required" }, 400);
    const ctx = makeRuntime(c);
    let lastMessageId = body.lastMessageId;
    if (!lastMessageId) {
      const chat = await ctx.repo.getChat(accountId, body.chatMid);
      lastMessageId = chat?.last_message_id ?? undefined;
    }
    if (lastMessageId) {
      try {
        const { client, account } = await loadAuthenticatedClient(ctx, accountId);
        await client.talk.sendChatChecked({ chatMid: body.chatMid, lastMessageId });
        if (account.mid) {
          await ctx.repo.upsertReadReceipt(accountId, body.chatMid, account.mid, lastMessageId);
        }
      } catch {
        // Still mark local unread count zero
      }
    }
    await ctx.repo.markChatUnreadZero(accountId, body.chatMid);
    return c.json({ ok: true, lastMessageId });
  });

  api.post("/line/:accountId/read-all", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req.json<{ chatMids?: string[] }>().catch(() => ({}));
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const chats = body.chatMids ?? (await repo.listChats(accountId, 100)).map((r) => r.chat_mid);
    for (const chatMid of chats) {
      await repo.markChatUnreadZero(accountId, chatMid);
    }
    return c.json({ ok: true, count: chats.length });
  });

  api.post("/line/:accountId/read-batch", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{ targets?: Array<{ chatMid: string; lastMessageId: string }> }>()
      .catch(() => ({}));
    const targets = body.targets ?? [];
    const repo = new DbRepo(createSqlClient(c.env.DB));
    for (const t of targets) {
      await repo.markChatUnreadZero(accountId, t.chatMid);
    }
    return c.json({ ok: true, count: targets.length });
  });

  api.get("/line/:accountId/getMessageReadRange/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const ids = (c.req.query("ids") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const account = await repo.getAccount(accountId);
    const rows = await repo.listReadReceipts(accountId, chatMid);
    const peerReceipts = rows.filter((r) => r.reader_mid !== account?.mid);
    const receipts: Record<string, { seen?: boolean; readCount?: number; readBy?: string[] }> = {};
    for (const id of ids) {
      const readers = peerReceipts
        .filter((r) => r.last_read_message_id >= id)
        .map((r) => r.reader_mid);
      receipts[id] = {
        seen: readers.length > 0,
        readCount: readers.length,
        readBy: readers,
      };
    }
    return c.json({
      ok: true,
      receipts,
      memberReadWatermarks: peerReceipts.map((r) => ({
        mid: r.reader_mid,
        upTo: r.last_read_message_id,
      })),
    });
  });

  // ─── On-Demand Sync: Poll Operations & SSE Stream ─────────

  api.get("/line/:accountId/fetchOperations", async (c) => {
    const accountId = c.req.param("accountId");
    const cursor = Math.max(0, Number(c.req.query("cursor") ?? "0") || 0);
    const ctx = makeRuntime(c);
    const account = await ctx.repo.getAccount(accountId);
    if (!account) {
      return c.json({ ok: true, cursor, events: [], seq: cursor });
    }

    // Trigger bounded on-demand LINE sync while browser is actively polling.
    if (account.encrypted_auth_token && !account.reauth_required) {
      try {
        await syncAccountOps(ctx, accountId, { timeoutMs: 5_000, limit: 100 });
      } catch {
        // Still drain any locally stored events
      }
    }

    const drained = await ctx.repo.listEventsAfter(accountId, cursor, 100);
    const latestSeq = await ctx.repo.latestEventSeq(accountId);
    return c.json({
      ok: true,
      cursor: drained.cursor,
      events: drained.events,
      seq: latestSeq,
    });
  });

  api.get("/line/:accountId/events/stream", async (c) => {
    const accountId = c.req.param("accountId");
    const ctx = makeRuntime(c);
    const encoder = new TextEncoder();
    const maxCycles = Math.min(3, Math.max(1, Number(c.req.query("cycles") ?? "2") || 2));
    const intervalMs = Math.min(5_000, Math.max(50, Number(c.req.query("intervalMs") ?? "4000") || 4000));

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        try {
          let seq = await ctx.repo.latestEventSeq(accountId);
          send("hello", { seq, mode: "edge" });

          const account = await ctx.repo.getAccount(accountId);
          for (let i = 0; i < maxCycles; i++) {
            if (account?.encrypted_auth_token && !account.reauth_required) {
              try {
                const res = await syncAccountOps(ctx, accountId, { timeoutMs: 4_000, limit: 100 });
                if (res.latestEventSeq > seq) {
                  seq = res.latestEventSeq;
                  send("events", { seq });
                } else {
                  send("heartbeat", { seq });
                }
              } catch {
                send("heartbeat", { seq });
              }
            } else {
              send("heartbeat", { seq });
            }
            if (i < maxCycles - 1) {
              await new Promise((r) => setTimeout(r, intervalMs));
            }
          }
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
      },
    });
  });

  // ─── Contacts, Chat Settings, Announcements, Media, Cache ─

  api.get("/line/:accountId/getContact/:targetMid", async (c) => {
    const accountId = c.req.param("accountId");
    const targetMid = c.req.param("targetMid");
    const ctx = makeRuntime(c);
    const cached = await ctx.repo.getContact(accountId, targetMid);
    if (cached) {
      return c.json({
        ok: true,
        profile: {
          mid: cached.mid,
          userid: "",
          displayName: cached.display_name_override || cached.display_name,
          phoneticName: "",
          pictureStatus: "",
          thumbnailUrl: cached.thumbnail_url ?? "",
          statusMessage: cached.status_message ?? "",
          picturePath: cached.picture_path ?? "",
          musicProfile: "",
          videoProfile: "",
          profileId: "",
        },
      });
    }
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      const raw = (await client.talk.getContact({ mid: targetMid })) as unknown as Record<string, unknown>;
      const picturePath = raw.picturePath ? String(raw.picturePath) : null;
      const thumbnailUrl = picturePath ? profilePictureUrl(picturePath) : "";
      const displayName = String(raw.displayNameOverridden || raw.displayName || targetMid);
      await ctx.repo.upsertContact(accountId, {
        mid: targetMid,
        displayName,
        picturePath,
        thumbnailUrl: thumbnailUrl || null,
        statusMessage: raw.statusMessage ? String(raw.statusMessage) : null,
      });
      return c.json({
        ok: true,
        profile: {
          mid: targetMid,
          userid: "",
          displayName,
          phoneticName: "",
          pictureStatus: "",
          thumbnailUrl,
          statusMessage: String(raw.statusMessage ?? ""),
          picturePath: picturePath ?? "",
          musicProfile: "",
          videoProfile: "",
          profileId: "",
        },
      });
    } catch (err) {
      return jsonError(c, err, 404);
    }
  });

  api.patch("/line/:accountId/updateContactSetting/:mid", async (c) => {
    const body = await c.req.json<{ displayNameOverride?: string | null }>().catch(() => ({}));
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.setContactDisplayNameOverride(
      c.req.param("accountId"),
      c.req.param("mid"),
      body.displayNameOverride ?? null,
    );
    return c.json({ ok: true });
  });

  api.delete("/line/:accountId/contacts/:mid", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.deleteContact(c.req.param("accountId"), c.req.param("mid"));
    return c.json({ ok: true });
  });

  api.get("/line/:accountId/getBlockedContactIds", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const mids = await repo.listBlockedContactMids(c.req.param("accountId"));
    return c.json({ ok: true, mids });
  });

  api.post("/line/:accountId/blockContact/:mid", async (c) => {
    const accountId = c.req.param("accountId");
    const mid = c.req.param("mid");
    const ctx = makeRuntime(c);
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      await client.talk.blockContact({ mid });
    } catch {
      // Update local state even in offline/test environments
    }
    await ctx.repo.setContactBlocked(accountId, mid, true);
    return c.json({ ok: true });
  });

  api.delete("/line/:accountId/unblockContact/:mid", async (c) => {
    const accountId = c.req.param("accountId");
    const mid = c.req.param("mid");
    const ctx = makeRuntime(c);
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      await client.talk.unblockContact({ mid });
    } catch {
      // Update local state
    }
    await ctx.repo.setContactBlocked(accountId, mid, false);
    return c.json({ ok: true });
  });

  api.get("/line/:accountId/chat-locks", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    return c.json({ ok: true, chatMids: await repo.listLockedChatMids(c.req.param("accountId")) });
  });

  api.put("/line/:accountId/chat-locks/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const body = await c.req.json<{ locked?: boolean }>().catch(() => ({}));
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.setChatLocked(accountId, chatMid, Boolean(body.locked));
    return c.json({
      ok: true,
      locked: Boolean(body.locked),
      chatMids: await repo.listLockedChatMids(accountId),
    });
  });

  api.post("/line/:accountId/chats/:chatMid/leave", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const ctx = makeRuntime(c);
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      await client.talk.deleteSelfFromChat({ request: { chatMid } });
    } catch {
      // Proceed to remove local chat cache
    }
    await ctx.repo.deleteChat(accountId, chatMid);
    return c.json({ ok: true });
  });

  api.get("/line/:accountId/getChatRoomAnnouncements/:chatMid", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const ctx = makeRuntime(c);
    try {
      const { client } = await loadAuthenticatedClient(ctx, accountId);
      const list = (await client.talk.getChatRoomAnnouncements({ chatRoomMid: chatMid })) as Array<
        Record<string, unknown>
      >;
      const data = (list ?? []).map((a) => ({
        announcementSeq: String(a.announcementSeq ?? ""),
        text: String((a.contents as Record<string, unknown> | undefined)?.text ?? ""),
        link: String((a.contents as Record<string, unknown> | undefined)?.link ?? ""),
        creatorMid: String(a.creatorMid ?? ""),
        createdTime: Number(a.createdTime ?? 0),
      }));
      return c.json({ ok: true, data });
    } catch {
      return c.json({ ok: true, data: [] });
    }
  });

  api.get("/line/:accountId/media/:chatMid/:messageId", async (c) => {
    const accountId = c.req.param("accountId");
    const chatMid = c.req.param("chatMid");
    const messageId = c.req.param("messageId");
    if (!VALID_CHAT_MID.test(chatMid) || !isValidMessageId(messageId)) {
      return c.json({ ok: false, error: "invalid media identifier" }, 400);
    }
    const preview = c.req.query("preview") === "1";
    try {
      const ctx = makeRuntime(c);
      const { bytes, contentType } = await fetchLineMessageMedia(ctx, accountId, messageId, preview);
      return new Response(bytes, {
        status: 200,
        headers: buildSafeMediaHeaders(contentType, {
          allowJson: false,
          cacheControl: "private, max-age=86400",
        }),
      });
    } catch (err) {
      return jsonError(c, err, 404);
    }
  });

  api.get("/line/:accountId/vyline/cache", async (c) => {
    const repo = new DbRepo(createSqlClient(c.env.DB));
    const contacts = await repo.listContacts(c.req.param("accountId"), 500);
    const profiles: Record<string, unknown> = {};
    for (const ct of contacts) {
      profiles[ct.mid] = {
        mid: ct.mid,
        displayName: ct.display_name_override || ct.display_name,
        thumbnailUrl: ct.thumbnail_url ?? undefined,
        statusMessage: ct.status_message ?? undefined,
        updatedAt: ct.updated_at,
      };
    }
    return c.json({ ok: true, profiles, groups: {} });
  });

  api.get("/line/:accountId/vyline/storage", async (c) => {
    const media = createObjectStore(c.env.MEDIA);
    const [cdn, icons, saved] = await Promise.all([
      media.list("cdn/", 500).catch(() => []),
      media.list("icons/", 500).catch(() => []),
      media.list(`media/${c.req.param("accountId")}/`, 500).catch(() => []),
    ]);
    const sum = (items: Array<{ size: number }>) => items.reduce((a, b) => a + b.size, 0);
    const cdnSize = sum(cdn);
    const iconsSize = sum(icons);
    const savedSize = sum(saved);
    return c.json({
      ok: true,
      vylineTotal: cdnSize + iconsSize + savedSize,
      cacheSize: cdnSize + iconsSize,
      savedMediaSize: savedSize,
      cache: { cdn: cdnSize, icons: iconsSize },
      savedMedia: { image: savedSize, video: 0, audio: 0, file: 0 },
    });
  });

  api.delete("/line/:accountId/vyline/cache", async (c) => {
    const media = createObjectStore(c.env.MEDIA);
    const removed = (await clearMediaPrefix(media, "cdn/")) + (await clearMediaPrefix(media, "icons/"));
    return c.json({ ok: true, removed });
  });

  api.delete("/line/:accountId/vyline/cache/cdn", async (c) => {
    const removed = await clearMediaPrefix(createObjectStore(c.env.MEDIA), "cdn/");
    return c.json({ ok: true, removed });
  });

  api.delete("/line/:accountId/vyline/cache/icons", async (c) => {
    const removed = await clearMediaPrefix(createObjectStore(c.env.MEDIA), "icons/");
    return c.json({ ok: true, removed });
  });

  api.delete("/line/:accountId/vyline/saved-media", async (c) => {
    const removed = await clearMediaPrefix(
      createObjectStore(c.env.MEDIA),
      `media/${c.req.param("accountId")}/`,
    );
    return c.json({ ok: true, removed });
  });

  api.get("/line/:accountId/getEditNotice/:chatMid", (c) =>
    c.json({ ok: true, count: 0 }),
  );
  api.get("/line/:accountId/getMessageHistory/:chatMid/:messageId", (c) =>
    c.json({ ok: true, history: [] }),
  );
  api.get("/line/:accountId/feature-locks", (c) =>
    c.json({
      ok: true,
      locks: { createGroupBanned: false, createGroupBannedAt: null, createGroupBannedReason: null },
    }),
  );
  api.get("/line/:accountId/square/status", (c) => c.json({ ok: true, enabled: false }));
  api.get("/line/:accountId/stickers", (c) =>
    c.json({ ok: true, stickerPacks: [], emojiPacks: [] }),
  );
  api.get("/line/:accountId/getChatMembers/:chatMid", (c) =>
    c.json({ ok: true, chatMid: c.req.param("chatMid"), members: [], fromCache: true }),
  );
  api.get("/line/:accountId/restore/status", (c) =>
    c.json({ ok: true, desktopInstalled: false, keysFileExists: false }),
  );

  // ─── CDN Proxy (R2-backed) ────────────────────────────────

  api.get("/cdn/line", async (c) => {
    const targetUrl = c.req.query("u") ?? c.req.query("url") ?? "";
    return proxyLineCdn(
      targetUrl,
      createObjectStore(c.env.MEDIA),
      c.env.LINE_FETCH ?? globalThis.fetch.bind(globalThis),
    );
  });

  // ─── Web Push Subscriptions ───────────────────────────────

  api.get("/push/:accountId/vapid-public-key", (c) =>
    c.json({ ok: false, error: "Web Push VAPID is not configured in Edge mode" }, 501),
  );

  api.post("/push/:accountId/subscribe", async (c) => {
    const accountId = c.req.param("accountId");
    const body = await c.req
      .json<{
        endpoint?: string;
        keys?: { p256dh?: string; auth?: string };
        hideContent?: boolean;
        mutedChatIds?: string[];
      }>()
      .catch(() => null);
    if (!body?.endpoint || !body.endpoint.startsWith("https://") || !body.keys?.p256dh || !body.keys?.auth) {
      return c.json({ ok: false, error: "invalid push subscription" }, 422);
    }
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.upsertPushSubscription({
      id: await sha256Hex(body.endpoint),
      accountId,
      endpoint: body.endpoint,
      subscriptionJson: JSON.stringify(body),
      hideContent: body.hideContent ?? true,
      mutedChatIds: Array.isArray(body.mutedChatIds) ? body.mutedChatIds.slice(0, 500) : [],
    });
    return c.json({ ok: true });
  });

  api.post("/push/:accountId/unsubscribe", async (c) => {
    const body = await c.req.json<{ endpoint?: string }>().catch(() => null);
    if (!body?.endpoint) return c.json({ ok: false, error: "invalid endpoint" }, 422);
    const repo = new DbRepo(createSqlClient(c.env.DB));
    await repo.deletePushSubscription(c.req.param("accountId"), body.endpoint);
    return c.json({ ok: true });
  });

  // ─── Edge Mode Feature Status / Desktop-Only Stubs ────────

  api.all("/tailscale/*", (c) =>
    c.json({
      ok: true,
      available: false,
      running: false,
      connected: false,
      mode: "edge",
      message: "Tailscale sidecar is disabled in Vyline Edge mode.",
    }),
  );

  api.get("/updater/capability", (c) => c.json({ ok: true, canLaunchInstaller: false }));

  api.get("/debug/health", (c) =>
    c.json({
      ok: true,
      mode: "edge",
      uptime: 0,
      memory: { rssBytes: 0, heapUsedBytes: 0, externalBytes: 0, arrayBuffersBytes: 0 },
      cpu: { userSeconds: 0, systemSeconds: 0 },
    }),
  );

  api.get("/diagnostics/:mid/status", (c) =>
    c.json({
      ok: true,
      status: {
        enabled: false,
        retentionDays: 7,
        level: "info",
        allowAutoShare: false,
        sizeBytes: 0,
        entryCount: 0,
      },
    }),
  );

  return api;
}

export function createEdgeApp(): Hono<{ Bindings: VylineEnv }> {
  const app = new Hono<{ Bindings: VylineEnv }>();

  app.use("*", passcodeGateMiddleware);
  registerPasscodeRoutes(app);

  app.get("/healthz", async (c) => {
    let backgroundSyncEnabled = false;
    try {
      const repo = new DbRepo(createSqlClient(c.env.DB));
      backgroundSyncEnabled = await repo.getBackgroundSyncEnabled();
    } catch {
      // Allow healthz to respond even if DB hasn't been initialized yet
    }
    return c.json({
      ok: true,
      mode: "edge",
      backgroundSyncEnabled,
      cronProvisioned: isCronProvisioned(c.env),
    });
  });

  const apiRouter = buildApiRouter();
  app.route("/api", apiRouter);
  // Also support legacy unprefixed CDN path
  app.get("/cdn/line", async (c) => {
    const targetUrl = c.req.query("u") ?? c.req.query("url") ?? "";
    return proxyLineCdn(
      targetUrl,
      createObjectStore(c.env.MEDIA),
      c.env.LINE_FETCH ?? globalThis.fetch.bind(globalThis),
    );
  });

  // Fallback to StaticAssetBundle (Vyline Web SPA)
  app.all("*", async (c) => {
    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return c.text("Not Found", 404);
  });

  return app;
}
