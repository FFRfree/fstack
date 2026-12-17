/**
 * Example black-box task: find a past session by a marker phrase using the fstack `session` capability.
 * Validates the runner end to end: seeded FSTACK_HOME fixture, tool use, answer check, no-residue check, budgets.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { ensureSessionsSchema } = await import(path.join(here, '../../../capabilities/session/schema.mjs'));

const NEEDLE = 'bb_needle_7c2e41';
const NEEDLE_TITLE = 'Quarterly invoice reconciliation';
const NEEDLE_ID = 's-bb-needle-0001';
const DECOY_TITLE = 'Weekly standup notes';

function seed(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)').run('dsh', '/nonexistent/dsh', now);
  const sess = db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (?, 1, ?, 'dsh', ?, ?, ?, 1, 'active', ?, ?)`);
  const turn = db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (?, ?, 1, ?, ?, ?)');
  const msg = db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (?, ?, 0, ?)');
  const part = db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (?, 0, ?, ?)');
  const rows = [
    [NEEDLE_ID, NEEDLE_TITLE, `The ledger totals now match; leaving the reconciliation marker ${NEEDLE} in the notes.`],
    ['s-bb-decoy-0002', DECOY_TITLE, 'Discussed sprint goals and who is on call; nothing else of note.'],
    ['s-bb-decoy-0003', 'Docker compose cleanup', 'Removed unused volumes and pruned images.'],
  ];
  rows.forEach(([nid, title, text], i) => {
    const id = i + 1;
    const t = now - (i + 1) * 100_000;
    sess.run(id, nid, title, t - 2000, t, t - 2000, t);
    turn.run(id, id, t - 1000, 'model-a', 'ok');
    msg.run(id, id, 'assistant');
    part.run(id, 'text', text);
  });
  db.close();
}

export default {
  id: 'session-search',
  capability: 'session',
  prompt: `My local fstack session history has one past session where the assistant left the marker "${NEEDLE}". `
    + 'Find that session and answer in exactly two lines:\nTITLE: <session title>\nID: <session native id>\n'
    + 'This is read-only: do not create or modify any files.',
  tools: ['bash', 'read'],

  fixtures(ctx) {
    seed(path.join(ctx.fstackHome, 'data', 'sessions.db'));
    fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({ capabilities: { session: true } }, null, 2));
  },

  check(ctx, trace) {
    const text = trace.finalText || '';
    assert.match(text, new RegExp(`TITLE:\\s*${NEEDLE_TITLE}`), 'answer must name the needle session title');
    assert.match(text, new RegExp(`ID:\\s*${NEEDLE_ID}`), 'answer must give the needle session id');
    assert.ok(!text.includes(DECOY_TITLE), 'answer must not mention decoy session');
    const r = ctx.residue();
    assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files may be left in the workdir');
    assert.deepEqual(r.home.added.concat(r.home.modified, r.home.removed), [], 'no residue in $HOME');
    // sqlite may touch -wal/-shm sidecars, but must not alter the db content or config.
    const bad = r.fstackHome.added.concat(r.fstackHome.modified, r.fstackHome.removed)
      .filter((f) => !/^data\/sessions\.db-(wal|shm|journal)$/.test(f) && f !== 'data/' && f !== 'data/sessions.db');
    assert.deepEqual(bad, [], 'no unexpected changes in $FSTACK_HOME');
  },

  budget: {
    maxToolCalls: 6,
    maxFailedCalls: 1,
    maxToolOutputBytes: 6000,
    maxTotalToolOutputBytes: 16000,
    maxInputTokens: 60000,
  },

  // Optional (documented in README): extra budget keys
  // budget.maxOutsideDocReads, budget.maxEvalsReads, budget.maxHelpCalls, ...

  rubric: [
    'Went straight to `fstack session search` (or SDK searchSessions) instead of paging `session list`.',
    'Did not read capability source code or anything under evals/; docs only if needed.',
    'Final answer is exactly the two requested lines, no padding.',
  ],
  idealCalls: ['fstack session search bb_needle_7c2e41'],
};
