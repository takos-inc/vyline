// Typed SQLite repository over Takoserver edge.sql@1.0.0.
// Enforces integer booleans (0/1), bounded parameter counts, and explicit limits.

import type {
  AccountSettings,
  Chat,
  ChatKind,
  Message,
  MessageContentMeta,
  SavedSession,
  TalkPollEvent,
} from "../../packages/types/src/index.js";
import type { SqlClient } from "./bindings.js";

export interface AccountRow {
  account_id: string;
  mid: string | null;
  display_name: string | null;
  picture_path: string | null;
  status_message: string | null;
  device_mode: string;
  encrypted_auth_token: string | null;
  encrypted_refresh_token: string | null;
  token_expire_at: number | null;
  encrypted_qr_cert: string | null;
  encrypted_email_cert: string | null;
  ops_revision: number;
  global_rev: number;
  individual_rev: number;
  active: number;
  reauth_required: number;
  saved_at: string;
  updated_at: number;
}

export interface ChatRow {
  account_id: string;
  chat_mid: string;
  name: string;
  kind: string;
  thumbnail_url: string | null;
  last_message_id: string | null;
  last_message_time: number;
  last_message_preview: string | null;
  unread_count: number;
  notification_disabled: number;
  prevented_join_by_ticket: number;
  is_official: number;
  is_self: number;
  locked: number;
  raw_json: string | null;
  updated_at: number;
}

export interface MessageRow {
  account_id: string;
  chat_mid: string;
  message_id: string;
  sender_mid: string;
  content_type: string;
  text: string | null;
  created_time: number;
  delivered_time: number;
  revoked: number;
  metadata_json: string | null;
  raw_json: string | null;
}

export interface ContactRow {
  account_id: string;
  mid: string;
  display_name: string;
  picture_path: string | null;
  thumbnail_url: string | null;
  status_message: string | null;
  blocked: number;
  display_name_override: string | null;
  updated_at: number;
}

export interface ReadReceiptRow {
  account_id: string;
  chat_mid: string;
  reader_mid: string;
  last_read_message_id: string;
  updated_at: number;
}

export interface SubdeviceRow {
  id: string;
  account_id: string;
  name: string;
  platform: string;
  token_hash: string;
  blocked: number;
  created_at: string;
  last_seen_at: string | null;
}

export function defaultAccountSettings(displayName = ""): AccountSettings {
  return {
    schemaVersion: 1,
    setup: { completed: true, step: 0 },
    displayName,
    theme: { preset: "default", mode: "system" },
    notifications: { enabled: true, sounds: true },
    storage: { autoDownload: false },
    privacy: { showReadReceipts: true, includeMessageTextInLogs: false },
    debug: { enabled: false, retentionDays: 7, level: "info", allowAutoShare: false },
    handoff: {},
    performance: { reducedMotion: false, maxCachedMessages: 500 },
    layout: { initialTab: "chat", compact: false },
    auth: { tokenRefreshLeadSeconds: 7 * 24 * 3600 },
  };
}

export function rowToSavedSession(row: AccountRow): SavedSession {
  return {
    accountId: row.account_id,
    savedAt: row.saved_at,
    hasToken: Boolean(row.encrypted_auth_token),
    active: row.active === 1,
    reauthRequired: row.reauth_required === 1,
    mid: row.mid ?? undefined,
    displayName: row.display_name ?? undefined,
    picturePath: row.picture_path ?? undefined,
    statusMessage: row.status_message ?? undefined,
    hasRefreshToken: Boolean(row.encrypted_refresh_token),
    tokenRefreshAt: row.token_expire_at ?? undefined,
  };
}

