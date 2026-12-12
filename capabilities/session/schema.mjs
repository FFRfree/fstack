/**
 * Shared sessions.db schema v1 and writable opener for session import.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SESSIONS_SCHEMA_VERSION = 1;

export const SESSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id             INTEGER PRIMARY KEY,
  kind           TEXT    NOT NULL,
  root           TEXT    NOT NULL,
  format_version TEXT,
  last_scan_at   INTEGER,
  meta_json      TEXT,
  UNIQUE(kind, root)
);

CREATE TABLE IF NOT EXISTS source_sessions (
  id               INTEGER PRIMARY KEY,
  source_id        INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  native_id        TEXT    NOT NULL,
  parent_native_id TEXT,
  tenant           TEXT    NOT NULL DEFAULT 'default',
  title            TEXT,
  cwd              TEXT,
  model            TEXT,
  started_at       INTEGER,
  ended_at         INTEGER,
  turn_count       INTEGER NOT NULL DEFAULT 0,
  status           TEXT    NOT NULL DEFAULT 'active',
  source_hash      TEXT,
  first_seen_at    INTEGER,
  last_seen_at     INTEGER,
  meta_json        TEXT,
  UNIQUE(source_id, native_id)
);
CREATE INDEX IF NOT EXISTS idx_ss_seen ON source_sessions(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_ss_tenant_seen ON source_sessions(tenant, last_seen_at DESC);

CREATE TABLE IF NOT EXISTS conversations (
  id          INTEGER PRIMARY KEY,
  title       TEXT,
  started_at  INTEGER,
  ended_at    INTEGER
);

CREATE TABLE IF NOT EXISTS conversation_links (
  conversation_id   INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  source_session_id INTEGER NOT NULL REFERENCES source_sessions(id) ON DELETE CASCADE,
  method            TEXT,
  confidence        TEXT,
  evidence_json     TEXT,
  PRIMARY KEY (conversation_id, source_session_id)
);

CREATE TABLE IF NOT EXISTS turns (
  id                 INTEGER PRIMARY KEY,
  source_session_id  INTEGER NOT NULL REFERENCES source_sessions(id) ON DELETE CASCADE,
  seq                INTEGER NOT NULL,
  native_turn_id     TEXT,
  ts                 INTEGER NOT NULL,
  model              TEXT,
  status             TEXT NOT NULL DEFAULT 'ok',
  error_kind         TEXT,
  translated_model   TEXT,
  subscription       TEXT,
  ms                 INTEGER,
  ttft_ms            INTEGER,
  prompt_tokens      INTEGER,
  completion_tokens  INTEGER,
  cache_tokens       INTEGER,
  cache_write_tokens INTEGER,
  request_hash       TEXT,
  inherited_count    INTEGER NOT NULL DEFAULT 0,
  meta_json          TEXT,
  UNIQUE(source_session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(ts);
CREATE INDEX IF NOT EXISTS idx_turns_ss_seq ON turns(source_session_id, seq);

CREATE TABLE IF NOT EXISTS messages (
  id           INTEGER PRIMARY KEY,
  turn_id      INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  role         TEXT    NOT NULL,
  name         TEXT,
  tool_call_id TEXT,
  origin       TEXT,
  meta_json    TEXT,
  UNIQUE(turn_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_turn ON messages(turn_id, seq);

CREATE TABLE IF NOT EXISTS parts (
  id         INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  idx        INTEGER NOT NULL,
  type       TEXT    NOT NULL,
  text       TEXT,
  blob_hash  TEXT,
  meta_json  TEXT,
  UNIQUE(message_id, idx)
);
CREATE INDEX IF NOT EXISTS idx_parts_message ON parts(message_id, idx);

CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts USING fts5(text, tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS trg_parts_fts_ai AFTER INSERT ON parts
WHEN NEW.type = 'text'
BEGIN
  INSERT INTO parts_fts(rowid, text) VALUES (NEW.id, NEW.text);
END;
CREATE TRIGGER IF NOT EXISTS trg_parts_fts_ad AFTER DELETE ON parts
WHEN OLD.type = 'text'
BEGIN
  DELETE FROM parts_fts WHERE rowid = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS trg_parts_fts_au AFTER UPDATE ON parts
WHEN OLD.type = 'text' OR NEW.type = 'text'
BEGIN
  DELETE FROM parts_fts WHERE rowid = OLD.id;
  INSERT INTO parts_fts(rowid, text) SELECT NEW.id, NEW.text WHERE NEW.type = 'text';
END;

CREATE TABLE IF NOT EXISTS import_runs (
  id            INTEGER PRIMARY KEY,
  source_id     INTEGER REFERENCES sources(id) ON DELETE CASCADE,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER,
  cursor_before TEXT,
  cursor_after  TEXT,
  stats_json    TEXT,
  errors_json   TEXT
);
`;

export function ensureSessionsSchema(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const version = Number(row?.user_version ?? 0);
  if (version > SESSIONS_SCHEMA_VERSION) {
    throw new Error(`sessions.db schema v${version} is newer than supported v${SESSIONS_SCHEMA_VERSION}`);
  }
  if (version === SESSIONS_SCHEMA_VERSION) return;
  db.exec('BEGIN');
  try {
    db.exec(SESSIONS_SCHEMA);
    db.exec(`PRAGMA user_version = ${SESSIONS_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

export function openSessionsWritable(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA foreign_keys=ON');
  ensureSessionsSchema(db);
  return db;
}
