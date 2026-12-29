import { expect, test } from "bun:test";
import { isAllowedHttpRequest, isAllowedWebSocketOrigin } from "./remoteAccess.js";

const allowed = new Set(["http://localhost:5173", "https://vyline.example"]);

function httpRequest(host: string, headers: Record<string, string> = {}, method = "POST") {
  return new Request("http://127.0.0.1:3001/api/auth/login/token", {
    method,
    headers: { host, ...headers },
  });
}

test("HTTP host policy accepts local UI, LAN IP and configured proxy while rejecting rebind names", () => {
  for (const host of [
    "localhost:3001",
    "127.0.0.1:3001",
    "[::1]:3001",
    "192.168.1.12:3001",
    "vyline.example",
    "vyline.example:443",
  ]) {
    expect(isAllowedHttpRequest(httpRequest(host), allowed)).toBe(true);
  }
  for (const host of [
    "rebind.example:3001",
    "localhost.evil:3001",
    "user@localhost:3001",
    "localhost:3001/other",
  ]) {
    expect(isAllowedHttpRequest(httpRequest(host), allowed)).toBe(false);
  }
});

test("HTTP browser mutation policy accepts same-origin and configured Vite UI, rejects simple cross-site POST", () => {
  expect(
    isAllowedHttpRequest(
      httpRequest("localhost:3001", {
        origin: "http://localhost:3001",
        "sec-fetch-site": "same-origin",
      }),
      allowed,
    ),
  ).toBe(true);
  expect(
    isAllowedHttpRequest(
      httpRequest("localhost:3001", {
        origin: "http://localhost:5173",
        "sec-fetch-site": "same-site",
      }),
      allowed,
    ),
  ).toBe(true);
  expect(
    isAllowedHttpRequest(
      httpRequest("vyline.example", {
        origin: "https://vyline.example",
        "sec-fetch-site": "same-origin",
      }),
      allowed,
    ),
  ).toBe(true);
  expect(
    isAllowedHttpRequest(
      httpRequest("localhost:3001", {
        origin: "https://attacker.example",
        "content-type": "text/plain",
      }),
      allowed,
    ),
  ).toBe(false);
  expect(isAllowedHttpRequest(httpRequest("localhost:3001", { origin: "null" }), allowed)).toBe(
    false,
  );
  expect(
    isAllowedHttpRequest(
      httpRequest("vyline.example", {
        origin: "http://vyline.example",
        "sec-fetch-site": "cross-site",
      }),
      allowed,
    ),
  ).toBe(false);
  expect(
    isAllowedHttpRequest(
      httpRequest("localhost:3001", {
        "sec-fetch-site": "cross-site",
        "content-type": "text/plain",
      }),
      allowed,
    ),
  ).toBe(false);
  expect(isAllowedHttpRequest(httpRequest("localhost:3001"), allowed)).toBe(true); // CLI without browser headers
  expect(
    isAllowedHttpRequest(
      httpRequest("localhost:3001", { "sec-fetch-site": "cross-site" }, "GET"),
      allowed,
    ),
  ).toBe(true);
});

test("desktop standalone issuer and Vite proxy keep login routes available", () => {
  const desktopOrigin = "http://127.0.0.1:18765";
  const desktopRequest = new Request(`${desktopOrigin}/api/auth/login/qr`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:18765",
      origin: desktopOrigin,
      "sec-fetch-site": "same-origin",
    },
  });
  expect(isAllowedHttpRequest(desktopRequest, new Set([desktopOrigin]))).toBe(true);
  const viteRequest = new Request("http://127.0.0.1:3001/api/auth/login/email", {
    method: "POST",
    headers: {
      host: "localhost:5173",
      origin: "http://localhost:5173",
      "sec-fetch-site": "same-origin",
    },
  });
  expect(isAllowedHttpRequest(viteRequest, new Set(["http://localhost:5173"]))).toBe(true);
  const accountList = new Request(`${desktopOrigin}/api/auth/accounts`, {
    headers: { host: "127.0.0.1:18765", "sec-fetch-site": "same-origin" },
  });
  expect(isAllowedHttpRequest(accountList, new Set([desktopOrigin]))).toBe(true);
});

test("allows same-origin WebSocket requests behind a TLS reverse proxy", () => {
  const request = new Request("http://127.0.0.1:3001/line/main/call/ws", {
    headers: {
      host: "vyline.example",
      origin: "https://vyline.example",
    },
  });

  expect(isAllowedWebSocketOrigin(request, new Set(["http://localhost:5173"]))).toBe(true);
});

test("rejects cross-site WebSocket origins", () => {
  const request = new Request("http://127.0.0.1:3001/line/main/call/ws", {
    headers: {
      host: "vyline.example",
      origin: "https://attacker.example",
    },
  });

  expect(isAllowedWebSocketOrigin(request, new Set(["http://localhost:5173"]))).toBe(false);
});
