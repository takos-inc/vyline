const COOKIE_NAME = "vyline_access";
const SESSION_CONTEXT = "vyline-access-session-v1";
const LOGIN_PATH = "/__vyline_gate/login";
const LOGOUT_PATH = "/__vyline_gate/logout";
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;
const encoder = new TextEncoder();

function readPasscode(env) {
  if (typeof env?.ACCESS_PASSCODE !== "string") return "";
  return env.ACCESS_PASSCODE.trim();
}

function toHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function timingSafeEqualBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function sha256Bytes(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(digest);
}

async function timingSafeEqualStrings(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return timingSafeEqualBytes(ha, hb);
}

async function deriveSessionToken(passcode) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passcode),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(SESSION_CONTEXT));
  return toHex(new Uint8Array(sig));
}

function readCookie(request, name) {
  const header = request.headers.get("cookie");
  if (!header) return null;
  const parts = header.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

function safeNextPath(raw) {
  if (typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith(LOGIN_PATH)) {
    return "/";
  }
  return trimmed;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderLoginPage({ nextPath, error }) {
  const safeNext = escapeHtml(safeNextPath(nextPath));
  const errorBlock = error
    ? `<p class="error" role="alert">${escapeHtml(error)}</p>`
    : "";
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Vyline Access</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #0f1115;
        --card: #171a21;
        --fg: #f3f5f8;
        --muted: #9aa4b2;
        --accent: #06c755;
        --accent-hover: #05b34c;
        --border: rgba(255, 255, 255, 0.14);
        --error: #ff6b6b;
      }
      @media (prefers-color-scheme: light) {
        :root {
          --bg: #f6f7f9;
          --card: #ffffff;
          --fg: #14171f;
          --muted: #5a6472;
          --border: rgba(20, 23, 31, 0.14);
          --error: #c92a2a;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100dvh;
        display: grid;
        place-items: center;
        padding: 24px;
        background: var(--bg);
        color: var(--fg);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        width: 100%;
        max-width: 380px;
        padding: 28px;
        border-radius: 16px;
        background: var(--card);
        border: 1px solid var(--border);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.16);
      }
      h1 { margin: 0 0 8px; font-size: 20px; }
      p { margin: 0 0 18px; color: var(--muted); font-size: 14px; line-height: 1.5; }
      .error { color: var(--error); font-weight: 600; }
      label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
      input[type="password"] {
        width: 100%;
        padding: 10px 12px;
        border-radius: 10px;
        border: 1px solid var(--border);
        background: transparent;
        color: var(--fg);
        font-size: 15px;
        margin-bottom: 14px;
      }
      button {
        width: 100%;
        padding: 11px 16px;
        border: 0;
        border-radius: 10px;
        background: var(--accent);
        color: #ffffff;
        font-size: 15px;
        font-weight: 600;
        cursor: pointer;
      }
      button:hover { background: var(--accent-hover); }
    </style>
  </head>
  <body>
    <main>
      <h1>Vyline</h1>
      <p>Enter your access passcode to unlock this private Vyline instance.</p>
      ${errorBlock}
      <form method="post" action="${LOGIN_PATH}">
        <input type="hidden" name="next" value="${safeNext}" />
        <label for="passcode">Passcode</label>
        <input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus />
        <button type="submit">Unlock</button>
      </form>
    </main>
  </body>
</html>
`;
}

function securityHeaders(contentType) {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
  };
}

function buildCookieHeader(value, maxAge, isHttps) {
  const attrs = [
    `${COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

function acceptsHtml(request) {
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html") || accept.includes("*/*");
}

function forwardToContainer(request, env) {
  if (!env?.VYLINE || typeof env.VYLINE.fetch !== "function") {
    return new Response(
      JSON.stringify({ error: "vyline container binding unavailable" }),
      {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      },
    );
  }
  return env.VYLINE.fetch(request);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") {
      return forwardToContainer(request, env);
    }

    const passcode = readPasscode(env);
    if (!passcode) {
      return forwardToContainer(request, env);
    }

    const isHttps = url.protocol === "https:";
    const expectedToken = await deriveSessionToken(passcode);

    if (url.pathname === LOGOUT_PATH && request.method === "POST") {
      return new Response(null, {
        status: 303,
        headers: {
          location: "/",
          "set-cookie": buildCookieHeader("", 0, isHttps),
          "cache-control": "no-store",
        },
      });
    }

    if (url.pathname === LOGIN_PATH && request.method === "POST") {
      let submitted = "";
      let nextPath = "/";
      const contentType = (request.headers.get("content-type") || "").toLowerCase();
      try {
        if (contentType.includes("application/json")) {
          const body = await request.json();
          if (body && typeof body === "object") {
            if (typeof body.passcode === "string") submitted = body.passcode.trim();
            if (typeof body.next === "string") nextPath = safeNextPath(body.next);
          }
        } else {
          const form = await request.formData();
          const p = form.get("passcode");
          const n = form.get("next");
          if (typeof p === "string") submitted = p.trim();
          if (typeof n === "string") nextPath = safeNextPath(n);
        }
      } catch {
        return new Response(
          renderLoginPage({ nextPath: "/", error: "Invalid login request." }),
          { status: 400, headers: securityHeaders("text/html; charset=utf-8") },
        );
      }

      const ok = submitted.length > 0 && (await timingSafeEqualStrings(submitted, passcode));
      if (!ok) {
        if (contentType.includes("application/json")) {
          return new Response(JSON.stringify({ error: "invalid_passcode" }), {
            status: 401,
            headers: securityHeaders("application/json; charset=utf-8"),
          });
        }
        return new Response(
          renderLoginPage({ nextPath, error: "Incorrect passcode. Please try again." }),
          { status: 401, headers: securityHeaders("text/html; charset=utf-8") },
        );
      }

      const cookie = buildCookieHeader(expectedToken, COOKIE_MAX_AGE_SECONDS, isHttps);
      if (contentType.includes("application/json")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            ...securityHeaders("application/json; charset=utf-8"),
            "set-cookie": cookie,
          },
        });
      }
      return new Response(null, {
        status: 303,
        headers: {
          location: nextPath,
          "set-cookie": cookie,
          "cache-control": "no-store",
        },
      });
    }

    const providedCookie = readCookie(request, COOKIE_NAME);
    if (
      providedCookie &&
      (await timingSafeEqualStrings(providedCookie, expectedToken))
    ) {
      return forwardToContainer(request, env);
    }

    if ((request.method === "GET" || request.method === "HEAD") && acceptsHtml(request)) {
      const nextPath = safeNextPath(`${url.pathname}${url.search}`);
      const html = renderLoginPage({ nextPath, error: "" });
      return new Response(request.method === "HEAD" ? null : html, {
        status: 401,
        headers: securityHeaders("text/html; charset=utf-8"),
      });
    }

    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: securityHeaders("application/json; charset=utf-8"),
    });
  },
};