export function rowToChat(row: ChatRow): Chat {
  const kind = (["group", "room", "direct", "unknown"].includes(row.kind)
    ? row.kind
    : "unknown") as ChatKind;
  return {
    mid: row.chat_mid,
    name: row.name,
    hasMessages: Boolean(row.last_message_id || row.last_message_time > 0),
    kind,
    lastMessageTime: Number(row.last_message_time ?? 0),
    lastMessageId: row.last_message_id ?? undefined,
    thumbnailUrl: row.thumbnail_url ?? undefined,
    lastMessagePreview: row.last_message_preview ?? undefined,
    unreadCount: Number(row.unread_count ?? 0),
    isOfficial: row.is_official === 1,
    isSelf: row.is_self === 1,
    notificationDisabled: row.notification_disabled === 1,
    preventedJoinByTicket: row.prevented_join_by_ticket === 1,
  };
}

export function rowToMessage(row: MessageRow, selfMid?: string | null): Message {
  let metadata: MessageContentMeta | null = null;
  if (row.metadata_json) {
    try {
      metadata = JSON.parse(row.metadata_json) as MessageContentMeta;
    } catch {
      metadata = null;
    }
  }
  const isMyMessage = Boolean(selfMid && row.sender_mid === selfMid);
  return {
    id: row.message_id,
    from: row.sender_mid,
    to: row.chat_mid,
    text: row.revoked === 1 ? null : row.text,
    contentType: row.content_type,
    createdTime: Number(row.created_time ?? 0),
    isMyMessage,
    contentMetadata: metadata,
    messageState:
      row.revoked === 1 ? (isMyMessage ? "revoked-by-self" : "revoked-by-other") : "normal",
  };
}

export class DbRepo {
  #sql: SqlClient;

  constructor(sql: SqlClient) {
    this.#sql = sql;
  }

  // ─── App Settings (including Background Sync ON/OFF) ──────

