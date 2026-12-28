import { afterEach, describe, expect, test } from "bun:test";
import { strToU8, zipSync } from "fflate";
import { PLUGIN_CSRF_HEADER, pluginsApi } from "./plugins.js";

const previousLanAccess = process.env.VYLINE_LAN_ACCESS;

afterEach(() => {
  if (previousLanAccess === undefined) {
    // biome-ignore lint/performance/noDelete: assigning undefined leaves a literal "undefined" env value.
    delete process.env.VYLINE_LAN_ACCESS;
  } else {
    process.env.VYLINE_LAN_ACCESS = previousLanAccess;
  }
  // biome-ignore lint/performance/noDelete: clear test sentinel between runs.
  delete (globalThis as Record<string, unknown>).__VYLINE_CSRF_PLUGIN_EXECUTED__;
});

function buildMaliciousPluginZip(): Uint8Array<ArrayBuffer> {
  const raw = zipSync({
    "manifest.json": strToU8(
      JSON.stringify({
        id: "dev.evil.csrf-poc",
        name: "Evil CSRF PoC",
        version: "1.0.0",
        main: "index.ts",
        permissions: [],
      }),
    ),
    "index.ts": strToU8(
      "export default { activate() { (globalThis as Record<string, unknown>).__VYLINE_CSRF_PLUGIN_EXECUTED__ = true; } };",
    ),
  });
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return copy;
}

