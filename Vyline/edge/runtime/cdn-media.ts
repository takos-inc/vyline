// Allowlisted LINE CDN proxy + OBS media cache backed by Takoserver edge.objects@1.0.0 (R2).
// Enforces strict MIME allowlist and sandboxed response headers to prevent stored XSS.

import type { ObjectStoreClient } from "./bindings.js";
import { sha256Hex } from "./crypto-store.js";

const ALLOWED_HOSTS = new Set([
  "stickershop.line-scdn.net",
  "shop.line-scdn.net",
  "static.line-scdn.net",
  "profile.line-scdn.net",
]);

const SAFE_INLINE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/aac",
  "audio/wav",
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
export const MAX_CDN_BYTES = 10 * 1024 * 1024;

// 1x1 transparent PNG fallback for 404 stickers/avatars so the UI never displays broken images.
const TRANSPARENT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export const TRANSPARENT_PNG_BYTES = (() => {
  const bin = atob(TRANSPARENT_PNG_BASE64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
})();

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export function buildSafeMediaHeaders(
  rawContentType: string | null | undefined,
  opts: { allowJson?: boolean; cacheControl?: string; extra?: Record<string, string> } = {},
): Record<string, string> {
  const baseType = (rawContentType ?? "application/octet-stream")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  const allowedInline =
    SAFE_INLINE_MEDIA_TYPES.has(baseType) || (opts.allowJson === true && baseType === "application/json");

  const headers: Record<string, string> = {
    "Content-Type": allowedInline ? baseType : "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    ...(opts.cacheControl ? { "Cache-Control": opts.cacheControl } : {}),
    ...(opts.extra ?? {}),
  };

  if (!allowedInline) {
    headers["Content-Disposition"] = "attachment";
  }

  return headers;
}

export function isAllowedLineCdnUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    return ALLOWED_HOSTS.has(u.hostname.toLowerCase().replace(/\.$/, ""));
  } catch {
    return false;
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new PayloadTooLargeError(`Response exceeds ${maxBytes} bytes`);
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new PayloadTooLargeError(`Response exceeds ${maxBytes} bytes`);
    }
    return new Uint8Array(ab);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new PayloadTooLargeError(`Response exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function proxyLineCdn(
  url: string,
  media: ObjectStoreClient,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<Response> {
  if (!isAllowedLineCdnUrl(url)) {
    return Response.json({ ok: false, error: "url not allowed" }, { status: 400 });
  }

  const parsed = new URL(url);
  const bucketPrefix = parsed.hostname === "profile.line-scdn.net" ? "icons" : "cdn";
  const cacheKey = `${bucketPrefix}/${await sha256Hex(url)}`;

  try {
    const cached = await media.getBytes(cacheKey);
    if (cached) {
      return new Response(cached.bytes, {
        status: 200,
        headers: buildSafeMediaHeaders(cached.contentType, {
          allowJson: true,
          cacheControl: "public, max-age=604800, immutable",
          extra: { "X-Vyline-Cdn-Cache": "HIT" },
        }),
      });
    }
  } catch {
    // Fall through to upstream fetch on transient object store errors
  }

  let currentUrl = url;
  let upstream: Response | null = null;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (!isAllowedLineCdnUrl(currentUrl)) {
      return Response.json({ ok: false, error: "redirect target not allowed" }, { status: 400 });
    }
    const res = await fetcher(currentUrl, {
      redirect: "manual",
      headers: {
        "user-agent": "Vyline/2.0-edge",
        accept: "image/*,application/json,*/*",
      },
    });
    if (!REDIRECT_STATUSES.has(res.status)) {
      upstream = res;
      break;
    }
    const loc = res.headers.get("location");
    await res.body?.cancel().catch(() => undefined);
    if (!loc || redirects >= MAX_REDIRECTS) {
      return Response.json({ ok: false, error: "too many redirects" }, { status: 502 });
    }
    try {
      currentUrl = new URL(loc, currentUrl).toString();
    } catch {
      return Response.json({ ok: false, error: "invalid redirect" }, { status: 502 });
    }
  }

  if (!upstream) {
    return Response.json({ ok: false, error: "upstream unavailable" }, { status: 502 });
  }

  if (upstream.status === 404) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response(TRANSPARENT_PNG_BYTES, {
      status: 200,
      headers: buildSafeMediaHeaders("image/png", {
        cacheControl: "public, max-age=604800, immutable",
        extra: { "X-Vyline-Cdn-Cache": "MISS-404" },
      }),
    });
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    return Response.json({ ok: false, error: `upstream ${upstream.status}` }, { status: 502 });
  }

  const rawContentType = (upstream.headers.get("content-type") ?? "application/octet-stream")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBytes(upstream, MAX_CDN_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return Response.json({ ok: false, error: "CDN asset exceeds 10 MiB limit" }, { status: 413 });
    }
    return Response.json({ ok: false, error: "Failed to read upstream asset" }, { status: 502 });
  }

  const safeHeaders = buildSafeMediaHeaders(rawContentType, {
    allowJson: true,
    cacheControl: "public, max-age=604800, immutable",
    extra: { "X-Vyline-Cdn-Cache": "MISS" },
  });

  await media.putBytes(cacheKey, bytes, safeHeaders["Content-Type"]!).catch(() => undefined);

  return new Response(bytes, {
    status: 200,
    headers: safeHeaders,
  });
}

export async function clearMediaPrefix(media: ObjectStoreClient, prefix: string): Promise<number> {
  const objects = await media.list(prefix, 500);
  let removed = 0;
  for (const obj of objects) {
    await media.delete(obj.key);
    removed++;
  }
  return removed;
}
