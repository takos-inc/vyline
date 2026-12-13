// Optional ACCESS_PASSCODE gate for private Vyline Edge deployments.
// Uses WebCrypto HMAC-SHA-256 signed HttpOnly SameSite=Lax cookies, constant-time comparison,
// strict open-redirect protection, safe cookie decoding, and KV-backed brute-force throttling.

import type { Context, Next } from "../../backend/node_modules/hono/dist/index.js";
import { createKvClient, type VylineEnv } from "./bindings.js";
import { sha256Hex } from "./crypto-store.js";

const COOKIE_NAME = "vyline_edge_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 days
const MAX_FAILED_ATTEMPTS = 10;
const LOCKOUT_WINDOW_SECONDS = 15 * 60; // 15 minutes
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const textEncoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeEqualStrings(a: string, b: string): boolean {
  const ab = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const len = Math.max(ab.byteLength, bb.byteLength);
  let diff = ab.byteLength ^ bb.byteLength;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(`vyline-passcode-v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, textEncoder.encode(payload));
  return toHex(new Uint8Array(sig));
}

export function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(trimmed.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function signSessionToken(
  passcode: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const exp = nowSec + SESSION_TTL_SECONDS;
  const nonceBytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(nonceBytes);
  const payload = `${exp}.${toHex(nonceBytes)}`;
  const sig = await hmacHex(passcode, payload);
  return `${payload}.${sig}`;
}

export async function verifySessionToken(
  passcode: string,
  token: string | null,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  if (!expStr || !nonce || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowSec) return false;
  const expected = await hmacHex(passcode, `${expStr}.${nonce}`);
  return constantTimeEqualStrings(sig, expected);
}

export function sanitizeNextPath(raw: string | undefined): string {
  if (!raw || typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    CONTROL_CHAR_RE.test(trimmed)
  ) {
    return "/";
  }
  try {
    const u = new URL(trimmed, "https://vyline.invalid");
    if (u.origin !== "https://vyline.invalid") return "/";
    const normalized = `${u.pathname}${u.search}${u.hash}`;
    if (!normalized.startsWith("/") || normalized.startsWith("//")) return "/";
    return normalized;
  } catch {
    return "/";
  }
}

function clientIpIdentifier(c: Context<{ Bindings: VylineEnv }>): string {
  const cfIp = c.req.header("cf-connecting-ip")?.trim();
  return cfIp || "unknown";
}

interface ThrottleState {
  count: number;
  windowStart: number;
}

async function throttleKey(c: Context<{ Bindings: VylineEnv }>, passcode: string): Promise<string> {
  return `vyline:passcode-fail:${await sha256Hex(`${passcode}\0${clientIpIdentifier(c)}`)}`;
}

async function isRateLimited(
  c: Context<{ Bindings: VylineEnv }>,
  passcode: string,
): Promise<boolean> {
  if (!c.env.KV) return false;
  try {
    const kv = createKvClient(c.env.KV);
    const raw = await kv.getText(await throttleKey(c, passcode));
    if (!raw) return false;
    const state = JSON.parse(raw) as ThrottleState;
    if (Date.now() - state.windowStart > LOCKOUT_WINDOW_SECONDS * 1000) {
      return false;
    }
    return state.count >= MAX_FAILED_ATTEMPTS;
  } catch {
    return false;
  }
}

async function recordFailedAttempt(
  c: Context<{ Bindings: VylineEnv }>,
  passcode: string,
): Promise<number> {
  if (!c.env.KV) return 1;
  try {
    const kv = createKvClient(c.env.KV);
    const key = await throttleKey(c, passcode);
    const raw = await kv.getText(key);
    const now = Date.now();
    let next: ThrottleState = { count: 1, windowStart: now };
    if (raw) {
      const prev = JSON.parse(raw) as ThrottleState;
      if (now - prev.windowStart <= LOCKOUT_WINDOW_SECONDS * 1000) {
        next = { count: prev.count + 1, windowStart: prev.windowStart };
      }
    }
    await kv.putText(key, JSON.stringify(next), LOCKOUT_WINDOW_SECONDS);
    return next.count;
  } catch {
    return 1;
  }
}

async function clearFailedAttempts(
  c: Context<{ Bindings: VylineEnv }>,
  passcode: string,
): Promise<void> {
  if (!c.env.KV) return;
  try {
    const kv = createKvClient(c.env.KV);
    await kv.delete(await throttleKey(c, passcode));
  } catch {
    // ignore
  }
}

function renderUnlockHtml(nextPath: string, errorMessage?: string): string {
  const escapedNext = nextPath.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const escapedError = errorMessage
    ? errorMessage.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : "";
  const errBlock = escapedError ? `<p class="error" role="alert">${escapedError}</p>` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Vyline: Passcode Required</title>
  <style>
    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:16px; font-family:system-ui,-apple-system,sans-serif; background:#0f172a; color:#f8fafc; }
    .card { width:100%; max-width:360px; padding:28px; border-radius:16px; background:#1e293b; box-shadow:0 20px 50px rgba(0,0,0,.35); }
    .sr-only { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
    h1 { margin:0 0 8px; font-size:20px; }
    p.desc { margin:0 0 20px; font-size:13px; color:#cbd5e1; line-height:1.5; }
    p.error { margin:0 0 14px; padding:10px 12px; border-radius:10px; border:1px solid rgba(252,165,165,.35); background:rgba(127,29,29,.35); color:#fca5a5; font-size:13px; line-height:1.45; }
    input { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:10px; border:1px solid #475569; background:#0f172a; color:#f8fafc; font-size:15px; margin-bottom:14px; }
    input:focus-visible, button:focus-visible { outline:2px solid #38bdf8; outline-offset:2px; }
    button { width:100%; padding:11px; border:0; border-radius:10px; background:#06c755; color:#052e16; font-weight:700; font-size:15px; cursor:pointer; }
    button:hover { background:#05b04c; }
  </style>
</head>
<body>
  <form class="card" method="post" action="/_vyline/unlock">
    <h1>Vyline</h1>
    <p class="desc">Enter your access passcode to unlock.<br />パスコードを入力してロックを解除してください。</p>
    ${errBlock}
    <input type="hidden" name="next" value="${escapedNext}" />
    <label class="sr-only" for="vyline-passcode">Access passcode</label>
    <input id="vyline-passcode" type="password" name="passcode" placeholder="Passcode" autocomplete="current-password" autofocus required />
    <button type="submit">Unlock</button>
  </form>
</body>
</html>`;
}

export function buildCookieHeader(
  token: string,
  isHttps: boolean,
  maxAge = SESSION_TTL_SECONDS,
): string {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export async function passcodeGateMiddleware(
  c: Context<{ Bindings: VylineEnv }>,
  next: Next,
): Promise<Response | void> {
  const passcode = c.env.ACCESS_PASSCODE?.trim() ?? "";
  if (!passcode) {
    return next();
  }

  const pathname = new URL(c.req.url).pathname;
  if (pathname === "/healthz" || pathname === "/_vyline/unlock" || pathname === "/_vyline/logout") {
    return next();
  }

  // Allow direct header verification for scripted API access (with brute-force throttling)
  const headerPasscode = c.req.header("x-vyline-passcode");
  if (headerPasscode !== undefined) {
    if (await isRateLimited(c, passcode)) {
      c.header("Retry-After", String(LOCKOUT_WINDOW_SECONDS));
      return c.json({ ok: false, error: "Too many failed passcode attempts" }, 429);
    }
    if (constantTimeEqualStrings(headerPasscode, passcode)) {
      await clearFailedAttempts(c, passcode);
      return next();
    }
    const count = await recordFailedAttempt(c, passcode);
    if (count >= MAX_FAILED_ATTEMPTS) {
      c.header("Retry-After", String(LOCKOUT_WINDOW_SECONDS));
      return c.json({ ok: false, error: "Too many failed passcode attempts" }, 429);
    }
    return c.json({ ok: false, error: "Invalid access passcode" }, 401);
  }

  const cookieToken = parseCookie(c.req.header("cookie"), COOKIE_NAME);
  if (await verifySessionToken(passcode, cookieToken)) {
    return next();
  }

  if (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/auth/") ||
    pathname.startsWith("/line/")
  ) {
    return c.json({ ok: false, error: "Access passcode required" }, 401);
  }

  const url = new URL(c.req.url);
  const nextPath = sanitizeNextPath(`${url.pathname}${url.search}`);
  return c.redirect(`/_vyline/unlock?next=${encodeURIComponent(nextPath)}`, 302);
}

export function registerPasscodeRoutes(app: {
  get: (
    path: string,
    handler: (c: Context<{ Bindings: VylineEnv }>) => Response | Promise<Response>,
  ) => void;
  post: (
    path: string,
    handler: (c: Context<{ Bindings: VylineEnv }>) => Response | Promise<Response>,
  ) => void;
}): void {
  app.get("/_vyline/unlock", (c) => {
    const nextPath = sanitizeNextPath(c.req.query("next"));
    return c.html(renderUnlockHtml(nextPath));
  });

  app.post("/_vyline/unlock", async (c) => {
    const passcode = c.env.ACCESS_PASSCODE?.trim() ?? "";
    const url = new URL(c.req.url);
    const isHttps = url.protocol === "https:";
    const contentType = c.req.header("content-type") ?? "";
    let submitted = "";
    let nextPath = "/";

    if (contentType.includes("application/json")) {
      const body = await c.req.json<{ passcode?: unknown; next?: unknown }>().catch(() => ({}));
      submitted = typeof body.passcode === "string" ? body.passcode : "";
      nextPath = sanitizeNextPath(typeof body.next === "string" ? body.next : "/");
    } else {
      const form = await c.req.parseBody();
      submitted = typeof form.passcode === "string" ? form.passcode : "";
      nextPath = sanitizeNextPath(typeof form.next === "string" ? form.next : "/");
    }

    if (!passcode) {
      return c.redirect(nextPath, 302);
    }

    if (await isRateLimited(c, passcode)) {
      c.header("Retry-After", String(LOCKOUT_WINDOW_SECONDS));
      if (contentType.includes("application/json")) {
        return c.json({ ok: false, error: "Too many failed passcode attempts" }, 429);
      }
      return c.html(
        renderUnlockHtml(
          nextPath,
          "試行回数が上限を超えました。15分後に再試行してください / Too many attempts, try again later.",
        ),
        429,
      );
    }

    if (!constantTimeEqualStrings(submitted, passcode)) {
      const attempts = await recordFailedAttempt(c, passcode);
      const status = attempts >= MAX_FAILED_ATTEMPTS ? 429 : 401;
      if (status === 429) {
        c.header("Retry-After", String(LOCKOUT_WINDOW_SECONDS));
      }
      if (contentType.includes("application/json")) {
        return c.json(
          {
            ok: false,
            error: status === 429 ? "Too many failed passcode attempts" : "Invalid passcode",
          },
          status,
        );
      }
      return c.html(
        renderUnlockHtml(
          nextPath,
          status === 429
            ? "試行回数が上限を超えました。15分後に再試行してください / Too many attempts, try again later."
            : "パスコードが正しくありません / Invalid passcode",
        ),
        status,
      );
    }

    await clearFailedAttempts(c, passcode);
    const token = await signSessionToken(passcode);
    c.header("Set-Cookie", buildCookieHeader(token, isHttps));
    if (contentType.includes("application/json")) {
      return c.json({ ok: true });
    }
    return c.redirect(nextPath, 302);
  });

  app.post("/_vyline/logout", (c) => {
    const isHttps = new URL(c.req.url).protocol === "https:";
    c.header("Set-Cookie", buildCookieHeader("", isHttps, 0));
    return c.json({ ok: true });
  });
}
