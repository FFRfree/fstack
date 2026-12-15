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
  grepParts,
  listProjects,
  listSessions,
  openSessionsReadOnly,
  parseTimeBound,
  queryCalls,
  renderShowMarkdown,
  resolveSessionId,
  runSessionCli,
  searchSessions,
  showSession,
  statsSessions,
  transcriptSession,
  withSessionDb,
} from '../capabilities/session/session.mjs';
import { cleanMessageText, truncateMiddle } from '../capabilities/session/transcript.mjs';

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

test('transcript cleanup, middle truncation, budgeted ladder, path tree, and turn ranges work', () => {
  const cleaned = cleanMessageText('\x1b[31mError\x1b[0m in <envelope>hidden</envelope> commit 1234567890abcdef\n```ts\nconst a = 1;\nconst b = 2;\n```\nDone.');
  assert.equal(cleaned.includes('\x1b['), false);
  assert.match(cleaned, /<envelope\/>/);
  assert.match(cleaned, /1234567\b/);
  assert.doesNotMatch(cleaned, /1234567890abcdef/);
  assert.match(cleaned, /\[code, 2 lines\]/);

  const mid = truncateMiddle(`HEAD:${'A'.repeat(200)}MIDDLE${'B'.repeat(200)}:TAIL`, 120);
  assert.ok(mid.length <= 120);
  assert.match(mid, /^HEAD:/);
  assert.match(mid, /:TAIL$/);
  assert.match(mid, /chars omitted/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-transcript-test-'));
  try {
    const dbPath = path.join(dir, 'sessions.db');
    const db = openSessionsWritable(dbPath);
    const now = Date.now();
    db.prepare('INSERT INTO sources (id, kind, root) VALUES (1, ?, ?)').run('dsh', '/tmp/dsh');
    db.prepare(`INSERT INTO source_sessions (id, source_id, native_id, tenant, title, cwd, model, started_at, turn_count, status, last_seen_at)
      VALUES (1, 1, 'sess-long-alpha-111', 'dsh', 'Auth Refactor', '/tmp/proj-a', 'm-1', ?, 6, 'active', ?)`)
      .run(now - 3600_000, now - 60_000);

    for (let seq = 1; seq <= 6; seq += 1) {
      db.prepare('INSERT INTO turns (id, source_session_id, seq, ts, model, status) VALUES (?, 1, ?, ?, ?, ?)')
        .run(seq, seq, now - (7 - seq) * 60_000, 'm-1', 'ok');
    }
    // Turn 1: user prompt + 3 consecutive read calls grouped into a path tree
    db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (1, 1, 0, ?), (2, 1, 1, ?)').run('user', 'assistant');
    db.prepare('INSERT INTO messages (id, turn_id, seq, role, tool_call_id) VALUES (3, 1, 2, ?, ?), (4, 1, 3, ?, ?), (5, 1, 4, ?, ?)')
      .run('tool', 'r1', 'tool', 'r2', 'tool', 'r3');
    db.prepare('INSERT INTO parts (message_id, idx, type, text) VALUES (1, 0, ?, ?), (2, 0, ?, ?)')
      .run('text', 'Inspect auth module layout and fix token refresh', 'reasoning', 'Hidden reasoning note');
    db.prepare('INSERT INTO parts (message_id, idx, type, text, meta_json) VALUES (2, 1, ?, ?, ?), (2, 2, ?, ?, ?), (2, 3, ?, ?, ?)')
      .run(
        'tool_call', '{"path":"src/auth/login.ts"}', '{"id":"r1","name":"read"}',
        'tool_call', '{"path":"src/auth/refresh.ts"}', '{"id":"r2","name":"read"}',
        'tool_call', '{"path":"src/config.ts"}', '{"id":"r3","name":"read"}',
      );
    db.prepare('INSERT INTO parts (message_id, idx, type, text, meta_json) VALUES (3, 0, ?, ?, ?), (4, 0, ?, ?, ?), (5, 0, ?, ?, ?)')
      .run('tool_result', 'login code', null, 'tool_result', 'refresh code', null, 'tool_result', 'cfg', null);

    // Turns 2..5: verbose middle turns
    for (let seq = 2; seq <= 5; seq += 1) {
      const uid = seq * 10;
      const aid = seq * 10 + 1;
      db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (?, ?, 0, ?), (?, ?, 1, ?)').run(uid, seq, 'user', aid, seq, 'assistant');
      db.prepare('INSERT INTO parts (message_id, idx, type, text) VALUES (?, 0, ?, ?), (?, 0, ?, ?)')
        .run(uid, 'text', `Step ${seq} user instruction ${'x'.repeat(240)}`, aid, 'text', `Step ${seq} assistant reply ${'y'.repeat(420)}`);
    }

    // Turn 6: final turn with failing bash call
    db.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (60, 6, 0, ?), (61, 6, 1, ?)').run('user', 'assistant');
    db.prepare('INSERT INTO messages (id, turn_id, seq, role, tool_call_id) VALUES (62, 6, 2, ?, ?)').run('tool', 'b1');
    db.prepare('INSERT INTO parts (message_id, idx, type, text, meta_json) VALUES (60, 0, ?, ?, NULL), (61, 0, ?, ?, NULL), (61, 1, ?, ?, ?), (62, 0, ?, ?, ?)')
      .run(
        'text', 'Run tests and confirm fix',
        'text', 'All token refresh tests passed after patch.',
        'tool_call', '{"command":"npm test"}', '{"id":"b1","name":"bash"}',
        'tool_result', 'FAIL exit 1', '{"isError":true}',
      );
    db.close();

    const rdb = openSessionsReadOnly(dbPath);
    try {
      // Path tree grouping at normal call detail when result is omitted
      const turn1 = transcriptSession(rdb, 'sess-long-alpha', { turns: 1, detail: { call: 'normal', result: 'omit' } });
      assert.match(turn1.text, /call read ×3: src\/\{auth\/\{login\.ts, refresh\.ts\}, config\.ts\}/);
      assert.equal(turn1.text.includes('Hidden reasoning note'), false);

      // Thinking requires explicit opt-in
      const turn1Think = transcriptSession(rdb, 'sess-long-alpha', { turns: 1, thinking: true, detail: { thinking: 'full', call: 'brief' } });
      assert.match(turn1Think.text, /Hidden reasoning note/);

      // Tight budget drops from middle outward with marker
      const tight = transcriptSession(rdb, 'sess-long-alpha', { budget: 650 });
      assert.ok(tight.text.length <= 650);
      assert.ok(tight.omitted > 0);
      assert.match(tight.text, /records dropped/);
      assert.match(tight.text, /#1/);
      assert.match(tight.text, /#6/);

      // Negative turn selector via showSession
      const lastOnly = showSession(rdb, 'sess-long-alpha', { turns: -1, tools: true });
      assert.equal(lastOnly.shown.length, 1);
      assert.equal(lastOnly.shown[0].turn.seq, 6);
    } finally {
      rdb.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ID prefix resolution, project/time filters, title search, calls, grep, stats --by tool, and CLI work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-session-omp-'));
  try {
    const dbPath = path.join(dir, 'sessions.db');
    const fstackHome = path.join(dir, 'home');
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({
      capabilities: { session: true },
      timezone: 'UTC',
      session: { db_path: dbPath },
    }));

    const db = openSessionsWritable(dbPath);
    const now = Date.now();
    db.prepare('INSERT INTO sources (id, kind, root) VALUES (1, ?, ?)').run('dsh', '/tmp/dsh');
    db.prepare(`INSERT INTO source_sessions (id, source_id, native_id, tenant, title, cwd, model, started_at, turn_count, status, last_seen_at)
      VALUES
      (1, 1, 'abc111-proj-a', 'dsh', 'Rate Limiter Audit', '/tmp/proj-a', 'm-1', ?, 2, 'active', ?),
      (2, 1, 'abc222-proj-b', 'dsh', 'Deploy Pipeline', '/tmp/proj-b', 'm-2', ?, 1, 'active', ?)`)
      .run(now - 2 * 86_400_000, now - 3600_000, now - 20 * 86_400_000, now - 15 * 86_400_000);

    db.prepare('INSERT INTO turns (id, source_session_id, seq, ts, model, status) VALUES (1, 1, 1, ?, ?, ?), (2, 1, 2, ?, ?, ?), (3, 2, 1, ?, ?, ?)')
      .run(now - 7200_000, 'm-1', 'ok', now - 3600_000, 'm-1', 'ok', now - 15 * 86_400_000, 'm-2', 'ok');

    db.prepare('INSERT INTO messages (id, turn_id, seq, role, tool_call_id) VALUES (1, 1, 0, ?, NULL), (2, 1, 1, ?, NULL), (3, 1, 2, ?, ?), (4, 2, 0, ?, NULL), (5, 2, 1, ?, NULL), (6, 3, 0, ?, NULL), (7, 3, 1, ?, NULL), (8, 3, 2, ?, ?)')
      .run('user', 'assistant', 'tool', 'tc-bash-1', 'user', 'assistant', 'user', 'assistant', 'tool', 'tc-read-1');

    db.prepare('INSERT INTO parts (message_id, idx, type, text, meta_json) VALUES (?, 0, ?, ?, NULL), (?, 0, ?, ?, NULL), (?, 1, ?, ?, ?), (?, 0, ?, ?, ?), (?, 0, ?, ?, NULL), (?, 0, ?, ?, NULL), (?, 0, ?, ?, NULL), (?, 0, ?, ?, NULL), (?, 1, ?, ?, ?), (?, 0, ?, ?, NULL)')
      .run(
        1, 'text', 'Check retry budget on API',
        2, 'reasoning', 'Considering backoff curve',
        2, 'tool_call', '{"command":"curl https://api.example.com/retry"}', '{"id":"tc-bash-1","name":"bash"}',
        3, 'tool_result', 'ECONNREFUSED 127.0.0.1', '{"isError":true}',
        4, 'text', 'Check retry logs again',
        5, 'text', 'Confirmed retry backoff works.',
        6, 'text', 'Release steps',
        7, 'text', 'Reading config',
        7, 'tool_call', '{"path":"deploy.yaml"}', '{"id":"tc-read-1","name":"read"}',
        8, 'tool_result', 'replicas: 3',
      );
    db.close();

    const rdb = openSessionsReadOnly(dbPath);
    try {
      // Prefix resolution & conflict
      assert.equal(resolveSessionId(rdb, 'abc111'), 'abc111-proj-a');
      assert.throws(() => resolveSessionId(rdb, 'abc'), /Ambiguous session id prefix "abc"/);

      // Relative time & project filter
      assert.ok(parseTimeBound('2026-12-01', { timeZone: 'UTC' }) === Date.UTC(2026, 11, 1));
      assert.throws(() => parseTimeBound('not-a-date'), /Invalid time/);
      assert.equal(listSessions(rdb, { project: '/tmp/proj-a' }).length, 1);
      assert.equal(listSessions(rdb, { since: '7d' }).length, 1);
      assert.equal(listSessions(rdb, { project: '*', since: '30d' }).length, 2);

      // Projects aggregation
      const projects = listProjects(rdb, { since: '30d' });
      assert.equal(projects.length, 2);
      assert.equal(projects[0].project, '/tmp/proj-a');
      assert.equal(projects[0].turns, 2);

      // Title search + multi-snippet hits
      const titleHit = searchSessions(rdb, { query: 'Limiter Audit' });
      assert.equal(titleHit.hits.length, 1);
      assert.equal(titleHit.hits[0].session_id, 'abc111-proj-a');
      assert.equal(titleHit.hits[0].matches[0].source, 'title');

      const multiHit = searchSessions(rdb, { query: 'retry', matchesPerSession: 3 });
      assert.equal(multiHit.hits[0].matches.length, 3);

      // Paired calls + error filter + regex
      const errCalls = queryCalls(rdb, { tool: 'bash', error: true, result: 'ECONNREFUSED', since: '7d' });
      assert.equal(errCalls.length, 1);
      assert.equal(errCalls[0].tool, 'bash');
      assert.equal(errCalls[0].is_error, true);
      assert.equal(errCalls[0].args.command, 'curl https://api.example.com/retry');

      // Grep across sources (user/assistant/args/result/thinking)
      const gRes = grepParts(rdb, { pattern: 'econnrefused', flags: 'i', sources: ['result'], tool: 'bash' });
      assert.equal(gRes.hits.length, 1);
      assert.equal(gRes.hits[0].source, 'result');
      const gThink = grepParts(rdb, { pattern: 'backoff', sources: ['thinking'] });
      assert.equal(gThink.hits.length, 1);

      // Stats --by tool
      const st = statsSessions(rdb, { days: 30, by: 'tool' });
      assert.equal(st.by_tool.length, 2);
      assert.deepEqual(st.by_rows.find((r) => r.key === 'bash'), { key: 'bash', calls: 1, errors: 1 });
    } finally {
      rdb.close();
    }

    // SDK via withSessionDb wrappers
    const sdkTranscript = withSessionDb({ homeDir: fstackHome, env: {} }, (db) => transcriptSession(db, 'abc111', { budget: 4000 }));
    assert.match(sdkTranscript.text, /Rate Limiter Audit/);
    assert.equal(withSessionDb({ homeDir: fstackHome, env: {} }, (db) => listProjects(db)).length, 2);
    assert.equal(withSessionDb({ homeDir: fstackHome, env: {} }, (db) => queryCalls(db, { error: true })).length, 1);
    assert.equal(withSessionDb({ homeDir: fstackHome, env: {} }, (db) => grepParts(db, { pattern: 'ECONNREFUSED', flags: 'i' })).hits.length, 1);

    // Real CLI execution against isolated $FSTACK_HOME
    const capture = async (argv) => {
      let out = '';
      let err = '';
      const origOut = process.stdout.write.bind(process.stdout);
      const origErr = process.stderr.write.bind(process.stderr);
      process.stdout.write = (chunk) => { out += String(chunk); return true; };
      process.stderr.write = (chunk) => { err += String(chunk); return true; };
      try {
        const code = await runSessionCli(argv, { homeDir: fstackHome, env: {} });
        return { code, out, err };
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
      }
    };

    const pCli = await capture(['projects']);
    assert.equal(pCli.code, 0);
    assert.match(pCli.out, /\/tmp\/proj-a/);

    const tCli = await capture(['transcript', 'abc111', '--budget', '1200']);
    assert.equal(tCli.code, 0);
    assert.match(tCli.out, /Rate Limiter Audit/);

    const cCli = await capture(['calls', '--error', '--since', '7d']);
    assert.equal(cCli.code, 0);
    assert.match(cCli.out, /\*\*bash\*\* ✗/);

    const gCli = await capture(['grep', 'econnrefused', '-i', '--sources', 'result']);
    assert.equal(gCli.code, 0);
    assert.match(gCli.out, /result\(bash\)/);

    const sCli = await capture(['stats', '--days', '30', '--by', 'tool']);
    assert.equal(sCli.code, 0);
    assert.match(sCli.out, /by tool/);
    assert.match(sCli.out, /1 errors/);

    const ambCli = await capture(['transcript', 'abc']);
    assert.equal(ambCli.code, 1);
    assert.match(ambCli.err, /Ambiguous session id prefix/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import preserves DSH tool errors/timings/turn errors and seals Antigravity subagent titles & terminal tails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-session-import-opt-'));
  try {
    const dbPath = path.join(dir, 'sessions.db');
    const dshRoot = path.join(dir, 'dsh');
    const agyRoot = path.join(dir, 'agy');

    // DSH with tool-call in assistant/message, tool/result isError, stream timing, step/end, and turn/end error
    const dshSessionDir = path.join(dshRoot, 'proj1', 'session-dsh-err');
    fs.mkdirSync(dshSessionDir, { recursive: true });
    const t0 = Date.now() - 20_000;
    const dshLines = [
      JSON.stringify({ type: 'session', id: 'dsh-err-1', createdAt: t0, cwd: '/tmp/proj1' }),
      JSON.stringify({ type: 'step/start', seq: 1, time: t0 + 100, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'request/context', seq: 2, time: t0 + 120, data: { model: 'model-dsh' } }),
      JSON.stringify({ type: 'user/message', seq: 3, time: t0 + 130, data: { message: { content: 'run bash' } } }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 4,
        time: t0 + 500,
        data: {
          turn: 1,
          step: 1,
          message: { content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"false"}' }] },
          stream: [{ type: 'chunk', time: t0 + 350 }],
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      }),
      JSON.stringify({ type: 'tool/call', seq: 5, time: t0 + 510, data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: '{"command":"false"}' } }),
      JSON.stringify({
        type: 'tool/result',
        seq: 6,
        time: t0 + 700,
        data: {
          turn: 1,
          step: 1,
          message: { toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: 'exit code 1' }] },
          error: { code: 'CMD_FAILED', message: 'exit code 1' },
        },
      }),
      JSON.stringify({ type: 'step/end', seq: 7, time: t0 + 800, data: { turn: 1, step: 1 } }),
      JSON.stringify({ type: 'turn/end', seq: 8, time: t0 + 850, data: { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'conn reset' } } } }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(dshSessionDir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(dshLines)));

    // Antigravity subagent with SYSTEM_MESSAGE + trailing CANCELED tool result, and a second session ending in ERROR_MESSAGE
    const subLogs = path.join(agyRoot, 'brain', 'agy-sub-1', '.system_generated', 'logs');
    fs.mkdirSync(subLogs, { recursive: true });
    fs.writeFileSync(path.join(subLogs, 'transcript_full.jsonl'), [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: new Date(t0).toISOString(),
        content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-13T00:00:00Z sender=parent-1 priority=HIGH content=Read /root/.agents/skills/fstack/principles/worker.md before anything else.\n\nAudit session sync pipeline\n</SYSTEM_MESSAGE>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 1000).toISOString(),
        model: 'model-agy',
        tool_calls: [{ id: 'tc-agy-1', name: 'bash', args: { command: 'sleep 10' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'CANCELED',
        created_at: new Date(t0 + 2000).toISOString(),
        content: 'Step was canceled',
      }),
    ].join('\n') + '\n');

    const errLogs = path.join(agyRoot, 'brain', 'agy-err-1', '.system_generated', 'logs');
    fs.mkdirSync(errLogs, { recursive: true });
    fs.writeFileSync(path.join(errLogs, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>\nRun check\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, type: 'ERROR_MESSAGE', status: 'DONE', created_at: new Date(t0 + 500).toISOString(), error: 'Upstream failed' }),
    ].join('\n') + '\n');

    const sumDb = new DatabaseSync(path.join(agyRoot, 'conversation_summaries.db'));
    sumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, agent_name TEXT)');
    sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('agy-sub-1', '', '["file:///tmp/proj1"]', 'parent-1', 'research');
    sumDb.close();

    const db = openSessionsWritable(dbPath);
    try {
      const dsh1 = syncFromDsh(db, { root: dshRoot });
      assert.equal(dsh1.sessions_added, 1);
      assert.equal(dsh1.failed_sessions, 0);

      // No redundant `other` parts created for DSH tool-call blocks
      const otherCount = db.prepare("SELECT COUNT(*) AS n FROM parts WHERE type = 'other'").get().n;
      assert.equal(otherCount, 0);

      // Turn timing + error status preserved
      const dshTurn = db.prepare("SELECT ms, ttft_ms, status, error_kind FROM turns WHERE native_turn_id = '1/1'").get();
      assert.equal(dshTurn.ms, 700);
      assert.equal(dshTurn.ttft_ms, 250);
      assert.equal(dshTurn.status, 'error');
      assert.equal(dshTurn.error_kind, 'TRANSPORT');

      // DSH tool/result error is queryable via calls --error
      const errCalls = queryCalls(db, { error: true });
      assert.equal(errCalls.some((c) => c.session_id === 'dsh-err-1' && c.tool === 'bash' && c.is_error === true), true);

      // Corrupting/replacing isn't needed: second run skips DSH without reading file
      const dsh2 = syncFromDsh(db, { root: dshRoot });
      assert.equal(dsh2.skipped_sessions, 1);

      // Antigravity subagent title + terminal tail flush + gen_key sealed
      const agy1 = syncFromAntigravity(db, { root: agyRoot });
      assert.equal(agy1.sessions_added, 2);

      const subRow = db.prepare("SELECT title, meta_json FROM source_sessions WHERE native_id = 'agy-sub-1'").get();
      assert.equal(subRow.title, '[research] Audit session sync pipeline');
      assert.ok(JSON.parse(subRow.meta_json).gen_key);

      // Trailing CANCELED tool result was attached and marked error
      assert.equal(errCalls.length >= 1, true);
      const allErrCalls = queryCalls(db, { error: true });
      assert.equal(allErrCalls.some((c) => c.session_id === 'agy-sub-1' && c.is_error === true), true);

      const errSessionTurn = db.prepare("SELECT t.status, t.error_kind FROM turns t JOIN source_sessions ss ON ss.id = t.source_session_id WHERE ss.native_id = 'agy-err-1'").get();
      assert.equal(errSessionTurn.status, 'error');
      assert.equal(errSessionTurn.error_kind, 'error_message');

      // Second Antigravity run skips both sealed sessions (0 changed!)
      const agy2 = syncFromAntigravity(db, { root: agyRoot });
      assert.equal(agy2.skipped_sessions, 2);
      assert.equal(agy2.sessions_changed, 0);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
