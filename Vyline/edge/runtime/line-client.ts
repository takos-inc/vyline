// Edge-native LINE protocol service built on @vyline/protocol (pure Web-standard ESM).
// All ephemeral login handshakes live in KV (encrypted) and durable sessions/E2EE keys live in SQLite (encrypted).

import { BaseClient, type Device } from "../../packages/protocol/stack/base/core/mod.js";
import { isV3Support } from "../../packages/protocol/stack/base/core/utils/devices.js";
import { getRSACrypto } from "../../packages/protocol/stack/base/login/rsa-verify.js";
import { parseAuthTokenInput } from "../../packages/protocol/stack/base/request/auth_token.js";
import type {
  Chat,
  ChatKind,
  EmailPollResponse,
  LineProfile,
  Message,
  MessageContentMeta,
  QrPollResponse,
} from "../../packages/types/src/index.js";
import { Buffer } from "../shims/buffer.js";
import { randomInt } from "../shims/crypto.js";
import type { KvClient, ObjectStoreClient, SqlClient, VylineEnv } from "./bindings.js";
import { CryptoStore } from "./crypto-store.js";
import { DbRepo, rowToChat, rowToMessage, type AccountRow } from "./db-repo.js";
import { SqliteProtocolStorage } from "./storage.js";

const VALID_DEVICES = new Set<Device>([
  "IOSIPAD",
  "IOS",
  "ANDROIDSECONDARY",
  "DESKTOPWIN",
  "DESKTOPMAC",
]);

const QR_KV_TTL_SECONDS = 600;
const EMAIL_KV_TTL_SECONDS = 600;
const PROFILE_CDN_BASE = "https://profile.line-scdn.net";

export function resolveDevice(raw?: string | null): Device {
  const upper = (raw ?? "IOSIPAD").trim().toUpperCase() as Device;
  return VALID_DEVICES.has(upper) ? upper : "IOSIPAD";
}

export function profilePictureUrl(picturePath?: string | null): string {
  if (!picturePath) return "";
  if (picturePath.startsWith("http://") || picturePath.startsWith("https://")) {
    return `/api/cdn/line?u=${encodeURIComponent(picturePath)}`;
  }
  const normalized = picturePath.startsWith("/") ? picturePath : `/${picturePath}`;
  return `/api/cdn/line?u=${encodeURIComponent(`${PROFILE_CDN_BASE}${normalized}/preview`)}`;
}

export function chatKindFromMid(mid: string): ChatKind {
  if (mid.startsWith("c")) return "group";
  if (mid.startsWith("r")) return "room";
  if (mid.startsWith("u")) return "direct";
  return "unknown";
}

function contentTypeLabel(raw: unknown): string {
  if (typeof raw === "string") return raw.toUpperCase();
  const map: Record<number, string> = {
    0: "NONE",
    1: "IMAGE",
    2: "VIDEO",
    3: "AUDIO",
    4: "HTML",
    5: "PDF",
    6: "CALL",
    7: "STICKER",
    8: "PRESENCE",
    9: "GIFT",
    10: "GROUPBOARD",
    11: "APPLINK",
    12: "LINK",
    13: "CONTACT",
    14: "FILE",
    15: "LOCATION",
    16: "POSTNOTIFICATION",
    17: "RICH",
    18: "CHATEVENT",
    19: "MUSIC",
    20: "PAYMENT",
    21: "EXTIMAGE",
    22: "FLEX",
  };
  return map[Number(raw)] ?? "NONE";
}

function normalizeProfile(raw: Record<string, unknown>): LineProfile {
  const picturePath = String(raw.picturePath ?? "");
  const thumbnailUrl = picturePath ? profilePictureUrl(picturePath) : "";
  return {
    mid: String(raw.mid ?? ""),
    userid: String(raw.userid ?? ""),
    displayName: String(raw.displayName ?? ""),
    phoneticName: String(raw.phoneticName ?? ""),
    pictureStatus: String(raw.pictureStatus ?? ""),
    thumbnailUrl,
    statusMessage: String(raw.statusMessage ?? ""),
    picturePath,
    musicProfile: String(raw.musicProfile ?? ""),
    videoProfile: String(raw.videoProfile ?? ""),
    profileId: String(raw.profileId ?? ""),
  };
}

