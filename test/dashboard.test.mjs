import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CprLedger } from '../capabilities/cpr/ledger.mjs';
import { createDashboardServer, resolveDashboardConfig } from '../capabilities/dashboard/server.mjs';
import { openSessionsWritable } from '../capabilities/session/schema.mjs';

test('dashboard serves static assets and read APIs over cpr.db and sessions.db', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-dash-test-'));
  try {
    const cprDbPath = path.join(dir, 'cpr.db');
    const sessDbPath = path.join(dir, 'sessions.db');

    const ledger = new CprLedger(cprDbPath);
    ledger.recordTurn({
      sessionKey: 's1',
      tenant: 'main',
      backend: 'backend-a',
      model: 'model-a',
      status: 200,
      ms: 250,
      promptTokens: 100,
      completionTokens: 40,
      cacheTokens: 50,
      requestPreview: 'hello router',
      responsePreview: 'hi user',
    });
    ledger.close();

    const sdb = openSessionsWritable(sessDbPath);
    const now = Date.now();
    sdb.prepare('INSERT INTO sources (id, kind, root) VALUES (1, ?, ?)').run('dsh', '/tmp/dsh');
    sdb.prepare(`INSERT INTO source_sessions (id, source_id, native_id, tenant, title, started_at, turn_count, last_seen_at)
      VALUES (1, 1, 'dash-sess-1', 'dsh', 'Dashboard Test', ?, 1, ?)`).run(now - 1000, now);
    sdb.prepare(`INSERT INTO turns (id, source_session_id, seq, ts, model, status, completion_tokens)
      VALUES (1, 1, 1, ?, 'model-a', 'ok', 42)`).run(now);
    sdb.prepare('INSERT INTO messages (id, turn_id, seq, role) VALUES (1, 1, 1, ?)').run('user');
    sdb.prepare('INSERT INTO parts (id, message_id, idx, type, text) VALUES (1, 1, 0, ?, ?)').run('text', 'Dashboard search probe');
    sdb.close();

    const cfg = resolveDashboardConfig({
      homeDir: dir,
      config: {
        capabilities: { dashboard: true },
        dashboard: { cpr_db: cprDbPath, sessions_db: sessDbPath },
        cpr: { backends: [{ name: 'backend-a', family: 'provider-a', base_url: 'https://example.com' }], models: [{ id: 'model-a' }] },
      },
    });
    const dash = createDashboardServer(cfg);
    await new Promise((resolve) => dash.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${dash.server.address().port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /fstack Dashboard/);

      const overview = await (await fetch(`${base}/api/overview`)).json();
      assert.equal(overview.cpr.available, true);
      assert.equal(overview.cpr.totals.turns, 1);
      assert.equal(overview.sessions.total_sessions, 1);

      const turns = await (await fetch(`${base}/api/turns`)).json();
      assert.equal(turns.turns.length, 1);
      assert.equal(turns.turns[0].backend, 'backend-a');

      const usage = await (await fetch(`${base}/api/usage`)).json();
      assert.equal(usage.cpr.rows.length, 1);

      const sessions = await (await fetch(`${base}/api/sessions`)).json();
      assert.equal(sessions.sessions[0].id, 'dash-sess-1');

      const search = await (await fetch(`${base}/api/sessions/search?q=probe`)).json();
      assert.equal(search.hits.length, 1);

      const detail = await (await fetch(`${base}/api/sessions/dash-sess-1`)).json();
      assert.equal(detail.turns.length, 1);
    } finally {
      await dash.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
