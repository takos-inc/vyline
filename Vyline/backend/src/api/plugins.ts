// プラグイン管理 API。プラグインのコードはバックエンドと同一権限で動くため、
// LAN モードや Tailscale 経由からの管理を禁止し、ローカル loopback の
// 同一オリジン要求（CSRF/DNS リバインディング対策込み）のみを受け付ける。
import { Hono } from "hono";
import {
  activatePlugin,
  deactivatePlugin,
  getInstalledPlugin,
  installPluginFromZip,
  isPluginActive,
  listInstalledPlugins,
  MAX_ZIP_BYTES,
  removeInstalledPlugin,
  setPluginEnabled,
  type InstalledPluginRecord,
} from "../line/pluginPlatform.js";
import { isLocalOwnerOnLan } from "./lanSubdeviceAuth.js";
import { isAllowedLoopbackRequest, isStrictLoopbackHost } from "./updater.js";

export const PLUGIN_CSRF_HEADER = "x-vyline-plugin-request";
const PLUGIN_CSRF_VALUE = "1";

export const pluginsApi = new Hono();

pluginsApi.use("*", async (c, next) => {
  if (!isLocalOwnerOnLan(c) || c.req.header("x-vyline-tailnet") === "1") {
    return c.json({ error: "plugin management is only available from the local machine" }, 403);
  }
  const host = c.req.header("host")?.trim() ?? "";
  if (!isStrictLoopbackHost(host)) {
    return c.json({ error: "loopback host required for plugin management" }, 403);
  }
  const secFetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin") {
    return c.json({ error: "cross-site plugin management requests are forbidden" }, 403);
  }
  const origin = c.req.header("origin");
  const isMutating = c.req.method !== "GET" && c.req.method !== "HEAD";
  if (isMutating) {
    if (!isAllowedLoopbackRequest(origin, host)) {
      return c.json({ error: "same-origin loopback browser request required" }, 403);
    }
    if (c.req.header(PLUGIN_CSRF_HEADER) !== PLUGIN_CSRF_VALUE) {
      return c.json({ error: "missing required plugin management request header" }, 403);
    }
  } else if (origin !== undefined) {
    if (!isAllowedLoopbackRequest(origin, host)) {
      return c.json({ error: "same-origin loopback browser request required" }, 403);
    }
  } else {
    const referer = c.req.header("referer");
    if (referer !== undefined) {
      let refererOrigin: string | undefined;
      try {
        refererOrigin = new URL(referer).origin;
      } catch {
        refererOrigin = undefined;
      }
      if (!isAllowedLoopbackRequest(refererOrigin, host)) {
        return c.json({ error: "same-origin loopback browser request required" }, 403);
      }
    }
  }
  await next();
});

function toResponse(record: InstalledPluginRecord) {
  return {
    id: record.id,
    name: record.manifest.name,
    version: record.manifest.version,
    description: record.manifest.description ?? null,
    author: record.manifest.author ?? null,
    createdAt: record.manifest.createdAt ?? null,
    license: record.manifest.license ?? null,
    permissions: record.manifest.permissions,
    sha256: record.sha256,
    installedAt: record.installedAt,
    enabled: record.enabled,
    active: isPluginActive(record.id),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "plugin operation failed";
}

pluginsApi.get("/", async (c) => {
  const records = await listInstalledPlugins();
  return c.json({ plugins: records.map(toResponse) });
});

pluginsApi.post("/install", async (c) => {
  try {
    const contentType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/zip") {
      return c.json({ error: "Content-Type must be application/zip" }, 415);
    }
    const declaredLength = Number(c.req.header("content-length") ?? 0);
    if (declaredLength > MAX_ZIP_BYTES) {
      return c.json({ error: "plugin zip is too large (max 20MB)" }, 413);
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const record = await installPluginFromZip(bytes);
    let activationError: string | null = null;
    if (record.enabled) {
      try {
        await activatePlugin(record.id);
      } catch (error) {
        activationError = errorMessage(error);
      }
    }
    return c.json({ plugin: toResponse(record), activationError }, 201);
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 400);
  }
});

pluginsApi.post("/:id/enable", async (c) => {
  try {
    const record = await setPluginEnabled(c.req.param("id"), true);
    await activatePlugin(record.id);
    return c.json({ plugin: toResponse(record) });
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 400);
  }
});

pluginsApi.post("/:id/disable", async (c) => {
  try {
    const record = await setPluginEnabled(c.req.param("id"), false);
    await deactivatePlugin(record.id);
    return c.json({ plugin: toResponse(record) });
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 400);
  }
});

pluginsApi.delete("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    if (!(await getInstalledPlugin(id)))
      return c.json({ error: `plugin not installed: ${id}` }, 404);
    await deactivatePlugin(id);
    await removeInstalledPlugin(id);
    return c.json({ ok: true });
  } catch (error) {
    return c.json({ error: errorMessage(error) }, 400);
  }
});