function normalizeMessage(
  raw: Record<string, unknown>,
  selfMid: string,
  fallbackChatMid?: string,
): {
  chatMid: string;
  messageId: string;
  senderMid: string;
  contentType: string;
  text: string | null;
  createdTime: number;
  deliveredTime: number;
  metadata: MessageContentMeta | null;
  message: Message;
} {
  const from = String(raw.from ?? "");
  const to = String(raw.to ?? fallbackChatMid ?? "");
  const chatMid = to === selfMid && from ? from : to || from;
  const messageId = String(raw.id ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const contentType = contentTypeLabel(raw.contentType);
  const createdTime = Number(raw.createdTime ?? Date.now());
  const deliveredTime = Number(raw.deliveredTime ?? createdTime);
  const text = typeof raw.text === "string" ? raw.text : null;
  const metadata =
    raw.contentMetadata && typeof raw.contentMetadata === "object"
      ? (raw.contentMetadata as MessageContentMeta)
      : null;
  const isMyMessage = Boolean(selfMid && from === selfMid);
  return {
    chatMid,
    messageId,
    senderMid: from,
    contentType,
    text,
    createdTime,
    deliveredTime,
    metadata,
    message: {
      id: messageId,
      from,
      to: chatMid,
      text,
      contentType,
      createdTime,
      isMyMessage,
      contentMetadata: metadata,
      relatedMessageId: typeof raw.relatedMessageId === "string" ? raw.relatedMessageId : null,
      stickerAnimated: metadata?.STKOPT === "A",
      messageState: "normal",
    },
  };
}

interface QrSessionState {
  authSessionId: string;
  secretBase64: string;
  qrUrl: string;
  nonce: string;
  isV3: boolean;
  deviceMode: Device;
  status: "waiting" | "pending" | "completed" | "expired";
  pincode: string | null;
  createdAt: number;
}

interface EmailSessionState {
  email: string;
  deviceMode: Device;
  verifier: string;
  keynm: string;
  encryptedMessage: string;
  e2eeDataBase64?: string;
  secretBase64?: string;
  cert?: string;
  pincode: string;
  isV3: boolean;
  status: "pending" | "completed" | "failed";
  error: string | null;
  createdAt: number;
}

export interface EdgeRuntimeContext {
  env: VylineEnv;
  sql: SqlClient;
  repo: DbRepo;
  kv: KvClient;
  media: ObjectStoreClient;
  crypto: CryptoStore;
}

export function createBaseLineClient(
  ctx: EdgeRuntimeContext,
  accountId: string,
  deviceMode: Device,
  authToken?: string,
): BaseClient {
  const storage = new SqliteProtocolStorage(ctx.sql, ctx.crypto, accountId);
  const client = new BaseClient({
    device: deviceMode,
    storage,
    fetch: ctx.env.LINE_FETCH ?? globalThis.fetch.bind(globalThis),
  });
  client.config.timeout = 12_000;
  client.config.longTimeout = 15_000;
  if (authToken) {
    client.authToken = authToken;
  }
  return client;
}

async function persistAuthenticatedAccount(
  ctx: EdgeRuntimeContext,
  accountId: string,
  deviceMode: Device,
  client: BaseClient,
  authToken: string,
  opts: {
    refreshToken?: string | null;
    tokenExpireAt?: number | null;
    qrCert?: string | null;
    emailCert?: string | null;
  } = {},
): Promise<LineProfile> {
  client.authToken = authToken;
  const rawProfile = (await client.talk.getProfile()) as unknown as Record<string, unknown>;
  const profile = normalizeProfile(rawProfile);
  client.profile = rawProfile as unknown as BaseClient["profile"];

  const encToken = await ctx.crypto.encrypt(authToken);
  const encRefresh = opts.refreshToken ? await ctx.crypto.encrypt(opts.refreshToken) : undefined;
  const encQrCert = opts.qrCert ? await ctx.crypto.encrypt(opts.qrCert) : undefined;
  const encEmailCert = opts.emailCert ? await ctx.crypto.encrypt(opts.emailCert) : undefined;

  await ctx.repo.upsertAccount({
    accountId,
    mid: profile.mid,
    displayName: profile.displayName,
    picturePath: profile.picturePath || null,
    statusMessage: profile.statusMessage || null,
    deviceMode,
    encryptedAuthToken: encToken,
    encryptedRefreshToken: encRefresh,
    tokenExpireAt: opts.tokenExpireAt ?? undefined,
    encryptedQrCert: encQrCert,
    encryptedEmailCert: encEmailCert,
    active: true,
    reauthRequired: false,
  });

  return profile;
}

export async function loadAuthenticatedClient(
  ctx: EdgeRuntimeContext,
  accountId: string,
): Promise<{ client: BaseClient; account: AccountRow }> {
  const account = await ctx.repo.getAccount(accountId);
  if (!account || !account.encrypted_auth_token) {
    throw new Error(`Account "${accountId}" is not logged in`);
  }
  const authToken = await ctx.crypto.decrypt(account.encrypted_auth_token);
  const device = resolveDevice(account.device_mode);
  const client = createBaseLineClient(ctx, accountId, device, authToken);
  if (account.mid) {
    client.profile = {
      mid: account.mid,
      displayName: account.display_name ?? "",
      picturePath: account.picture_path ?? "",
      statusMessage: account.status_message ?? "",
    } as unknown as BaseClient["profile"];
  }

  // Persist refreshed tokens transparently if LINE rotates access token mid-session.
  client.on("update:authtoken", (nextToken: string) => {
    void (async () => {
      const sealed = await ctx.crypto.encrypt(nextToken);
      await ctx.repo.upsertAccount({
        accountId,
        deviceMode: device,
        encryptedAuthToken: sealed,
        active: true,
        reauthRequired: false,
      });
    })().catch(() => undefined);
  });

  // Proactive token refresh when refresh token is saved and expiry is within configured lead time.
  if (account.encrypted_refresh_token && account.token_expire_at && account.mid) {
    const settings = await ctx.repo.getAccountSettings(account.mid);
    const leadMs = (settings.auth?.tokenRefreshLeadSeconds ?? 7 * 86400) * 1000;
    const expireMs =
      account.token_expire_at < 10_000_000_000
        ? account.token_expire_at * 1000
        : account.token_expire_at;
    if (Date.now() + leadMs >= expireMs) {
      try {
        const refreshToken = await ctx.crypto.decrypt(account.encrypted_refresh_token);
        await client.storage.set("refreshToken", refreshToken);
        await client.auth.tryRefreshToken();
        if (client.authToken) {
          const newExpire = (await client.storage.get("expire")) as number | undefined;
          await ctx.repo.upsertAccount({
            accountId,
            deviceMode: device,
            encryptedAuthToken: await ctx.crypto.encrypt(client.authToken),
            tokenExpireAt: typeof newExpire === "number" ? newExpire : account.token_expire_at,
            active: true,
            reauthRequired: false,
          });
        }
      } catch {
        // Keep current token; caller RPC will surface auth error if truly expired
      }
    }
  }

  return { client, account };
}

// ─── Stateless QR Login (KV-backed across Worker isolates) ───────────────────

function qrKvKey(accountId: string): string {
  return `vyline:qr:${accountId}`;
}

export async function startQrLogin(
  ctx: EdgeRuntimeContext,
  accountId: string,
  deviceOverride?: string,
): Promise<{ qrUrl: string; status: "waiting" }> {
  const device = resolveDevice(deviceOverride ?? ctx.env.VYLINE_DEVICE);
  const client = createBaseLineClient(ctx, accountId, device);
  const sessionRes = await client.loginProcess.createSession();
  const authSessionId = String(sessionRes?.[1] ?? "");
  if (!authSessionId) {
    throw new Error("LINE createSession returned empty authSessionId");
  }

  const isV3 = isV3Support(device);
  let callbackUrl: string;
  let nonce = "";

  if (isV3) {
    const forSecure = await client.loginProcess.createQrCodeForSecure(authSessionId);
    callbackUrl = String(forSecure?.[1] ?? "");
    nonce = String(forSecure?.[4] ?? "");
  } else {
    const qrRes = await client.loginProcess.createQrCode(authSessionId);
    callbackUrl = String(qrRes?.[1] ?? "");
  }

  if (!callbackUrl) {
    throw new Error("LINE createQrCode returned empty callbackUrl");
  }

  const [secret, secretUrl] = client.e2ee.createSqrSecret();
  const qrUrl = callbackUrl + secretUrl;
  const state: QrSessionState = {
    authSessionId,
    secretBase64: Buffer.from(secret).toString("base64"),
    qrUrl,
    nonce,
    isV3,
    deviceMode: device,
    status: "waiting",
    pincode: null,
    createdAt: Date.now(),
  };

  const sealed = await ctx.crypto.encrypt(JSON.stringify(state));
  await ctx.kv.putText(qrKvKey(accountId), sealed, QR_KV_TTL_SECONDS);

  return { qrUrl, status: "waiting" };
}

async function saveQrState(ctx: EdgeRuntimeContext, accountId: string, state: QrSessionState): Promise<void> {
  const sealed = await ctx.crypto.encrypt(JSON.stringify(state));
  await ctx.kv.putText(qrKvKey(accountId), sealed, QR_KV_TTL_SECONDS);
}

async function finalizeQrLogin(
  ctx: EdgeRuntimeContext,
  accountId: string,
  client: BaseClient,
  state: QrSessionState,
): Promise<void> {
  const secretBuf = Buffer.from(state.secretBase64, "base64");
  let authToken: string;
  let refreshToken: string | null = null;
  let expireAt: number | null = null;
  let qrCert: string | null = null;
  let e2eeInfo: unknown;

  if (state.isV3) {
    const response = await client.loginProcess.qrCodeLoginV2ForSecure(
      state.authSessionId,
      state.nonce,
    );
    qrCert = response?.[1] ? String(response[1]) : null;
    const tokenInfo = response?.[3] as Record<number, unknown> | undefined;
    authToken = String(tokenInfo?.[1] ?? response?.[2] ?? "");
    refreshToken = tokenInfo?.[2] ? String(tokenInfo[2]) : null;
    if (typeof tokenInfo?.[3] === "number" && typeof tokenInfo?.[6] === "number") {
      expireAt = tokenInfo[3] + tokenInfo[6];
    }
    e2eeInfo = response?.[10] ?? (response?.[6] as Record<string, unknown> | undefined)?.e2eeInfo;
  } else {
    const response = await client.loginProcess.qrCodeLogin(state.authSessionId);
    qrCert = response?.[1] ? String(response[1]) : null;
    authToken = String(response?.[2] ?? "");
    e2eeInfo = response?.[4];
  }

  if (!authToken) {
    throw new Error("LINE QR login did not return an authToken");
  }

  if (qrCert) {
    await client.loginProcess.registerQrCert(qrCert);
  }
  if (refreshToken) {
    await client.storage.set("refreshToken", refreshToken);
  }
  if (expireAt !== null) {
    await client.storage.set("expire", expireAt);
  }

  let e2eeDecoded: unknown;
  if (e2eeInfo) {
    e2eeDecoded = await client.e2ee.decodeE2EEKeyV1(e2eeInfo, secretBuf).catch(() => undefined);
  }
  client.authToken = authToken;
  if (!e2eeDecoded) {
    await client.e2ee.registerE2EEKeyPair().catch(() => undefined);
  }

  await persistAuthenticatedAccount(ctx, accountId, state.deviceMode, client, authToken, {
    refreshToken,
    tokenExpireAt: expireAt,
    qrCert,
  });

  state.status = "completed";
  state.pincode = null;
  await saveQrState(ctx, accountId, state);
}

export async function pollQrLogin(
  ctx: EdgeRuntimeContext,
  accountId: string,
): Promise<QrPollResponse> {
  const raw = await ctx.kv.getText(qrKvKey(accountId));
  if (!raw) {
    return { ok: true, status: "idle", qrUrl: null, pincode: null };
  }

  let state: QrSessionState;
  try {
    state = JSON.parse(await ctx.crypto.decrypt(raw)) as QrSessionState;
  } catch {
    return { ok: true, status: "expired", qrUrl: null, pincode: null };
  }

  if (state.status === "completed" || state.status === "expired") {
    return {
      ok: true,
      status: state.status,
      qrUrl: state.qrUrl,
      pincode: state.pincode,
    };
  }

  if (Date.now() - state.createdAt > QR_KV_TTL_SECONDS * 1000) {
    state.status = "expired";
    await saveQrState(ctx, accountId, state);
    return { ok: true, status: "expired", qrUrl: state.qrUrl, pincode: null };
  }

  const client = createBaseLineClient(ctx, accountId, state.deviceMode);

  if (state.status === "waiting") {
    try {
      // Short 2-second bounded check so stateless Worker polling stays fast.
      const verified = await client.loginProcess.checkQrCodeVerified(state.authSessionId, 1, 2);
      if (!verified) {
        return { ok: true, status: "waiting", qrUrl: state.qrUrl, pincode: null };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timeout|timed out|abort|408/i.test(msg)) {
        return { ok: true, status: "waiting", qrUrl: state.qrUrl, pincode: null };
      }
      if (/410|expired|NOT_FOUND/i.test(msg)) {
        state.status = "expired";
        await saveQrState(ctx, accountId, state);
        return { ok: true, status: "expired", qrUrl: state.qrUrl, pincode: null };
      }
      return { ok: false, error: msg };
    }

    // QR scanned! Try saved QR cert first, else request a 6-digit PIN code.
    try {
      const savedCert = await client.loginProcess.getQrCert();
      if (!savedCert) throw new Error("No saved QR cert");
      await client.loginProcess.verifyCertificate(state.authSessionId, savedCert);
      await finalizeQrLogin(ctx, accountId, client, state);
      return { ok: true, status: "completed", qrUrl: state.qrUrl, pincode: null };
    } catch {
      const pinRes = await client.loginProcess.createPinCode(state.authSessionId);
      const pincode = String(pinRes?.[1] ?? "");
      state.status = "pending";
      state.pincode = pincode;
      await saveQrState(ctx, accountId, state);
      return { ok: true, status: "pending", qrUrl: state.qrUrl, pincode };
    }
  }

  // state.status === "pending": wait for user to enter PIN code on phone
  try {
    const pinOk = await client.loginProcess.checkPinCodeVerified(state.authSessionId, 1, 2);
    if (!pinOk) {
      return { ok: true, status: "pending", qrUrl: state.qrUrl, pincode: state.pincode };
    }
    await finalizeQrLogin(ctx, accountId, client, state);
    return { ok: true, status: "completed", qrUrl: state.qrUrl, pincode: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timeout|timed out|abort|408/i.test(msg)) {
      return { ok: true, status: "pending", qrUrl: state.qrUrl, pincode: state.pincode };
    }
    if (/410|expired|NOT_FOUND/i.test(msg)) {
      state.status = "expired";
      await saveQrState(ctx, accountId, state);
      return { ok: true, status: "expired", qrUrl: state.qrUrl, pincode: null };
    }
    return { ok: false, error: msg };
  }
}

// ─── Token Login ─────────────────────────────────────────────────────────────

export async function loginWithToken(
  ctx: EdgeRuntimeContext,
  accountId: string,
  rawAuthToken: string,
  deviceOverride?: string,
): Promise<{ ok: true; accountId: string; profile: LineProfile }> {
  const device = resolveDevice(deviceOverride ?? ctx.env.VYLINE_DEVICE);
  const parsed = parseAuthTokenInput(rawAuthToken);
  const client = createBaseLineClient(ctx, accountId, device, parsed.accessToken);
  if (parsed.refreshToken) {
    await client.storage.set("refreshToken", parsed.refreshToken);
  }
  if (parsed.expire !== undefined) {
    await client.storage.set("expire", parsed.expire);
  }
  const profile = await persistAuthenticatedAccount(
    ctx,
    accountId,
    device,
    client,
    parsed.accessToken,
    {
      refreshToken: parsed.refreshToken ?? null,
      tokenExpireAt: parsed.expire ?? null,
    },
  );
  return { ok: true, accountId, profile };
}

// ─── Stateless Email Login (KV-backed) ───────────────────────────────────────

function emailKvKey(accountId: string): string {
  return `vyline:email:${accountId}`;
}

export async function startEmailLogin(
  ctx: EdgeRuntimeContext,
  accountId: string,
  email: string,
  password: string,
  deviceOverride?: string,
): Promise<{ status: "pending" | "completed"; pincode: string | null }> {
  const device = resolveDevice(deviceOverride ?? ctx.env.VYLINE_DEVICE);
  const client = createBaseLineClient(ctx, accountId, device);
  const rsaKey = await client.loginProcess.getRSAKeyInfo();
  const message =
    String.fromCharCode(rsaKey.sessionKey.length) +
    rsaKey.sessionKey +
    String.fromCharCode(email.length) +
    email +
    String.fromCharCode(password.length) +
    password;

  const pincode = String(randomInt(100000, 1000000));
  const [secret, secretPK] = client.e2ee.createSqrSecret(true);
  const e2eeData = client.e2ee.encryptAESECB(
    client.e2ee.getSHA256Sum(pincode),
    Buffer.from(secretPK, "base64"),
  );
  const encryptedMessage = getRSACrypto(message, rsaKey).credentials;
  const cert = await client.loginProcess.getCert(email);
  const isV3 = isV3Support(device);

  // Trigger initial login step via Login internal helper (call Thrift endpoint directly through request client).
  const methodName = isV3 ? "loginV2" : "loginZ";
  const path = device === "ANDROID" || device === "ANDROIDSECONDARY" ? "/api/v4p/rs" : "/api/v3p/rs";
  const response = (await client.request.request(
    [
      [
        12,
        2,
        [
          [8, 1, 2],
          [8, 2, 1],
          [11, 3, rsaKey.keynm],
          [11, 4, encryptedMessage],
          [2, 5, 0],
          [11, 6, ""],
          [11, 7, device],
          [11, 8, cert],
          [11, 9, undefined],
          [11, 10, e2eeData],
          [8, 11, 1],
          [11, 12, "Vyline Edge"],
        ],
      ],
    ],
    methodName,
    3,
    isV3 ? false : "LoginResult",
    path,
  )) as Record<string | number, unknown>;

  const immediateToken = isV3
    ? (response?.[9] as Record<number, unknown> | undefined)?.[1]
    : response?.authToken;

  if (typeof immediateToken === "string" && immediateToken.length > 0) {
    const refreshToken = isV3
      ? String((response?.[9] as Record<number, unknown> | undefined)?.[2] ?? "") || null
      : null;
    const certOut = isV3 ? (response?.[2] ? String(response[2]) : null) : (response?.certificate ? String(response.certificate) : null);
    if (certOut) await client.loginProcess.registerCert(certOut, email);
    await persistAuthenticatedAccount(ctx, accountId, device, client, immediateToken, {
      refreshToken,
      emailCert: certOut,
    });
    const completedState: EmailSessionState = {
      email,
      deviceMode: device,
      verifier: "",
      keynm: rsaKey.keynm,
      encryptedMessage,
      pincode,
      isV3,
      status: "completed",
      error: null,
      createdAt: Date.now(),
    };
    await ctx.kv.putText(
      emailKvKey(accountId),
      await ctx.crypto.encrypt(JSON.stringify(completedState)),
      EMAIL_KV_TTL_SECONDS,
    );
    return { status: "completed", pincode: null };
  }

  const verifier = String(isV3 ? response?.[3] ?? "" : response?.verifier ?? "");
  const displayPin = String((!isV3 && response?.pinCode) ? response.pinCode : pincode);
  const state: EmailSessionState = {
    email,
    deviceMode: device,
    verifier,
    keynm: rsaKey.keynm,
    encryptedMessage,
    e2eeDataBase64: Buffer.from(e2eeData).toString("base64"),
    secretBase64: Buffer.from(secret).toString("base64"),
    cert,
    pincode: displayPin,
    isV3,
    status: "pending",
    error: null,
    createdAt: Date.now(),
  };
  await ctx.kv.putText(
    emailKvKey(accountId),
    await ctx.crypto.encrypt(JSON.stringify(state)),
    EMAIL_KV_TTL_SECONDS,
  );
  return { status: "pending", pincode: displayPin };
}

export async function pollEmailLogin(
  ctx: EdgeRuntimeContext,
  accountId: string,
): Promise<EmailPollResponse> {
  const raw = await ctx.kv.getText(emailKvKey(accountId));
  if (!raw) {
    return { ok: true, status: "idle", pincode: null, error: null };
  }
  const state = JSON.parse(await ctx.crypto.decrypt(raw)) as EmailSessionState;
  if (state.status !== "pending") {
    return { ok: true, status: state.status, pincode: state.pincode, error: state.error };
  }

  const client = createBaseLineClient(ctx, accountId, state.deviceMode);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    const res = await client.fetch(`https://${client.request.endpoint}/LF1`, {
      headers: {
        accept: "application/x-thrift",
        "user-agent": client.request.userAgent,
        "x-line-application": client.request.systemType,
        "x-line-access": state.verifier,
        "x-lal": "ja_JP",
        "x-lpv": "1",
        "x-lhm": "GET",
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    const payload = (await res.json()) as { result?: { metadata?: Record<string, string> } };
    const metadata = payload?.result?.metadata;
    if (!metadata || !state.secretBase64) {
      return { ok: true, status: "pending", pincode: state.pincode, error: null };
    }

    const secretBuf = Buffer.from(state.secretBase64, "base64");
    await client.e2ee.decodeE2EEKeyV1(metadata, secretBuf);
    const deviceSecret = client.e2ee.encryptDeviceSecret(
      Buffer.from(metadata.publicKey!, "base64"),
      secretBuf,
      Buffer.from(metadata.encryptedKeyChain!, "base64"),
    );
    const e2eeVerifier = String(
      await client.loginProcess.confirmE2EELogin(state.verifier, deviceSecret),
    );
    const methodName = state.isV3 ? "loginV2" : "loginZ";
    const path =
      state.deviceMode === "ANDROID" || state.deviceMode === "ANDROIDSECONDARY"
        ? "/api/v4p/rs"
        : "/api/v3p/rs";
    const finalRes = (await client.request.request(
      [
        [
          12,
          2,
          [
            [8, 1, 1],
            [8, 2, 1],
            [11, 3, state.keynm],
            [11, 4, state.encryptedMessage],
            [2, 5, 0],
            [11, 6, ""],
            [11, 7, state.deviceMode],
            [11, 8, state.cert],
            [11, 9, e2eeVerifier],
            [11, 10, state.e2eeDataBase64 ? Buffer.from(state.e2eeDataBase64, "base64") : undefined],
            [8, 11, 1],
            [11, 12, "Vyline Edge"],
          ],
        ],
      ],
      methodName,
      3,
      state.isV3 ? false : "LoginResult",
      path,
    )) as Record<string | number, unknown>;

    const authToken = String(
      state.isV3
        ? (finalRes?.[9] as Record<number, unknown> | undefined)?.[1] ?? ""
        : finalRes?.authToken ?? "",
    );
    const refreshToken = state.isV3
      ? String((finalRes?.[9] as Record<number, unknown> | undefined)?.[2] ?? "") || null
      : null;
    if (!authToken) {
      throw new Error("Email login confirmation did not return authToken");
    }
    await persistAuthenticatedAccount(ctx, accountId, state.deviceMode, client, authToken, {
      refreshToken,
    });
    state.status = "completed";
    state.pincode = null;
    await ctx.kv.putText(
      emailKvKey(accountId),
      await ctx.crypto.encrypt(JSON.stringify(state)),
      EMAIL_KV_TTL_SECONDS,
    );
    return { ok: true, status: "completed", pincode: null, error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/abort|timeout/i.test(msg)) {
      return { ok: true, status: "pending", pincode: state.pincode, error: null };
    }
    state.status = "failed";
    state.error = msg;
    await ctx.kv.putText(
      emailKvKey(accountId),
      await ctx.crypto.encrypt(JSON.stringify(state)),
      EMAIL_KV_TTL_SECONDS,
    );
    return { ok: true, status: "failed", pincode: null, error: msg };
  }
}

// ─── Bounded On-Demand / Scheduled Operation Sync ────────────────────────────

export async function syncAccountOps(
  ctx: EdgeRuntimeContext,
  accountId: string,
  opts: { timeoutMs?: number; limit?: number } = {},
): Promise<{ operationsApplied: number; nextRevision: number; latestEventSeq: number }> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  let revision = Number(account.ops_revision ?? 0);
  let globalRev = Number(account.global_rev ?? 0);
  let individualRev = Number(account.individual_rev ?? 0);

  const response = (await client.talk.sync({
    revision,
    globalRev,
    individualRev,
    limit: opts.limit ?? 100,
    timeout: opts.timeoutMs ?? 8_000,
  })) as {
    fullSyncResponse?: { nextRevision?: number | bigint };
    operationResponse?: {
      operations?: Array<Record<string, unknown>>;
      globalEvents?: { lastRevision?: number | bigint };
      individualEvents?: { lastRevision?: number | bigint };
    };
  };

  if (response?.fullSyncResponse?.nextRevision !== undefined) {
    revision = Number(response.fullSyncResponse.nextRevision);
  }
  if (response?.operationResponse?.globalEvents?.lastRevision !== undefined) {
    globalRev = Number(response.operationResponse.globalEvents.lastRevision);
  }
  if (response?.operationResponse?.individualEvents?.lastRevision !== undefined) {
    individualRev = Number(response.operationResponse.individualEvents.lastRevision);
  }

  const ops = response?.operationResponse?.operations ?? [];
  let applied = 0;

  for (const op of ops) {
    const opRev = Number(op.revision ?? 0);
    if (opRev > revision) revision = opRev;
    const opType = String(op.type ?? "");

    if (
      (opType === "RECEIVE_MESSAGE" || opType === "SEND_MESSAGE" || opType === "26" || opType === "25") &&
      op.message &&
      typeof op.message === "object"
    ) {
      let rawMsg = op.message as Record<string, unknown>;
      if (rawMsg.chunks) {
        try {
          rawMsg = (await client.e2ee.decryptE2EEMessage(rawMsg as never)) as unknown as Record<string, unknown>;
        } catch {
          // Leave text null if E2EE key is unavailable
        }
      }
      const norm = normalizeMessage(rawMsg, selfMid);
      await ctx.repo.upsertMessage(accountId, {
        chatMid: norm.chatMid,
        messageId: norm.messageId,
        senderMid: norm.senderMid,
        contentType: norm.contentType,
        text: norm.text,
        createdTime: norm.createdTime,
        deliveredTime: norm.deliveredTime,
        metadata: norm.metadata,
      });
      const existingChat = await ctx.repo.getChat(accountId, norm.chatMid);
      await ctx.repo.upsertChat(accountId, {
        chatMid: norm.chatMid,
        name: existingChat?.name ?? norm.chatMid,
        kind: (existingChat?.kind as ChatKind | undefined) ?? chatKindFromMid(norm.chatMid),
        lastMessageId: norm.messageId,
        lastMessageTime: norm.createdTime,
        lastMessagePreview: norm.text ?? `[${norm.contentType}]`,
        unreadCount: norm.message.isMyMessage
          ? (existingChat?.unread_count ?? 0)
          : (existingChat?.unread_count ?? 0) + 1,
      });
      await ctx.repo.appendEvent(accountId, "message", norm.chatMid, {
        kind: "message",
        chatMid: norm.chatMid,
        message: norm.message,
      });
      applied++;
    } else if (opType === "NOTIFIED_DESTROY_MESSAGE" || opType === "DESTROY_MESSAGE" || opType === "133" || opType === "132") {
      const chatMid = String(op.param1 ?? "");
      const messageId = String(op.param2 ?? "");
      if (messageId) {
        await ctx.repo.markMessageRevoked(accountId, messageId);
        await ctx.repo.appendEvent(accountId, "revoke", chatMid, {
          kind: "revoke",
          chatMid,
          messageId,
        });
        applied++;
      }
    } else if (opType === "NOTIFIED_READ_MESSAGE" || opType === "55") {
      const chatMid = String(op.param1 ?? "");
      const readerMid = String(op.param2 ?? "");
      const lastReadMessageId = String(op.param3 ?? "");
      if (chatMid && readerMid && lastReadMessageId) {
        await ctx.repo.upsertReadReceipt(accountId, chatMid, readerMid, lastReadMessageId);
        await ctx.repo.appendEvent(accountId, "read", chatMid, {
          kind: "read",
          chatMid,
        });
        applied++;
      }
    } else if (opType === "NOTIFIED_SEND_REACTION" || opType === "137") {
      const chatMid = String(op.param1 ?? "");
      const messageId = String(op.param2 ?? "");
      if (chatMid && messageId) {
        await ctx.repo.appendEvent(accountId, "reaction", chatMid, {
          kind: "reaction",
          chatMid,
          messageId,
        });
        applied++;
      }
    } else if (opType === "NOTIFIED_UPDATE_CHAT" || opType === "UPDATE_CHAT" || opType === "124") {
      const chatMid = String(op.param1 ?? "");
      if (chatMid) {
        await ctx.repo.appendEvent(accountId, "chat:update", chatMid, {
          kind: "chat:update",
          chatMid,
        });
        applied++;
      }
    }
  }

  await ctx.repo.updateAccountRevisions(accountId, {
    opsRevision: revision,
    globalRev,
    individualRev,
  });
  await ctx.repo.pruneOldEvents(accountId, 500);
  const latestEventSeq = await ctx.repo.latestEventSeq(accountId);
  return { operationsApplied: applied, nextRevision: revision, latestEventSeq };
}

// ─── High-Level Talk RPC Helpers with SQLite Caching ─────────────────────────

export async function refreshChatsFromLine(
  ctx: EdgeRuntimeContext,
  accountId: string,
): Promise<Chat[]> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  const boxRes = (await client.talk.getMessageBoxes({
    messageBoxListRequest: {
      minChatId: "",
      maxChatId: "",
      activeOnly: false,
      messageBoxCountLimit: 100,
      withUnreadCount: true,
      lastMessagesPerMessageBoxCount: 1,
      unreadOnly: false,
    },
  })) as { messageBoxes?: Array<Record<string, unknown>> };

  const boxes = boxRes?.messageBoxes ?? [];
  const groupMids: string[] = [];
  const userMids: string[] = [];

  for (const box of boxes) {
    const id = String(box.id ?? "");
    if (!id) continue;
    if (id.startsWith("c") || id.startsWith("r")) groupMids.push(id);
    else if (id.startsWith("u")) userMids.push(id);
  }

  const chatMeta = new Map<string, { name: string; picturePath?: string; notificationDisabled?: boolean; preventedJoinByTicket?: boolean }>();
  if (groupMids.length > 0) {
    for (let i = 0; i < groupMids.length; i += 50) {
      const res = (await client.talk.getChats({
        chatMids: groupMids.slice(i, i + 50),
        withMembers: false,
        withInvitees: false,
      }).catch(() => ({ chats: [] }))) as { chats?: Array<Record<string, unknown>> };
      for (const ch of res.chats ?? []) {
        const mid = String(ch.chatMid ?? "");
        if (!mid) continue;
        const extra = ch.extra as Record<string, Record<string, unknown>> | undefined;
        chatMeta.set(mid, {
          name: String(ch.chatName ?? mid),
          picturePath: ch.picturePath ? String(ch.picturePath) : undefined,
          notificationDisabled: Boolean(ch.notificationDisabled),
          preventedJoinByTicket: Boolean(extra?.groupExtra?.preventedJoinByTicket),
        });
      }
    }
  }

  if (userMids.length > 0) {
    for (let i = 0; i < userMids.length; i += 50) {
      const contacts = (await client.talk
        .getContacts({ mids: userMids.slice(i, i + 50) })
        .catch(() => [])) as Array<Record<string, unknown>>;
      for (const contact of contacts) {
        const mid = String(contact.mid ?? "");
        if (!mid) continue;
        const displayName = String(contact.displayNameOverridden || contact.displayName || mid);
        const picturePath = contact.picturePath ? String(contact.picturePath) : undefined;
        await ctx.repo.upsertContact(accountId, {
          mid,
          displayName: String(contact.displayName ?? mid),
          picturePath: picturePath ?? null,
          thumbnailUrl: picturePath ? profilePictureUrl(picturePath) : null,
          statusMessage: contact.statusMessage ? String(contact.statusMessage) : null,
          displayNameOverride: contact.displayNameOverridden
            ? String(contact.displayNameOverridden)
            : null,
        });
        chatMeta.set(mid, { name: displayName, picturePath });
      }
    }
  }

  for (const box of boxes) {
    const chatMid = String(box.id ?? "");
    if (!chatMid) continue;
    const meta = chatMeta.get(chatMid);
    const lastMessages = (box.lastMessages as Array<Record<string, unknown>> | undefined) ?? [];
    const lastRaw = lastMessages[0];
    let lastPreview: string | null = null;
    let lastTime = Number(box.lastDeliveredTime ?? 0);
    let lastMsgId = box.lastDeliveredMessageId ? String(box.lastDeliveredMessageId) : null;

    if (lastRaw) {
      let dec = lastRaw;
      if (dec.chunks) {
        dec = (await client.e2ee.decryptE2EEMessage(dec as never).catch(() => dec)) as Record<string, unknown>;
      }
      const norm = normalizeMessage(dec, selfMid, chatMid);
      lastMsgId = norm.messageId;
      lastTime = Math.max(lastTime, norm.createdTime);
      lastPreview = norm.text ?? `[${norm.contentType}]`;
      await ctx.repo.upsertMessage(accountId, {
        chatMid,
        messageId: norm.messageId,
        senderMid: norm.senderMid,
        contentType: norm.contentType,
        text: norm.text,
        createdTime: norm.createdTime,
        deliveredTime: norm.deliveredTime,
        metadata: norm.metadata,
      });
    }

    await ctx.repo.upsertChat(accountId, {
      chatMid,
      name: meta?.name ?? (chatMid === selfMid ? account.display_name || "Keep Memo" : chatMid),
      kind: chatKindFromMid(chatMid),
      thumbnailUrl: meta?.picturePath ? profilePictureUrl(meta.picturePath) : null,
      lastMessageId: lastMsgId,
      lastMessageTime: lastTime,
      lastMessagePreview: lastPreview,
      unreadCount: Number(box.unreadCount ?? 0),
      notificationDisabled: meta?.notificationDisabled ?? false,
      preventedJoinByTicket: meta?.preventedJoinByTicket ?? false,
      isSelf: chatMid === selfMid,
    });
  }

  const rows = await ctx.repo.listChats(accountId, 200);
  return rows.map(rowToChat);
}

export async function refreshMessagesFromLine(
  ctx: EdgeRuntimeContext,
  accountId: string,
  chatMid: string,
  limit = 30,
  beforeDeliveredTime?: number,
): Promise<Message[]> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  const endTime = beforeDeliveredTime && beforeDeliveredTime > 0 ? beforeDeliveredTime : Date.now();
  const rawList = (await client.talk.getPreviousMessagesV2WithRequest({
    request: {
      messageBoxId: chatMid,
      endMessageId: { deliveredTime: endTime, messageId: 0 },
      messagesCount: Math.min(100, Math.max(1, limit)),
      withReadCount: true,
    },
  })) as Array<Record<string, unknown>>;

  for (const item of rawList ?? []) {
    let dec = item;
    if (dec.chunks) {
      dec = (await client.e2ee.decryptE2EEMessage(dec as never).catch(() => dec)) as Record<string, unknown>;
    }
    const norm = normalizeMessage(dec, selfMid, chatMid);
    await ctx.repo.upsertMessage(accountId, {
      chatMid,
      messageId: norm.messageId,
      senderMid: norm.senderMid,
      contentType: norm.contentType,
      text: norm.text,
      createdTime: norm.createdTime,
      deliveredTime: norm.deliveredTime,
      metadata: norm.metadata,
    });
  }

  const rows = await ctx.repo.listMessages(accountId, chatMid, limit, beforeDeliveredTime);
  return rows.reverse().map((r) => rowToMessage(r, selfMid));
}

