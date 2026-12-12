import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { exportSession } from '../capabilities/session/export.mjs';
import { decodeZstdFrames, runImport, syncFromAntigravity, syncFromDsh } from '../capabilities/session/import.mjs';
import { openSessionsWritable } from '../capabilities/session/schema.mjs';
import {
  listSessions,
  openSessionsReadOnly,
  renderShowMarkdown,
  searchSessions,
  showSession,
  statsSessions,
} from '../capabilities/session/session.mjs';

function createFixtureDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sources (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, root TEXT NOT NULL);
    CREATE TABLE source_sessions (
      id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, native_id TEXT NOT NULL,
      tenant TEXT NOT NULL DEFAULT 'default', title TEXT, started_at INTEGER,
      turn_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', last_seen_at INTEGER
    );
    CREATE TABLE turns (
      id INTEGER PRIMARY KEY, source_session_id INTEGER NOT NULL, seq INTEGER NOT NULL,
      ts INTEGER NOT NULL, model TEXT, translated_model TEXT, status TEXT NOT NULL DEFAULT 'ok',
      error_kind TEXT, subscription TEXT, ms INTEGER, prompt_tokens INTEGER,
      completion_tokens INTEGER, cache_tokens INTEGER, cache_write_tokens INTEGER
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY, turn_id INTEGER NOT NULL, seq INTEGER NOT NULL,
      role TEXT NOT NULL, name TEXT, tool_call_id TEXT, origin TEXT
    );
    CREATE TABLE parts (
      id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL, idx INTEGER NOT NULL,
      type TEXT NOT NULL, text TEXT, meta_json TEXT
    );
    CREATE VIRTUAL TABLE parts_fts USING fts5(text, tokenize='trigram');
    CREATE TRIGGER trg_parts_fts_ai AFTER INSERT ON parts WHEN NEW.type = 'text' BEGIN
      INSERT INTO parts_fts(rowid, text) VALUES (NEW.id, NEW.text);
    END;
  `);

  const now = Date.now();
  db.prepare('INSERT INTO sources (id, kind, root) VALUES (1, ?, ?)').run('gateway', '/tmp/gw');
  db.prepare(`INSERT INTO source_sessions (id, source_id, native_id, tenant, title, started_at, turn_count, status, last_seen_at)
    VALUES (1, 1, 'sess-alpha', 'main', 'Fix OpenCLI timeout', ?, 2, 'active', ?)`).run(now - 3600_000, now - 60_000);
  db.prepare(`INSERT INTO source_sessions (id, source_id, native_id, tenant, title, started_at, turn_count, status, last_seen_at)
    VALUES (2, 1, 'sess-beta', 'dsh', 'Deploy fstack', ?, 1, 'active', ?)`).run(now - 7200_000, now - 1800_000);

  db.prepare(`INSERT INTO turns (id, source_session_id, seq, ts, model, status, ms, prompt_tokens, completion_tokens, cache_tokens)
    VALUES (1, 1, 1, ?, 'model-a', 'ok', 420, 1000, 200, 500)`).run(now - 120_000);
  db.prepare(`INSERT INTO turns (id, source_session_id, seq, ts, model, status, ms, prompt_tokens, completion_tokens, cache_tokens)
    VALUES (2, 1, 2, ?, 'model-a', 'ok', 310, 1200, 150, 600)`).run(now - 60_000);
  db.prepare(`INSERT INTO turns (id, source_session_id, seq, ts, model, status, ms, prompt_tokens, completion_tokens, cache_tokens)
    VALUES (3, 2, 1, ?, 'model-b', 'error', 900, 800, 0, 0)`).run(now - 1800_000);

  db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (1, 1, 1, ?)').run('user');
  db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (2, 1, 2, ?)').run('assistant');
  db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (3, 2, 1, ?)').run('assistant');
  db.prepare('INSERT INTO messages (id, turn_id, seq, role, tool_call_id) VALUES (4, 2, 2, ?, ?)').run('tool', 'tc-1');
  db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (5, 3, 1, ?)').run('user');

  db.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (1, 1, 0, ?, ?)').run('text', 'Check opencli timeout issue');
  db.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (2, 2, 0, ?, ?)').run('reasoning', 'Secret chain of thought');
  db.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (3, 2, 1, ?, ?)').run('text', 'Increased timeout to 45s.');
  db.prepare('INSERT INTO parts (id, message_id, idx, type, text, meta_json) VALUES (4, 3, 0, ?, ?, ?)').run('tool_call', '{"url":"https://x.com"}', '{"id":"tc-1","name":"web_fetch"}');
  db.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (5, 4, 0, ?, ?)').run('tool_result', 'OK 200');
  db.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (6, 5, 0, ?, ?)').run('text', '部署 fstack 到新机器');

  db.close();
}

test('session list, show, search (FTS + short LIKE), stats, and export work on sqlite fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-session-test-'));
  const dbPath = path.join(dir, 'sessions.db');
  createFixtureDb(dbPath);
  const db = openSessionsReadOnly(dbPath);
  try {
    const all = listSessions(db, { limit: 10 });
    assert.equal(all.length, 2);
    assert.equal(all[0].id, 'sess-alpha');
    assert.equal(listSessions(db, { tenant: 'dsh' }).length, 1);

    const defaultShow = showSession(db, 'sess-alpha');
    assert.equal(defaultShow.skipped_turns, 1);
    const mdDefault = renderShowMarkdown(defaultShow);
    assert.equal(mdDefault.includes('Secret chain of thought'), false);
    assert.equal(mdDefault.includes('web_fetch'), false);
    assert.match(mdDefault, /Increased timeout to 45s\./);

    const fullShow = showSession(db, 'sess-alpha', { full: true });
    const mdFull = renderShowMarkdown(fullShow);
    assert.equal(fullShow.skipped_turns, 0);
    assert.match(mdFull, /Secret chain of thought/);
    assert.match(mdFull, /web_fetch/);

    const ftsHits = searchSessions(db, { query: 'opencli' });
    assert.equal(ftsHits.mode, 'fts_trigram');
    assert.equal(ftsHits.hits.length, 1);
    assert.equal(ftsHits.hits[0].session_id, 'sess-alpha');

    const shortHits = searchSessions(db, { query: '部署' });
    assert.equal(shortHits.mode, 'like');
    assert.equal(shortHits.hits.length, 1);
    assert.equal(shortHits.hits[0].session_id, 'sess-beta');

    const st = statsSessions(db, { days: 14 });
    assert.equal(st.window_days, 14);
    assert.equal(Number(st.totals.turns), 3);
    assert.equal(Number(st.totals.ok), 2);
    assert.equal(Number(st.totals.errors), 1);

    // Export Markdown & JSONL
    const expMd = exportSession(db, 'sess-alpha');
    assert.equal(expMd.format, 'md');
    assert.match(expMd.content, /Increased timeout to 45s\./);

    const expJsonl = exportSession(db, 'sess-alpha', { jsonl: true, full: true });
    assert.equal(expJsonl.format, 'jsonl');
    const jsonlRows = expJsonl.content.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(jsonlRows.length, 4);
    assert.equal(jsonlRows[2].tool_calls[0].name, 'web_fetch');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session import syncs DSH multi-frame zstd and Antigravity transcripts incrementally', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-session-import-'));
  try {
    const dbPath = path.join(dir, 'sessions.db');
    const dshRoot = path.join(dir, 'dsh');
    const agyRoot = path.join(dir, 'agy');

    // DSH multi-frame zstd session
    const dshSessionDir = path.join(dshRoot, 'proj1', 'session-dsh-1');
    fs.mkdirSync(dshSessionDir, { recursive: true });
    const now = Date.now();
    const frame1 = Buffer.from([
      JSON.stringify({ type: 'session', id: 'dsh-1', createdAt: now - 5000, cwd: '/tmp/proj1' }),
      JSON.stringify({ type: 'session/title', seq: 1, time: now - 4000, data: { title: 'DSH Task' } }),
      JSON.stringify({ type: 'step/start', seq: 2, time: now - 3000, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'request/context', seq: 3, time: now - 2900, data: { model: 'model-a' } }),
    ].join('\n') + '\n');
    const frame2 = Buffer.from([
      JSON.stringify({ type: 'user/message', seq: 4, time: now - 2800, data: { message: { content: 'hello dsh' } } }),
      JSON.stringify({ type: 'assistant/message', seq: 5, time: now - 2000, data: { turn: 1, step: 1, message: { content: 'hi from dsh' }, usage: { inputTokens: 10, outputTokens: 5 } } }),
    ].join('\n') + '\n');
    const multiFrame = Buffer.concat([zlib.zstdCompressSync(frame1), zlib.zstdCompressSync(frame2)]);
    assert.match(decodeZstdFrames(multiFrame), /hi from dsh/);
    fs.writeFileSync(path.join(dshSessionDir, 'session.v4.jsonl.zstd'), multiFrame);

    // Antigravity transcript
    const agyLogs = path.join(agyRoot, 'brain', 'agy-1', '.system_generated', 'logs');
    fs.mkdirSync(agyLogs, { recursive: true });
    fs.writeFileSync(path.join(agyLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(now - 4000).toISOString(), content: '<USER_REQUEST>\nTest agy import\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(now - 3000).toISOString(), status: 'DONE', model: 'model-c', thinking: 'think', content: 'Imported agy!', input_tokens: 20, output_tokens: 8, cache_read_tokens: 100 }),
    ].join('\n') + '\n');

    const db = openSessionsWritable(dbPath);
    try {
      const dshStat = syncFromDsh(db, { root: dshRoot });
      assert.equal(dshStat.sessions_added, 1);
      assert.equal(dshStat.turns_added, 1);

      const agyStat = syncFromAntigravity(db, { root: agyRoot });
      assert.equal(agyStat.sessions_added, 1);
      assert.equal(agyStat.turns_added, 1);

      // Second run skips unchanged sessions
      const dshStat2 = syncFromDsh(db, { root: dshRoot });
      assert.equal(dshStat2.skipped_sessions, 1);
      assert.equal(dshStat2.turns_added, 0);

      const list = listSessions(db);
      assert.equal(list.length, 2);
      const hits = searchSessions(db, { query: 'Imported agy' });
      assert.equal(hits.hits[0].session_id, 'agy-1');
    } finally {
      db.close();
    }

    // runImport wrapper + timer throttle
    const fstackHome = path.join(dir, 'fstack-home');
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(
      path.join(fstackHome, 'config.json'),
      JSON.stringify({
        capabilities: { session: true },
        session: {
          db_path: dbPath,
          sync: { sources: ['dsh', 'antigravity'], interval_minutes: 5, dsh_root: dshRoot, antigravity_root: agyRoot },
        },
      }),
    );
    const run1 = runImport({ homeDir: fstackHome, timer: true, env: {} });
    assert.equal(run1.ok, true);
    assert.equal(run1.results.length, 2);
    const run2 = runImport({ homeDir: fstackHome, timer: true, env: {} });
    assert.equal(run2.skipped, 'interval');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
