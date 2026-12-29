import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousLanAccess = process.env.VYLINE_LAN_ACCESS;
const previousDataDir = process.env.VYLINE_DATA_DIR;
const previousIosBackupRoot = process.env.IOS_BACKUP_ROOT;
const previousStorageDir = process.env.VYLINE_STORAGE_DIR;

let dataDir: string;
let lineRouter: typeof import("./line.js").lineRouter;
let tokenStore: typeof import("../storage/tokenStore.js");
let subdeviceStore: typeof import("../storage/subdeviceStore.js");
let sqliteModule: typeof import("../storage/sqlite.js");
let clientManager: typeof import("../line/clientManager.js");

const ACCOUNT_A = "u11111111111111111111111111111111";

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "vyline-line-local-only-"));
  process.env.VYLINE_DATA_DIR = dataDir;
  process.env.VYLINE_STORAGE_DIR = join(dataDir, "storage");
  process.env.IOS_BACKUP_ROOT = join(dataDir, "ios-backups");
  tokenStore = await import("../storage/tokenStore.js");
  subdeviceStore = await import("../storage/subdeviceStore.js");
  sqliteModule = await import("../storage/sqlite.js");
  clientManager = await import("../line/clientManager.js");
  ({ lineRouter } = await import("./line.js"));
});

afterEach(() => {
  if (previousLanAccess === undefined) {
    // biome-ignore lint/performance/noDelete: assigning undefined leaves a literal "undefined" env value.
    delete process.env.VYLINE_LAN_ACCESS;
  } else {
    process.env.VYLINE_LAN_ACCESS = previousLanAccess;
  }
});

afterAll(async () => {
  if (previousDataDir === undefined) {
    // biome-ignore lint/performance/noDelete: assigning undefined leaves a literal "undefined" env value.
    delete process.env.VYLINE_DATA_DIR;
  } else {
    process.env.VYLINE_DATA_DIR = previousDataDir;
  }
  if (previousIosBackupRoot === undefined) {
    // biome-ignore lint/performance/noDelete: assigning undefined leaves a literal "undefined" env value.
    delete process.env.IOS_BACKUP_ROOT;
  } else {
    process.env.IOS_BACKUP_ROOT = previousIosBackupRoot;
  }
  if (previousStorageDir === undefined) {
    // biome-ignore lint/performance/noDelete: restore the actual prior environment.
    delete process.env.VYLINE_STORAGE_DIR;
  } else {
    process.env.VYLINE_STORAGE_DIR = previousStorageDir;
  }
  sqliteModule.closeSqlite();
  await rm(dataDir, { recursive: true, force: true });
});

async function createPairedHeaders(accountId: string, localMarker: "0" | "1" = "0") {
  const installationId = crypto.randomUUID();
  const pairing = await subdeviceStore.createPairing(accountId);
  const completed = await subdeviceStore.completePairing(
    pairing.token,
    "Paired tablet",
    "web",
    installationId,
  );
  expect(completed).not.toBeNull();
  return {
    authorization: `Bearer ${completed!.sessionToken}`,
    "x-vyline-installation-id": installationId,
    "x-vyline-local-request": localMarker,
    "content-type": "application/json",
  };
}