export async function sendLineTextMessage(
  ctx: EdgeRuntimeContext,
  accountId: string,
  chatMid: string,
  text: string,
  opts: { relatedMessageId?: string; contentMetadata?: Record<string, string> } = {},
): Promise<Message> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  const sentRaw = (await client.talk.sendMessage({
    to: chatMid,
    text,
    contentType: "NONE",
    contentMetadata: opts.contentMetadata ?? {},
    relatedMessageId: opts.relatedMessageId,
  })) as unknown as Record<string, unknown>;

  const norm = normalizeMessage(
    { ...sentRaw, from: sentRaw.from ?? selfMid, to: chatMid, text: sentRaw.text ?? text },
    selfMid,
    chatMid,
  );
  await ctx.repo.upsertMessage(accountId, {
    chatMid,
    messageId: norm.messageId,
    senderMid: norm.senderMid,
    contentType: norm.contentType,
    text: norm.text,
    createdTime: norm.createdTime,
    deliveredTime: norm.deliveredTime,
    metadata: norm.metadata,
  });
  const existingChat = await ctx.repo.getChat(accountId, chatMid);
  await ctx.repo.upsertChat(accountId, {
    chatMid,
    name: existingChat?.name ?? chatMid,
    kind: (existingChat?.kind as ChatKind | undefined) ?? chatKindFromMid(chatMid),
    lastMessageId: norm.messageId,
    lastMessageTime: norm.createdTime,
    lastMessagePreview: norm.text,
    unreadCount: 0,
  });
  return norm.message;
}