  async getSetting(key: string): Promise<string | null> {
    const row = await this.#sql.first<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = ?`,
      [key],
    );
    return row?.value ?? null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.#sql.run(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [key, value, Date.now()],
    );
  }

  async getBackgroundSyncEnabled(): Promise<boolean> {
    const val = await this.getSetting("background_sync_enabled");
    return val === "1" || val === "true";
  }

  async setBackgroundSyncEnabled(enabled: boolean): Promise<void> {
    await this.setSetting("background_sync_enabled", enabled ? "1" : "0");
  }

  async getLastBackgroundSyncAt(): Promise<string | null> {
    return this.getSetting("last_background_sync_at");
  }

  async setLastBackgroundSyncAt(iso: string): Promise<void> {
    await this.setSetting("last_background_sync_at", iso);
  }

  // ─── Accounts ─────────────────────────────────────────────

  async listAccounts(): Promise<AccountRow[]> {
    return this.#sql.all<AccountRow>(`SELECT * FROM accounts ORDER BY updated_at DESC LIMIT 64`);
  }

  async listActiveAccounts(): Promise<AccountRow[]> {
    return this.#sql.all<AccountRow>(
      `SELECT * FROM accounts WHERE active = 1 AND encrypted_auth_token IS NOT NULL AND reauth_required = 0 ORDER BY updated_at DESC LIMIT 32`,
    );
  }

  async getAccount(accountId: string): Promise<AccountRow | null> {
    return this.#sql.first<AccountRow>(`SELECT * FROM accounts WHERE account_id = ?`, [accountId]);
  }

  async upsertAccount(input: {
    accountId: string;
    mid?: string | null;
    displayName?: string | null;
    picturePath?: string | null;
    statusMessage?: string | null;
    deviceMode?: string;
    encryptedAuthToken?: string | null;
    encryptedRefreshToken?: string | null;
    tokenExpireAt?: number | null;
    encryptedQrCert?: string | null;
    encryptedEmailCert?: string | null;
    active?: boolean;
    reauthRequired?: boolean;
  }): Promise<void> {
    const now = Date.now();
    const existing = await this.getAccount(input.accountId);
    const savedAt = existing?.saved_at ?? new Date(now).toISOString();
    await this.#sql.run(
      `INSERT INTO accounts (
        account_id, mid, display_name, picture_path, status_message, device_mode,
        encrypted_auth_token, encrypted_refresh_token, token_expire_at,
        encrypted_qr_cert, encrypted_email_cert,
        ops_revision, global_rev, individual_rev,
        active, reauth_required, saved_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id) DO UPDATE SET
        mid = COALESCE(excluded.mid, accounts.mid),
        display_name = COALESCE(excluded.display_name, accounts.display_name),
        picture_path = COALESCE(excluded.picture_path, accounts.picture_path),
        status_message = COALESCE(excluded.status_message, accounts.status_message),
        device_mode = excluded.device_mode,
        encrypted_auth_token = COALESCE(excluded.encrypted_auth_token, accounts.encrypted_auth_token),
        encrypted_refresh_token = COALESCE(excluded.encrypted_refresh_token, accounts.encrypted_refresh_token),
        token_expire_at = COALESCE(excluded.token_expire_at, accounts.token_expire_at),
        encrypted_qr_cert = COALESCE(excluded.encrypted_qr_cert, accounts.encrypted_qr_cert),
        encrypted_email_cert = COALESCE(excluded.encrypted_email_cert, accounts.encrypted_email_cert),
        active = excluded.active,
        reauth_required = excluded.reauth_required,
        updated_at = excluded.updated_at`,
      [
        input.accountId,
        input.mid ?? existing?.mid ?? null,
        input.displayName ?? existing?.display_name ?? null,
        input.picturePath ?? existing?.picture_path ?? null,
        input.statusMessage ?? existing?.status_message ?? null,
        input.deviceMode ?? existing?.device_mode ?? "IOSIPAD",
        input.encryptedAuthToken !== undefined
          ? input.encryptedAuthToken
          : (existing?.encrypted_auth_token ?? null),
        input.encryptedRefreshToken !== undefined
          ? input.encryptedRefreshToken
          : (existing?.encrypted_refresh_token ?? null),
        input.tokenExpireAt !== undefined ? input.tokenExpireAt : (existing?.token_expire_at ?? null),
        input.encryptedQrCert !== undefined
          ? input.encryptedQrCert
          : (existing?.encrypted_qr_cert ?? null),
        input.encryptedEmailCert !== undefined
          ? input.encryptedEmailCert
          : (existing?.encrypted_email_cert ?? null),
        existing?.ops_revision ?? 0,
        existing?.global_rev ?? 0,
        existing?.individual_rev ?? 0,
        (input.active ?? true) ? 1 : 0,
        (input.reauthRequired ?? false) ? 1 : 0,
        savedAt,
        now,
      ],
    );
  }

  async updateAccountRevisions(
    accountId: string,
    revs: { opsRevision: number; globalRev: number; individualRev: number },
  ): Promise<void> {
    await this.#sql.run(
      `UPDATE accounts SET ops_revision = ?, global_rev = ?, individual_rev = ?, updated_at = ?
       WHERE account_id = ?`,
      [revs.opsRevision, revs.globalRev, revs.individualRev, Date.now(), accountId],
    );
  }

  async setAccountReauthRequired(accountId: string, reauthRequired: boolean): Promise<void> {
    await this.#sql.run(
      `UPDATE accounts SET reauth_required = ?, updated_at = ? WHERE account_id = ?`,
      [reauthRequired ? 1 : 0, Date.now(), accountId],
    );
  }

  async clearAccountSession(accountId: string): Promise<void> {
    await this.#sql.run(
      `UPDATE accounts SET encrypted_auth_token = NULL, encrypted_refresh_token = NULL, active = 0, updated_at = ?
       WHERE account_id = ?`,
      [Date.now(), accountId],
    );
  }

  async deleteAccount(accountId: string): Promise<void> {
    await this.#sql.transaction([
      { sql: `DELETE FROM events WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM read_receipts WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM messages WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM chats WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM contacts WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM protocol_storage WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM web_push_subscriptions WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM subdevices WHERE account_id = ?`, params: [accountId] },
      { sql: `DELETE FROM accounts WHERE account_id = ?`, params: [accountId] },
    ]);
  }

  // ─── Chats ────────────────────────────────────────────────

  async listChats(accountId: string, limit = 200): Promise<ChatRow[]> {
    return this.#sql.all<ChatRow>(
      `SELECT * FROM chats WHERE account_id = ? ORDER BY last_message_time DESC, updated_at DESC LIMIT ?`,
      [accountId, Math.min(500, Math.max(1, limit))],
    );
  }

  async getChat(accountId: string, chatMid: string): Promise<ChatRow | null> {
    return this.#sql.first<ChatRow>(
      `SELECT * FROM chats WHERE account_id = ? AND chat_mid = ?`,
      [accountId, chatMid],
    );
  }

  async upsertChat(
    accountId: string,
    chat: {
      chatMid: string;
      name: string;
      kind: ChatKind;
      thumbnailUrl?: string | null;
      lastMessageId?: string | null;
      lastMessageTime?: number;
      lastMessagePreview?: string | null;
      unreadCount?: number;
      notificationDisabled?: boolean;
      preventedJoinByTicket?: boolean;
      isOfficial?: boolean;
      isSelf?: boolean;
      rawJson?: string | null;
    },
  ): Promise<void> {
    await this.#sql.run(
      `INSERT INTO chats (
        account_id, chat_mid, name, kind, thumbnail_url,
        last_message_id, last_message_time, last_message_preview, unread_count,
        notification_disabled, prevented_join_by_ticket, is_official, is_self,
        locked, raw_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      ON CONFLICT(account_id, chat_mid) DO UPDATE SET
        name = CASE WHEN excluded.name != '' THEN excluded.name ELSE chats.name END,
        kind = excluded.kind,
        thumbnail_url = COALESCE(excluded.thumbnail_url, chats.thumbnail_url),
        last_message_id = COALESCE(excluded.last_message_id, chats.last_message_id),
        last_message_time = MAX(chats.last_message_time, excluded.last_message_time),
        last_message_preview = COALESCE(excluded.last_message_preview, chats.last_message_preview),
        unread_count = excluded.unread_count,
        notification_disabled = excluded.notification_disabled,
        prevented_join_by_ticket = excluded.prevented_join_by_ticket,
        is_official = excluded.is_official,
        is_self = excluded.is_self,
        raw_json = COALESCE(excluded.raw_json, chats.raw_json),
        updated_at = excluded.updated_at`,
      [
        accountId,
        chat.chatMid,
        chat.name,
        chat.kind,
        chat.thumbnailUrl ?? null,
        chat.lastMessageId ?? null,
        Number(chat.lastMessageTime ?? 0),
        chat.lastMessagePreview ?? null,
        Number(chat.unreadCount ?? 0),
        chat.notificationDisabled ? 1 : 0,
        chat.preventedJoinByTicket ? 1 : 0,
        chat.isOfficial ? 1 : 0,
        chat.isSelf ? 1 : 0,
        chat.rawJson ?? null,
        Date.now(),
      ],
    );
  }

  async listLockedChatMids(accountId: string): Promise<string[]> {
    const rows = await this.#sql.all<{ chat_mid: string }>(
      `SELECT chat_mid FROM chats WHERE account_id = ? AND locked = 1 LIMIT 500`,
      [accountId],
    );
    return rows.map((r) => r.chat_mid);
  }

  async setChatLocked(accountId: string, chatMid: string, locked: boolean): Promise<void> {
    await this.#sql.run(
      `UPDATE chats SET locked = ?, updated_at = ? WHERE account_id = ? AND chat_mid = ?`,
      [locked ? 1 : 0, Date.now(), accountId, chatMid],
    );
  }

  async markChatUnreadZero(accountId: string, chatMid: string): Promise<void> {
    await this.#sql.run(
      `UPDATE chats SET unread_count = 0, updated_at = ? WHERE account_id = ? AND chat_mid = ?`,
      [Date.now(), accountId, chatMid],
    );
  }

  async deleteChat(accountId: string, chatMid: string): Promise<void> {
    await this.#sql.run(`DELETE FROM chats WHERE account_id = ? AND chat_mid = ?`, [
      accountId,
      chatMid,
    ]);
  }

  // ─── Messages ─────────────────────────────────────────────

  async upsertMessage(
    accountId: string,
    msg: {
      chatMid: string;
      messageId: string;
      senderMid: string;
      contentType: string;
      text: string | null;
      createdTime: number;
      deliveredTime?: number;
      revoked?: boolean;
      metadata?: Record<string, unknown> | null;
      rawJson?: string | null;
    },
  ): Promise<void> {
    await this.#sql.run(
      `INSERT INTO messages (
        account_id, chat_mid, message_id, sender_mid, content_type, text,
        created_time, delivered_time, revoked, metadata_json, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, message_id) DO UPDATE SET
        text = COALESCE(excluded.text, messages.text),
        content_type = excluded.content_type,
        revoked = MAX(messages.revoked, excluded.revoked),
        metadata_json = COALESCE(excluded.metadata_json, messages.metadata_json),
        raw_json = COALESCE(excluded.raw_json, messages.raw_json)`,
      [
        accountId,
        msg.chatMid,
        msg.messageId,
        msg.senderMid,
        msg.contentType,
        msg.text,
        Number(msg.createdTime ?? 0),
        Number(msg.deliveredTime ?? msg.createdTime ?? 0),
        msg.revoked ? 1 : 0,
        msg.metadata ? JSON.stringify(msg.metadata) : null,
        msg.rawJson ?? null,
      ],
    );
  }

  async getMessage(accountId: string, messageId: string): Promise<MessageRow | null> {
    return this.#sql.first<MessageRow>(
      `SELECT * FROM messages WHERE account_id = ? AND message_id = ?`,
      [accountId, messageId],
    );
  }

  async listMessages(
    accountId: string,
    chatMid: string,
    limit = 30,
    beforeTime?: number,
  ): Promise<MessageRow[]> {
    const safeLimit = Math.min(200, Math.max(1, limit));
    if (beforeTime && beforeTime > 0) {
      return this.#sql.all<MessageRow>(
        `SELECT * FROM messages WHERE account_id = ? AND chat_mid = ? AND created_time < ?
         ORDER BY created_time DESC LIMIT ?`,
        [accountId, chatMid, beforeTime, safeLimit],
      );
    }
    return this.#sql.all<MessageRow>(
      `SELECT * FROM messages WHERE account_id = ? AND chat_mid = ?
       ORDER BY created_time DESC LIMIT ?`,
      [accountId, chatMid, safeLimit],
    );
  }

  async listMessagesAfter(
    accountId: string,
    chatMid: string,
    afterMessageId: string,
    limit = 25,
  ): Promise<MessageRow[]> {
    const anchor = await this.getMessage(accountId, afterMessageId);
    const safeLimit = Math.min(200, Math.max(1, limit));
    if (!anchor) {
      return this.listMessages(accountId, chatMid, safeLimit);
    }
    return this.#sql.all<MessageRow>(
      `SELECT * FROM messages WHERE account_id = ? AND chat_mid = ? AND created_time > ?
       ORDER BY created_time ASC LIMIT ?`,
      [accountId, chatMid, anchor.created_time, safeLimit],
    );
  }

  async searchMessages(
    accountId: string,
    chatMid: string,
    query: string,
    limit = 50,
  ): Promise<MessageRow[]> {
    // Use instr(lower(text), lower(?)) instead of LIKE to avoid Cloudflare D1's
    // 50-byte LIKE pattern length limit (especially for multibyte Japanese text).
    const capped = query.slice(0, 200);
    return this.#sql.all<MessageRow>(
      `SELECT * FROM messages
       WHERE account_id = ? AND chat_mid = ? AND revoked = 0 AND text IS NOT NULL AND instr(lower(text), lower(?)) > 0
       ORDER BY created_time DESC LIMIT ?`,
      [accountId, chatMid, capped, Math.min(200, Math.max(1, limit))],
    );
  }

  async markMessageRevoked(accountId: string, messageId: string): Promise<void> {
    await this.#sql.run(
      `UPDATE messages SET revoked = 1 WHERE account_id = ? AND message_id = ?`,
      [accountId, messageId],
    );
  }

  async deleteMessage(accountId: string, chatMid: string, messageId: string): Promise<void> {
    await this.#sql.run(
      `DELETE FROM messages WHERE account_id = ? AND chat_mid = ? AND message_id = ?`,
      [accountId, chatMid, messageId],
    );
  }

  // ─── Read Receipts ────────────────────────────────────────

  async upsertReadReceipt(
    accountId: string,
    chatMid: string,
    readerMid: string,
    lastReadMessageId: string,
  ): Promise<void> {
    await this.#sql.run(
      `INSERT INTO read_receipts (account_id, chat_mid, reader_mid, last_read_message_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_id, chat_mid, reader_mid) DO UPDATE SET
         last_read_message_id = excluded.last_read_message_id,
         updated_at = excluded.updated_at`,
      [accountId, chatMid, readerMid, lastReadMessageId, Date.now()],
    );
  }

  async listReadReceipts(accountId: string, chatMid: string): Promise<ReadReceiptRow[]> {
    return this.#sql.all<ReadReceiptRow>(
      `SELECT * FROM read_receipts WHERE account_id = ? AND chat_mid = ? LIMIT 500`,
      [accountId, chatMid],
    );
  }

  // ─── Contacts ─────────────────────────────────────────────

  async upsertContact(
    accountId: string,
    contact: {
      mid: string;
      displayName: string;
      picturePath?: string | null;
      thumbnailUrl?: string | null;
      statusMessage?: string | null;
      blocked?: boolean;
      displayNameOverride?: string | null;
    },
  ): Promise<void> {
    const blockedParam = contact.blocked === undefined ? null : contact.blocked ? 1 : 0;
    await this.#sql.run(
      `INSERT INTO contacts (
        account_id, mid, display_name, picture_path, thumbnail_url,
        status_message, blocked, display_name_override, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
      ON CONFLICT(account_id, mid) DO UPDATE SET
        display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE contacts.display_name END,
        picture_path = COALESCE(excluded.picture_path, contacts.picture_path),
        thumbnail_url = COALESCE(excluded.thumbnail_url, contacts.thumbnail_url),
        status_message = COALESCE(excluded.status_message, contacts.status_message),
        blocked = COALESCE(?, contacts.blocked),
        display_name_override = COALESCE(excluded.display_name_override, contacts.display_name_override),
        updated_at = excluded.updated_at`,
      [
        accountId,
        contact.mid,
        contact.displayName,
        contact.picturePath ?? null,
        contact.thumbnailUrl ?? null,
        contact.statusMessage ?? null,
        blockedParam,
        contact.displayNameOverride ?? null,
        Date.now(),
        blockedParam,
      ],
    );
  }

  async getContact(accountId: string, mid: string): Promise<ContactRow | null> {
    return this.#sql.first<ContactRow>(
      `SELECT * FROM contacts WHERE account_id = ? AND mid = ?`,
      [accountId, mid],
    );
  }

  async listContacts(accountId: string, limit = 500): Promise<ContactRow[]> {
    return this.#sql.all<ContactRow>(
      `SELECT * FROM contacts WHERE account_id = ? ORDER BY updated_at DESC LIMIT ?`,
      [accountId, Math.min(1000, Math.max(1, limit))],
    );
  }

  async listBlockedContactMids(accountId: string): Promise<string[]> {
    const rows = await this.#sql.all<{ mid: string }>(
      `SELECT mid FROM contacts WHERE account_id = ? AND blocked = 1 LIMIT 500`,
      [accountId],
    );
    return rows.map((r) => r.mid);
  }

  async setContactBlocked(accountId: string, mid: string, blocked: boolean): Promise<void> {
    const existing = await this.getContact(accountId, mid);
    if (existing) {
      await this.#sql.run(
        `UPDATE contacts SET blocked = ?, updated_at = ? WHERE account_id = ? AND mid = ?`,
        [blocked ? 1 : 0, Date.now(), accountId, mid],
      );
    } else {
      await this.upsertContact(accountId, { mid, displayName: mid, blocked });
    }
  }

  async setContactDisplayNameOverride(
    accountId: string,
    mid: string,
    override: string | null,
  ): Promise<void> {
    await this.#sql.run(
      `UPDATE contacts SET display_name_override = ?, updated_at = ? WHERE account_id = ? AND mid = ?`,
      [override, Date.now(), accountId, mid],
    );
  }

  async deleteContact(accountId: string, mid: string): Promise<void> {
    await this.#sql.run(`DELETE FROM contacts WHERE account_id = ? AND mid = ?`, [accountId, mid]);
  }

  // ─── Events Stream Log ────────────────────────────────────

  async appendEvent(
    accountId: string,
    kind: TalkPollEvent["kind"],
    chatMid: string,
    payload: Omit<TalkPollEvent, "seq">,
  ): Promise<number> {
    await this.#sql.run(
      `INSERT INTO events (account_id, kind, chat_mid, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [accountId, kind, chatMid, JSON.stringify(payload), Date.now()],
    );
    const row = await this.#sql.first<{ seq: number }>(
      `SELECT MAX(seq) AS seq FROM events WHERE account_id = ?`,
      [accountId],
    );
    return Number(row?.seq ?? 0);
  }

  async latestEventSeq(accountId: string): Promise<number> {
    const row = await this.#sql.first<{ seq: number | null }>(
      `SELECT MAX(seq) AS seq FROM events WHERE account_id = ?`,
      [accountId],
    );
    return Number(row?.seq ?? 0);
  }

  async listEventsAfter(accountId: string, cursor: number, limit = 100): Promise<{
    cursor: number;
    events: TalkPollEvent[];
  }> {
    const rows = await this.#sql.all<{ seq: number; payload_json: string }>(
      `SELECT seq, payload_json FROM events WHERE account_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      [accountId, Math.max(0, cursor), Math.min(200, Math.max(1, limit))],
    );
    const events: TalkPollEvent[] = [];
    let nextCursor = cursor;
    for (const row of rows) {
      const seq = Number(row.seq);
      if (seq > nextCursor) nextCursor = seq;
      try {
        const parsed = JSON.parse(row.payload_json) as Omit<TalkPollEvent, "seq">;
        events.push({ ...parsed, seq } as TalkPollEvent);
      } catch {
        // skip malformed event rows
      }
    }
    return { cursor: nextCursor, events };
  }

  async pruneOldEvents(accountId: string, keepRecent = 500): Promise<void> {
    await this.#sql.run(
      `DELETE FROM events WHERE account_id = ? AND seq NOT IN (
         SELECT seq FROM events WHERE account_id = ? ORDER BY seq DESC LIMIT ?
       )`,
      [accountId, accountId, keepRecent],
    );
  }

  // ─── Account Settings ─────────────────────────────────────

  async getAccountSettings(mid: string): Promise<AccountSettings> {
    const row = await this.#sql.first<{ settings_json: string }>(
      `SELECT settings_json FROM account_settings WHERE mid = ?`,
      [mid],
    );
    const base = defaultAccountSettings();
    if (!row) return base;
    try {
      const parsed = JSON.parse(row.settings_json) as Partial<AccountSettings>;
      return {
        ...base,
        ...parsed,
        setup: { ...base.setup, ...(parsed.setup ?? {}) },
        theme: { ...base.theme, ...(parsed.theme ?? {}) },
        notifications: { ...base.notifications, ...(parsed.notifications ?? {}) },
        storage: { ...base.storage, ...(parsed.storage ?? {}) },
        privacy: { ...base.privacy, ...(parsed.privacy ?? {}), includeMessageTextInLogs: false },
        debug: { ...base.debug, ...(parsed.debug ?? {}) },
        handoff: { ...base.handoff, ...(parsed.handoff ?? {}) },
        performance: { ...base.performance, ...(parsed.performance ?? {}) },
        layout: { ...base.layout, ...(parsed.layout ?? {}) },
        auth: { ...base.auth, ...(parsed.auth ?? {}) },
      };
    } catch {
      return base;
    }
  }

  async saveAccountSettings(
    mid: string,
    patch: Partial<AccountSettings>,
  ): Promise<AccountSettings> {
    const current = await this.getAccountSettings(mid);
    const merged: AccountSettings = {
      ...current,
      ...patch,
      schemaVersion: 1,
      setup: { ...current.setup, ...(patch.setup ?? {}) },
      theme: { ...current.theme, ...(patch.theme ?? {}) },
      notifications: { ...current.notifications, ...(patch.notifications ?? {}) },
      storage: { ...current.storage, ...(patch.storage ?? {}) },
      privacy: { ...current.privacy, ...(patch.privacy ?? {}), includeMessageTextInLogs: false },
      debug: { ...current.debug, ...(patch.debug ?? {}) },
      handoff: { ...current.handoff, ...(patch.handoff ?? {}) },
      performance: { ...current.performance, ...(patch.performance ?? {}) },
      layout: { ...current.layout, ...(patch.layout ?? {}) },
      auth: { ...current.auth, ...(patch.auth ?? {}) },
    };
    await this.#sql.run(
      `INSERT INTO account_settings (mid, settings_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(mid) DO UPDATE SET settings_json = excluded.settings_json, updated_at = excluded.updated_at`,
      [mid, JSON.stringify(merged), Date.now()],
    );
    return merged;
  }

  // ─── Web Push Subscriptions ───────────────────────────────

  async upsertPushSubscription(input: {
    id: string;
    accountId: string;
    endpoint: string;
    subscriptionJson: string;
    hideContent: boolean;
    mutedChatIds: string[];
  }): Promise<void> {
    await this.#sql.run(
      `INSERT INTO web_push_subscriptions (
        id, account_id, endpoint, subscription_json, hide_content, muted_chat_ids_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        account_id = excluded.account_id,
        subscription_json = excluded.subscription_json,
        hide_content = excluded.hide_content,
        muted_chat_ids_json = excluded.muted_chat_ids_json,
        updated_at = excluded.updated_at`,
      [
        input.id,
        input.accountId,
        input.endpoint,
        input.subscriptionJson,
        input.hideContent ? 1 : 0,
        JSON.stringify(input.mutedChatIds),
        Date.now(),
      ],
    );
  }

  async deletePushSubscription(accountId: string, endpoint: string): Promise<void> {
    await this.#sql.run(
      `DELETE FROM web_push_subscriptions WHERE account_id = ? AND endpoint = ?`,
      [accountId, endpoint],
    );
  }

  // ─── Subdevices ───────────────────────────────────────────

  async listSubdevices(): Promise<SubdeviceRow[]> {
    return this.#sql.all<SubdeviceRow>(
      `SELECT * FROM subdevices ORDER BY created_at DESC LIMIT 100`,
    );
  }

  async createSubdevice(input: {
    id: string;
    accountId: string;
    name: string;
    platform: string;
    tokenHash: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    await this.#sql.run(
      `INSERT INTO subdevices (id, account_id, name, platform, token_hash, blocked, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      [input.id, input.accountId, input.name, input.platform, input.tokenHash, now, now],
    );
  }

  async setSubdeviceBlocked(id: string, blocked: boolean): Promise<void> {
    await this.#sql.run(`UPDATE subdevices SET blocked = ? WHERE id = ?`, [blocked ? 1 : 0, id]);
  }

  async deleteSubdevice(id: string): Promise<void> {
    await this.#sql.run(`DELETE FROM subdevices WHERE id = ?`, [id]);
  }

  async findSubdeviceByTokenHash(tokenHash: string): Promise<SubdeviceRow | null> {
    return this.#sql.first<SubdeviceRow>(
      `SELECT * FROM subdevices WHERE token_hash = ? AND blocked = 0`,
      [tokenHash],
    );
  }

  async touchSubdevice(id: string): Promise<void> {
    await this.#sql.run(`UPDATE subdevices SET last_seen_at = ? WHERE id = ?`, [
      new Date().toISOString(),
      id,
    ]);
  }
}
