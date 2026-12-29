import { isIP } from "node:net";

/**
 * Validate WebSocket Origin while allowing TLS-terminating reverse proxies.
 * The backend URL may be HTTP internally, but the public Host header remains
 * the browser's same-origin authority.
 */
export function isAllowedWebSocketOrigin(
  request: Request,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const origin = request.headers.get("origin");
  if (!origin || allowedOrigins.has(origin)) return true;

  let originUrl: URL;
  let requestUrl: URL;
  try {
    originUrl = new URL(origin);
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
  if (originUrl.origin === requestUrl.origin) return true;

  const host = request.headers.get("host")?.trim().toLowerCase();
  return Boolean(host && originUrl.host.toLowerCase() === host);
}

/** Accept literal local/LAN addresses and explicitly configured reverse-proxy hosts.
 * A DNS name supplied only by the request cannot establish trust in a loopback service.
 */
export function isTrustedHttpHost(
  host: string | null,
  configuredOrigins: ReadonlySet<string>,
): boolean {
  if (!host || host !== host.trim() || /[\s/@\\]/.test(host)) return false;
  let parsed: URL;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash)
    return false;
  const normalized = host.toLowerCase();
  if (normalized !== parsed.host && normalized !== `${parsed.host}:80`) return false;
  const name = parsed.hostname.replace(/^\[|\]$/g, "");
  if (name === "localhost" || isIP(name) !== 0) return true;
  return [...configuredOrigins].some((origin) => {
    try {
      const url = new URL(origin);
      return (
        /^https?:$/.test(url.protocol) &&
        (url.host.toLowerCase() === normalized ||
          (url.port === "" &&
            `${url.host.toLowerCase()}:${url.protocol === "https:" ? "443" : "80"}` === normalized))
      );
    } catch {
      return false;
    }
  });
}

/** Browser requests must come from this host or an explicitly allowed frontend.
 * Origin-less CLI requests remain usable; Fetch Metadata closes browser form POSTs
 * that omit Origin. CORS response headers alone do not stop simple POSTs.
 */
export function isAllowedHttpRequest(
  request: Request,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  const host = request.headers.get("host");
  if (!isTrustedHttpHost(host, allowedOrigins)) return false;
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (origin === "null") return false;
  if (origin !== null && !allowedOrigins.has(origin)) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (
      !/^https?:$/.test(parsed.protocol) ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password
    )
      return false;
    if (parsed.host.toLowerCase() !== host!.toLowerCase() || (site && site !== "same-origin"))
      return false;
  }
  const safe =
    request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
  if (!safe && origin === null && site && site !== "same-origin") return false;
  return true;
}