export async function sendLineStickerMessage(
  ctx: EdgeRuntimeContext,
  accountId: string,
  chatMid: string,
  packageId: string,
  stickerId: string,
): Promise<Message> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  const contentMetadata = {
    STKPKGID: packageId,
    STKID: stickerId,
    STKVER: "1",
  };
  const sentRaw = (await client.talk.sendMessage({
    to: chatMid,
    contentType: "STICKER",
    contentMetadata,
  })) as unknown as Record<string, unknown>;
  const norm = normalizeMessage(
    { ...sentRaw, from: sentRaw.from ?? selfMid, to: chatMid, contentType: "STICKER", contentMetadata },
    selfMid,
    chatMid,
  );
  await ctx.repo.upsertMessage(accountId, {
    chatMid,
    messageId: norm.messageId,
    senderMid: norm.senderMid,
    contentType: "STICKER",
    text: null,
    createdTime: norm.createdTime,
    deliveredTime: norm.deliveredTime,
    metadata: contentMetadata,
  });
  return norm.message;
}

const SAFE_R2_ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_R2_MESSAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertSafeMediaKeyParts(accountId: string, messageId: string): void {
  if (
    !SAFE_R2_ACCOUNT_ID.test(accountId) ||
    accountId.includes("..") ||
    !SAFE_R2_MESSAGE_ID.test(messageId) ||
    messageId.includes("..")
  ) {
    throw new Error("Invalid media key segment");
  }
}

