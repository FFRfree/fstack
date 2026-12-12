/**
 * Lightweight SQLite ledger for capabilities/cpr (Coding Plan Router).
 * Stores sticky session bindings, sessions, and per-turn usage/latency.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CPR_SCHEMA = `
CREATE TABLE IF NOT EXISTS bindings (
  tenant        TEXT NOT NULL,
  identity_kind TEXT NOT NULL,
  identity_key  TEXT NOT NULL,
  backend       TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (tenant, identity_kind, identity_key)
);

CREATE TABLE IF NOT EXISTS sessions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key  TEXT NOT NULL,
  tenant       TEXT NOT NULL DEFAULT 'default',
  title        TEXT,
  backend      TEXT,
  model        TEXT,
  turn_count   INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  UNIQUE (tenant, session_key)
);
CREATE INDEX IF NOT EXISTS idx_cpr_sessions_seen ON sessions(last_seen_at DESC);

CREATE TABLE IF NOT EXISTS turns (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id         INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
  seq                INTEGER NOT NULL DEFAULT 1,
  ts                 INTEGER NOT NULL,
  tenant             TEXT NOT NULL DEFAULT 'default',
  backend            TEXT,
  model              TEXT,
  translated_model   TEXT,
  status             INTEGER NOT NULL DEFAULT 200,
  error_kind         TEXT,
  ms                 INTEGER,
  ttft_ms            INTEGER,
  prompt_tokens      INTEGER,
  completion_tokens  INTEGER,
  cache_tokens       INTEGER,
  cache_write_tokens INTEGER,
  request_preview    TEXT,
  response_preview   TEXT
);
CREATE INDEX IF NOT EXISTS idx_cpr_turns_ts ON turns(ts DESC);
CREATE INDEX IF NOT EXISTS idx_cpr_turns_session ON turns(session_id, seq DESC);
`;

export class CprLedger {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.db.exec(CPR_SCHEMA);

    this._getBind = this.db.prepare(
      'SELECT backend FROM bindings WHERE tenant = ? AND identity_kind = ? AND identity_key = ?',
    );
    this._setBind = this.db.prepare(`
      INSERT INTO bindings(tenant, identity_kind, identity_key, backend, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(tenant, identity_kind, identity_key) DO UPDATE SET backend = excluded.backend, updated_at = excluded.updated_at
    `);
    this._findSession = this.db.prepare('SELECT id, turn_count, title FROM sessions WHERE tenant = ? AND session_key = ?');
    this._insertSession = this.db.prepare(`
      INSERT INTO sessions(session_key, tenant, title, backend, model, turn_count, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)
    `);
    this._updateSession = this.db.prepare(
      'UPDATE sessions SET backend = ?, model = ?, turn_count = turn_count + 1, last_seen_at = ? WHERE id = ?',
    );
    this._insertTurn = this.db.prepare(`
      INSERT INTO turns(
        session_id, seq, ts, tenant, backend, model, translated_model,
        status, error_kind, ms, ttft_ms,
        prompt_tokens, completion_tokens, cache_tokens, cache_write_tokens,
        request_preview, response_preview
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
  }

  getBinding(tenant, kind, key) {
    const row = this._getBind.get(tenant, kind, key);
    return row ? String(row.backend) : null;
  }

  setBinding(tenant, kind, key, backend, ts = Date.now()) {
    this._setBind.run(tenant, kind, key, backend, ts);
  }

  recordTurn(entry) {
    const ts = entry.ts ?? Date.now();
    const tenant = entry.tenant || 'default';
    const sessionKey = entry.sessionKey || 'anonymous';
    this.db.exec('BEGIN');
    try {
      let sess = this._findSession.get(tenant, sessionKey);
      let sessionId;
      let nextSeq;
      if (!sess) {
        const title = entry.requestPreview ? String(entry.requestPreview).replace(/\s+/g, ' ').trim().slice(0, 80) : null;
        const ins = this._insertSession.run(sessionKey, tenant, title, entry.backend ?? null, entry.model ?? null, ts, ts);
        sessionId = Number(ins.lastInsertRowid);
        nextSeq = 1;
      } else {
        sessionId = Number(sess.id);
        nextSeq = Number(sess.turn_count) + 1;
      }
      this._updateSession.run(entry.backend ?? null, entry.model ?? null, ts, sessionId);
      const turnIns = this._insertTurn.run(
        sessionId,
        nextSeq,
        ts,
        tenant,
        entry.backend ?? null,
        entry.model ?? null,
        entry.translatedModel ?? null,
        entry.status ?? 200,
        entry.errorKind ?? null,
        entry.ms ?? null,
        entry.ttftMs ?? null,
        entry.promptTokens ?? null,
        entry.completionTokens ?? null,
        entry.cacheTokens ?? null,
        entry.cacheWriteTokens ?? null,
        entry.requestPreview ? String(entry.requestPreview).slice(0, 1000) : null,
        entry.responsePreview ? String(entry.responsePreview).slice(0, 2000) : null,
      );
      this.db.exec('COMMIT');
      return Number(turnIns.lastInsertRowid);
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  close() {
    try { this.db.close(); } catch {}
  }
}