describe("LAN subdevice local-only gates on credentials handoff and host restore routes", () => {
  test("recording target and host storage routes require local owner while recording listing remains usable", async () => {
    process.env.VYLINE_LAN_ACCESS = "true";
    const remoteHeaders = await createPairedHeaders(ACCOUNT_A);
    const blocked: Array<[string, string]> = [
      ["GET", `/${ACCOUNT_A}/recordings/settings`],
      ["GET", `/${ACCOUNT_A}/recordings/paths?prefix=/`],
      ["PUT", `/${ACCOUNT_A}/recordings/settings`],
      ["POST", `/${ACCOUNT_A}/recordings/targets`],
      ["POST", `/${ACCOUNT_A}/recordings/targets/target-id/test`],
      ["GET", `/${ACCOUNT_A}/vyline/storage`],
    ];
    for (const [method, path] of blocked) {
      for (const headers of [remoteHeaders, { ...remoteHeaders, "x-vyline-local-request": "1" }]) {
        const res = await lineRouter.request(path, { method, headers });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ ok: false, error: "local request required" });
      }
    }
    const localSettings = await lineRouter.request(`/${ACCOUNT_A}/recordings/settings`, {
      headers: { host: "127.0.0.1:3001", "x-vyline-local-request": "1" },
    });
    expect(localSettings.status).toBe(200);
    const localStorage = await lineRouter.request(`/${ACCOUNT_A}/vyline/storage`, {
      headers: { host: "127.0.0.1:3001", "x-vyline-local-request": "1" },
    });
    expect(localStorage.status).toBe(200);
    for (const path of [`/${ACCOUNT_A}/recordings/settings`, `/${ACCOUNT_A}/vyline/storage`]) {
      const proxiedRemote = await lineRouter.request(path, {
        headers: { host: "vyline.example", "x-vyline-local-request": "1" },
      });
      expect(proxiedRemote.status).toBe(403);
    }
    const remoteList = await lineRouter.request(`/${ACCOUNT_A}/recordings`, {
      headers: remoteHeaders,
    });
    expect(remoteList.status).toBe(200);
  });
  test("blocks paired LAN subdevices from exporting or importing credentials handoff bundles", async () => {
    await tokenStore.saveToken(ACCOUNT_A, "secret-line-auth-token-value", { mid: ACCOUNT_A });
    process.env.VYLINE_LAN_ACCESS = "true";
    const remoteHeaders = await createPairedHeaders(ACCOUNT_A, "0");

    const exportRemote = await lineRouter.request(`/${ACCOUNT_A}/credentials/handoff/export`, {
      method: "POST",
      headers: remoteHeaders,
      body: JSON.stringify({ passphrase: "attacker-passphrase" }),
    });
    expect(exportRemote.status).toBe(403);
    expect(await exportRemote.json()).toEqual({ ok: false, error: "local request required" });

    // Even if a paired subdevice bearer session reaches a loopback proxy, reject it.
    const bearerWithLocal = await lineRouter.request(`/${ACCOUNT_A}/credentials/handoff/export`, {
      method: "POST",
      headers: { ...remoteHeaders, "x-vyline-local-request": "1" },
      body: JSON.stringify({ passphrase: "attacker-passphrase" }),
    });
    expect(bearerWithLocal.status).toBe(403);

    // Non-local requests remain blocked even when LAN mode is disabled (matching GET /auth/token/:id).
    process.env.VYLINE_LAN_ACCESS = "false";
    const missingLocalMarker = await lineRouter.request(
      `/${ACCOUNT_A}/credentials/handoff/export`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-vyline-local-request": "0" },
        body: JSON.stringify({ passphrase: "attacker-passphrase" }),
      },
    );
    expect(missingLocalMarker.status).toBe(403);

    // Positive control: local host owner can export and re-import credentials handoff.
    const exportLocal = await lineRouter.request(`/${ACCOUNT_A}/credentials/handoff/export`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vyline-local-request": "1" },
      body: JSON.stringify({ passphrase: "owner-passphrase" }),
    });
    expect(exportLocal.status).toBe(200);
    const exported = (await exportLocal.json()) as { ok: boolean; bundle: unknown };
    expect(exported.ok).toBe(true);

    process.env.VYLINE_LAN_ACCESS = "true";
    const importRemote = await lineRouter.request(`/${ACCOUNT_A}/credentials/handoff/import`, {
      method: "POST",
      headers: remoteHeaders,
      body: JSON.stringify({ passphrase: "owner-passphrase", bundle: exported.bundle }),
    });
    expect(importRemote.status).toBe(403);

    const importLocal = await lineRouter.request(`/${ACCOUNT_A}/credentials/handoff/import`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vyline-local-request": "1" },
      body: JSON.stringify({ passphrase: "owner-passphrase", bundle: exported.bundle }),
    });
    expect(importLocal.status).toBe(200);
    expect(await importLocal.json()).toEqual({ ok: true });
  });

  test("blocks paired LAN subdevices from host-local restore and iOS backup routes while keeping revoked-message restore working", async () => {
    process.env.VYLINE_LAN_ACCESS = "true";
    const remoteHeaders = await createPairedHeaders(ACCOUNT_A, "0");
    const bearerLocalHeaders = { ...remoteHeaders, "x-vyline-local-request": "1" };

    const blockedRequests: Array<[string, string, Record<string, unknown>?]> = [
      ["POST", `/${ACCOUNT_A}/restore/desktop`],
      ["GET", `/${ACCOUNT_A}/restore/status`],
      ["GET", `/${ACCOUNT_A}/restore/desktop/history`],
      [
        "POST",
        `/${ACCOUNT_A}/restore/desktop/history`,
        {
          databaseId: "0123456789abcdef",
          acceptedMemoryScan: true,
          confirmedSameAccount: true,
        },
      ],
      ["GET", `/${ACCOUNT_A}/ios-backups`],
      ["POST", `/${ACCOUNT_A}/restore/ios-backup`, { udid: "device-1", password: "secret" }],
      ["GET", `/${ACCOUNT_A}/restore/ios-backup/ios-session-1`],
      ["POST", `/${ACCOUNT_A}/credentials/channel/1234/reissue`],
    ];

    for (const [method, path, body] of blockedRequests) {
      for (const headers of [remoteHeaders, bearerLocalHeaders]) {
        const res = await lineRouter.request(path, {
          method,
          headers,
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ ok: false, error: "local request required" });
      }
    }

    // Positive control 1: revoked-message restore (POST /:accountId/restore) stays accessible to paired subdevices.
    const revokedRestore = await lineRouter.request(`/${ACCOUNT_A}/restore`, {
      method: "POST",
      headers: remoteHeaders,
      body: JSON.stringify({ chatMid: "u-peer", messageId: "999" }),
    });
    expect(revokedRestore.status).toBe(400);

    // Positive control 2: local owner can access host iOS backup listing.
    const localIosBackups = await lineRouter.request(`/${ACCOUNT_A}/ios-backups`, {
      headers: { "x-vyline-local-request": "1" },
    });
    expect(localIosBackups.status).toBe(200);
    expect(await localIosBackups.json()).toEqual({ ok: true, devices: [] });
  });

  test("omits host filesystem paths from GET /:accountId/restore/status", async () => {
    const clientSpy = spyOn(clientManager, "getClient").mockReturnValue({
      base: {
        profile: { mid: ACCOUNT_A },
        talk: {
          getProfile: async () => ({ mid: ACCOUNT_A }),
          getE2EEPublicKeys: async () => [],
        },
        storage: { get: async () => null },
      },
    } as unknown as NonNullable<ReturnType<typeof clientManager.getClient>>);

    try {
      const res = await lineRouter.request(`/${ACCOUNT_A}/restore/status`, {
        headers: { "x-vyline-local-request": "1" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.ok).toBe(true);
      expect(body.accountId).toBe(ACCOUNT_A);
      expect(body).not.toHaveProperty("sourceDesktopDumpDir");
      expect(body).not.toHaveProperty("keysFile");
      expect(body).not.toHaveProperty("sourceProfilePath");
    } finally {
      clientSpy.mockRestore();
    }
  });
});
