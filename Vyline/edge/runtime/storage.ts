// Encrypted SQLite-backed BaseStorage for @vyline/protocol BaseClient.
// Persists E2EE private/public keys, group keys, refresh tokens, QR/email certs, and reqseqs.

import { BaseStorage, type Storage } from "../../packages/protocol/stack/base/storage/base.js";
import type { SqlClient } from "./bindings.js";
import type { CryptoStore } from "./crypto-store.js";

export class SqliteProtocolStorage extends BaseStorage {
  #sql: SqlClient;
  #crypto: CryptoStore;
  #accountId: string;

  constructor(sql: SqlClient, crypto: CryptoStore, accountId: string) {
    super();
    this.#sql = sql;
    this.#crypto = crypto;
    this.#accountId = accountId;
  }

  public async set(key: Storage["Key"], value: Storage["Value"]): Promise<void> {
    const sealed = await this.#crypto.encrypt(JSON.stringify(value));
    await this.#sql.run(
      `INSERT INTO protocol_storage (account_id, storage_key, encrypted_value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, storage_key) DO UPDATE SET
         encrypted_value = excluded.encrypted_value,
         updated_at = excluded.updated_at`,
      [this.#accountId, key, sealed, Date.now()],
    );
  }

  public async get(key: Storage["Key"]): Promise<Storage["Value"] | undefined> {
    const row = await this.#sql.first<{ encrypted_value: string }>(
      `SELECT encrypted_value FROM protocol_storage WHERE account_id = ? AND storage_key = ?`,
      [this.#accountId, key],
    );
    if (!row) return undefined;
    try {
      const raw = await this.#crypto.decrypt(row.encrypted_value);
      return JSON.parse(raw) as Storage["Value"];
    } catch {
      return undefined;
    }
  }

  public async delete(key: Storage["Key"]): Promise<void> {
    await this.#sql.run(
      `DELETE FROM protocol_storage WHERE account_id = ? AND storage_key = ?`,
      [this.#accountId, key],
    );
  }

  public async clear(): Promise<void> {
    await this.#sql.run(`DELETE FROM protocol_storage WHERE account_id = ?`, [this.#accountId]);
  }

  public async migrate(storage: BaseStorage): Promise<void> {
    const rows = await this.#sql.all<{ storage_key: string; encrypted_value: string }>(
      `SELECT storage_key, encrypted_value FROM protocol_storage WHERE account_id = ?`,
      [this.#accountId],
    );
    for (const row of rows) {
      const raw = await this.#crypto.decrypt(row.encrypted_value);
      await storage.set(row.storage_key, JSON.parse(raw) as Storage["Value"]);
    }
  }
}