export async function sendLineMediaMessage(
  ctx: EdgeRuntimeContext,
  accountId: string,
  chatMid: string,
  bytes: Uint8Array,
  opts: { mimeType?: string; filename?: string; mediaType?: string } = {},
): Promise<Message> {
  const { client, account } = await loadAuthenticatedClient(ctx, accountId);
  const selfMid = account.mid ?? "";
  const mime = opts.mimeType ?? "application/octet-stream";
  const kind = (
    opts.mediaType ??
    (mime.startsWith("image/") ? "image" : mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "file")
  ) as "image" | "video" | "audio" | "file";
  const blob = new Blob([bytes], { type: mime });
  const uploaded = await client.obs.uploadObjTalk(chatMid, kind, blob, undefined, opts.filename);

  const rawMsgId = uploaded.objId || `media-${Date.now()}`;
  const msgId =
    SAFE_R2_MESSAGE_ID.test(rawMsgId) && !rawMsgId.includes("..") ? rawMsgId : `media-${Date.now()}`;
  assertSafeMediaKeyParts(accountId, msgId);
  const contentType = kind.toUpperCase();
  // Cache uploaded media in R2 for instant local preview
  await ctx.media
    .putBytes(`media/${accountId}/${msgId}`, bytes, mime)
    .catch(() => undefined);

  const now = Date.now();
  await ctx.repo.upsertMessage(accountId, {
    chatMid,
    messageId: msgId,
    senderMid: selfMid,
    contentType,
    text: null,
    createdTime: now,
    deliveredTime: now,
    metadata: { FILE_NAME: opts.filename, FILE_SIZE: String(bytes.byteLength) },
  });
  return {
    id: msgId,
    from: selfMid,
    to: chatMid,
    text: null,
    contentType,
    createdTime: now,
    isMyMessage: true,
    contentMetadata: { FILE_NAME: opts.filename, FILE_SIZE: String(bytes.byteLength) },
    messageState: "normal",
  };
}

export async function fetchLineMessageMedia(
  ctx: EdgeRuntimeContext,
  accountId: string,
  messageId: string,
  preview: boolean,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  assertSafeMediaKeyParts(accountId, messageId);
  const key = `media/${accountId}/${messageId}${preview ? ":preview" : ""}`;
  const cached = await ctx.media.getBytes(key);
  if (cached) {
    return { bytes: cached.bytes, contentType: cached.contentType };
  }
  const { client } = await loadAuthenticatedClient(ctx, accountId);
  const file = await client.obs.downloadMessageData({ messageId, isPreview: preview });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const contentType = file.type || "application/octet-stream";
  await ctx.media.putBytes(key, bytes, contentType).catch(() => undefined);
  return { bytes, contentType };
}