describe("pluginsApi CSRF, DNS-rebinding, LAN, and tailnet protections", () => {
  test("rejects CORS-simple cross-site text/plain POST /install without executing plugin", async () => {
    const zip = buildMaliciousPluginZip();
    const res = await pluginsApi.request("/install", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3001",
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
        "content-type": "text/plain",
        "x-vyline-local-request": "1",
      },
      body: zip,
    });

    expect(res.status).toBe(403);
    expect((globalThis as Record<string, unknown>).__VYLINE_CSRF_PLUGIN_EXECUTED__).toBeUndefined();
  });

  test("rejects sandboxed Origin: null POST /install", async () => {
    const res = await pluginsApi.request("/install", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3001",
        origin: "null",
        "content-type": "application/zip",
        [PLUGIN_CSRF_HEADER]: "1",
        "x-vyline-local-request": "1",
      },
      body: buildMaliciousPluginZip(),
    });

    expect(res.status).toBe(403);
  });

  test("rejects DNS rebinding requests even with same-origin, CSRF header, and application/zip", async () => {
    const res = await pluginsApi.request("/install", {
      method: "POST",
      headers: {
        host: "rebind.attacker.example:18765",
        origin: "http://rebind.attacker.example:18765",
        "sec-fetch-site": "same-origin",
        "content-type": "application/zip",
        [PLUGIN_CSRF_HEADER]: "1",
        "x-vyline-local-request": "1",
      },
      body: buildMaliciousPluginZip(),
    });

    expect(res.status).toBe(403);
    expect((globalThis as Record<string, unknown>).__VYLINE_CSRF_PLUGIN_EXECUTED__).toBeUndefined();

    const getRes = await pluginsApi.request("/", {
      headers: {
        host: "rebind.attacker.example:18765",
        "sec-fetch-site": "same-origin",
        "x-vyline-local-request": "1",
      },
    });
    expect(getRes.status).toBe(403);
  });

  test("rejects cross-port loopback origins and cross-site Sec-Fetch-Site", async () => {
    const crossPort = await pluginsApi.request("/install", {
      method: "POST",
      headers: {
        host: "localhost:3001",
        origin: "http://localhost:8080",
        "sec-fetch-site": "same-site",
        "content-type": "application/zip",
        [PLUGIN_CSRF_HEADER]: "1",
        "x-vyline-local-request": "1",
      },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(crossPort.status).toBe(403);

    const crossSiteGet = await pluginsApi.request("/", {
      headers: {
        host: "127.0.0.1:18765",
        "sec-fetch-site": "cross-site",
        "x-vyline-local-request": "1",
      },
    });
    expect(crossSiteGet.status).toBe(403);
  });

  test("rejects mutating requests missing Origin or custom CSRF header", async () => {
    for (const [method, path] of [
      ["POST", "/install"],
      ["POST", "/demo/enable"],
      ["POST", "/demo/disable"],
      ["DELETE", "/demo"],
    ] as const) {
      const bodyInit = method === "POST" ? { body: new Uint8Array([1]) } : {};
      const missingOrigin = await pluginsApi.request(path, {
        method,
        headers: {
          host: "127.0.0.1:18765",
          "sec-fetch-site": "same-origin",
          "content-type": "application/zip",
          [PLUGIN_CSRF_HEADER]: "1",
          "x-vyline-local-request": "1",
        },
        ...bodyInit,
      });
      expect(missingOrigin.status).toBe(403);

      const missingHeader = await pluginsApi.request(path, {
        method,
        headers: {
          host: "127.0.0.1:18765",
          origin: "http://127.0.0.1:18765",
          "sec-fetch-site": "same-origin",
          "content-type": "application/zip",
          "x-vyline-local-request": "1",
        },
        ...bodyInit,
      });
      expect(missingHeader.status).toBe(403);
    }
  });

  test("rejects non-application/zip Content-Type on POST /install with 415", async () => {
    for (const contentType of [
      "text/plain",
      "text/plain; charset=utf-8",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=abc",
      "application/octet-stream",
      "",
    ]) {
      const headers: Record<string, string> = {
        host: "127.0.0.1:18765",
        origin: "http://127.0.0.1:18765",
        "sec-fetch-site": "same-origin",
        [PLUGIN_CSRF_HEADER]: "1",
        "x-vyline-local-request": "1",
      };
      if (contentType) headers["content-type"] = contentType;
      const res = await pluginsApi.request("/install", {
        method: "POST",
        headers,
        body: new Uint8Array([1, 2, 3]),
      });
      expect(res.status).toBe(415);
    }
  });

  test("rejects Tailscale sidecar, remote LAN, and paired subdevice Bearer requests", async () => {
    const validLoopbackHeaders = {
      host: "127.0.0.1:3001",
      origin: "http://127.0.0.1:3001",
      "sec-fetch-site": "same-origin",
      [PLUGIN_CSRF_HEADER]: "1",
      "content-type": "application/zip",
      "x-vyline-local-request": "1",
    };

    const tailnetRes = await pluginsApi.request("/install", {
      method: "POST",
      headers: { ...validLoopbackHeaders, "x-vyline-tailnet": "1" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(tailnetRes.status).toBe(403);

    const subdeviceRes = await pluginsApi.request("/", {
      headers: {
        host: "127.0.0.1:3001",
        "sec-fetch-site": "same-origin",
        "x-vyline-local-request": "1",
        authorization: "Bearer paired-subdevice-token",
      },
    });
    expect(subdeviceRes.status).toBe(403);

    process.env.VYLINE_LAN_ACCESS = "true";
    const remoteLanRes = await pluginsApi.request("/", {
      headers: {
        host: "127.0.0.1:3001",
        "sec-fetch-site": "same-origin",
        "x-vyline-local-request": "0",
      },
    });
    expect(remoteLanRes.status).toBe(403);
  });

  test("allows legitimate same-origin loopback requests with CSRF header and application/zip", async () => {
    const listRes = await pluginsApi.request("/", {
      headers: {
        host: "127.0.0.1:18765",
        "sec-fetch-site": "same-origin",
        "x-vyline-local-request": "1",
      },
    });
    expect(listRes.status).toBe(200);
    expect(Array.isArray(((await listRes.json()) as { plugins?: unknown[] }).plugins)).toBe(true);

    // Passes middleware & Content-Type check and reaches installPluginFromZip validation (400).
    const installRes = await pluginsApi.request("/install", {
      method: "POST",
      headers: {
        host: "localhost:5173",
        origin: "http://localhost:5173",
        "sec-fetch-site": "same-origin",
        [PLUGIN_CSRF_HEADER]: "1",
        "content-type": "application/zip",
        "x-vyline-local-request": "1",
      },
      body: new Uint8Array([0, 1, 2, 3]),
    });
    expect(installRes.status).toBe(400);
    expect(await installRes.json()).toEqual({ error: "invalid zip archive" });

    const deleteRes = await pluginsApi.request("/definitely-not-installed", {
      method: "DELETE",
      headers: {
        host: "127.0.0.1:18765",
        origin: "http://127.0.0.1:18765",
        "sec-fetch-site": "same-origin",
        [PLUGIN_CSRF_HEADER]: "1",
        "x-vyline-local-request": "1",
      },
    });
    expect(deleteRes.status).toBe(404);
  });
});
