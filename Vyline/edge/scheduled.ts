// Scheduled handler for optional background LINE sync (常駐同期 ON/OFF).
// Checks SQLite app_settings.background_sync_enabled FIRST — zero outbound LINE calls when OFF.

import {
  createKvClient,
  createObjectStore,
  createSqlClient,
  type VylineEnv,
} from "./runtime/bindings.js";
import { CryptoStore } from "./runtime/crypto-store.js";
import { DbRepo } from "./runtime/db-repo.js";
import { syncAccountOps, type EdgeRuntimeContext } from "./runtime/line-client.js";

export interface ScheduledSyncSummary {
  ran: boolean;
  reason?: string;
  accountsSynced: number;
  operationsApplied: number;
  errors: Array<{ accountId: string; error: string }>;
}

export async function runScheduledBackgroundSync(env: VylineEnv): Promise<ScheduledSyncSummary> {
  const sql = createSqlClient(env.DB);
  const repo = new DbRepo(sql);

  // Guard #1: Runtime SQLite flag ALWAYS takes precedence. Default is OFF (0).
  const enabled = await repo.getBackgroundSyncEnabled();
  if (!enabled) {
    return {
      ran: false,
      reason: "disabled_in_settings",
      accountsSynced: 0,
      operationsApplied: 0,
      errors: [],
    };
  }

  const crypto = new CryptoStore(env.ENCRYPTION_KEY);
  const ctx: EdgeRuntimeContext = {
    env,
    sql,
    repo,
    kv: createKvClient(env.KV),
    media: createObjectStore(env.MEDIA),
    crypto,
  };

  const accounts = await repo.listActiveAccounts();
  let accountsSynced = 0;
  let operationsApplied = 0;
  const errors: Array<{ accountId: string; error: string }> = [];

  for (const account of accounts) {
    try {
      const result = await syncAccountOps(ctx, account.account_id, {
        timeoutMs: 6_000,
        limit: 100,
      });
      accountsSynced++;
      operationsApplied += result.operationsApplied;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/NOT_AUTHORIZED|AUTHENTICATION_FAILED|INVALID_CONTEXT|401/i.test(msg)) {
        await repo.setAccountReauthRequired(account.account_id, true).catch(() => undefined);
      }
      errors.push({ accountId: account.account_id, error: msg });
    }
  }

  await repo.setLastBackgroundSyncAt(new Date().toISOString());

  return {
    ran: true,
    accountsSynced,
    operationsApplied,
    errors,
  };
}
