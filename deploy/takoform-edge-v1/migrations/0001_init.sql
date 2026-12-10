-- Vyline Edge 1.0 portable SQLite schema (Takoserver D1 / SQLite compatible)

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO app_settings (key, value, updated_at)
VALUES ('background_sync_enabled', '0', 0);

CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY,
  mid TEXT,
  display_name TEXT,
  picture_path TEXT,
  status_message TEXT,
  device_mode TEXT NOT NULL DEFAULT 'IOSIPAD',
  encrypted_auth_token TEXT,
  encrypted_refresh_token TEXT,
  token_expire_at INTEGER,
  encrypted_qr_cert TEXT,
  encrypted_email_cert TEXT,
  ops_revision INTEGER NOT NULL DEFAULT 0,
  global_rev INTEGER NOT NULL DEFAULT 0,
  individual_rev INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  reauth_required INTEGER NOT NULL DEFAULT 0,
  saved_at TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS protocol_storage (
  account_id TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, storage_key)
);

CREATE TABLE IF NOT EXISTS chats (
  account_id TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  thumbnail_url TEXT,
  last_message_id TEXT,
  last_message_time INTEGER NOT NULL DEFAULT 0,
  last_message_preview TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  notification_disabled INTEGER NOT NULL DEFAULT 0,
  prevented_join_by_ticket INTEGER NOT NULL DEFAULT 0,
  is_official INTEGER NOT NULL DEFAULT 0,
  is_self INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_mid)
);

CREATE INDEX IF NOT EXISTS idx_chats_account_recent
  ON chats (account_id, last_message_time DESC);

CREATE TABLE IF NOT EXISTS messages (
  account_id TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sender_mid TEXT NOT NULL,
  content_type TEXT NOT NULL,
  text TEXT,
  created_time INTEGER NOT NULL,
  delivered_time INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT,
  raw_json TEXT,
  PRIMARY KEY (account_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_chat_time
  ON messages (account_id, chat_mid, created_time DESC);

CREATE TABLE IF NOT EXISTS read_receipts (
  account_id TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  reader_mid TEXT NOT NULL,
  last_read_message_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, chat_mid, reader_mid)
);

CREATE TABLE IF NOT EXISTS contacts (
  account_id TEXT NOT NULL,
  mid TEXT NOT NULL,
  display_name TEXT NOT NULL,
  picture_path TEXT,
  thumbnail_url TEXT,
  status_message TEXT,
  blocked INTEGER NOT NULL DEFAULT 0,
  display_name_override TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, mid)
);

CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  chat_mid TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_account_seq
  ON events (account_id, seq);

CREATE TABLE IF NOT EXISTS account_settings (
  mid TEXT PRIMARY KEY,
  settings_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS web_push_subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  subscription_json TEXT NOT NULL,
  hide_content INTEGER NOT NULL DEFAULT 1,
  muted_chat_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_push_account
  ON web_push_subscriptions (account_id);

CREATE TABLE IF NOT EXISTS subdevices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  blocked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);
