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

test('dashboard /api/subscriptions reports active, canceling, expired, disabled, and missing-key backends', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-dash-subs-'));
  const fixedNow = Date.parse('2026-12-14T03:00:00.000Z');
  let failTransient = false;

  const mockFetch = async (url, init) => {
    const auth = init?.headers?.authorization || '';
    if (url === 'https://opencode.ai/zen/go/v1/usage') {
      if (auth === 'Bearer ocg-active-key') {
        if (failTransient) return new Response('upstream error', { status: 500 });
        return new Response(JSON.stringify({
          usage: {
            rolling: { status: 'ok', percent: 12, resetsAt: '2026-12-14T06:00:00.000Z' },
            weekly: { status: 'ok', percent: 25, resetsAt: '2026-12-21T00:00:00.000Z' },
            monthly: { status: 'ok', percent: 40, resetsAt: '2027-01-08T03:00:00.000Z' },
          },
        }), { status: 200 });
      }
      if (auth === 'Bearer ocg-expired-key') {
        return new Response(JSON.stringify({ error: { message: 'No active subscription' } }), { status: 403 });
      }
      if (auth === 'Bearer ocg-past-key') {
        return new Response(JSON.stringify({
          usage: {
            rolling: { status: 'inactive', percent: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
            weekly: { status: 'inactive', percent: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
            monthly: { status: 'inactive', percent: 0, resetsAt: '2026-12-10T00:00:00.000Z' },
          },
        }), { status: 200 });
      }
    }
    if (url === 'https://api.commandcode.ai/alpha/billing/subscriptions') {
      if (auth === 'Bearer ccg-canceling-key') {
        return new Response(JSON.stringify({
          data: {
            status: 'active',
            planId: 'individual-goat',
            cancelAtPeriodEnd: true,
            currentPeriodStart: '2026-11-16T06:00:00.000Z',
            currentPeriodEnd: '2026-12-16T06:00:00.000Z',
          },
        }), { status: 200 });
      }
      if (auth === 'Bearer ccg-expired-key') {
        return new Response(JSON.stringify({
          data: {
            status: 'canceled',
            planId: 'individual-goat',
            cancelAtPeriodEnd: true,
            currentPeriodStart: '2026-11-01T00:00:00.000Z',
            currentPeriodEnd: '2026-12-01T00:00:00.000Z',
          },
        }), { status: 200 });
      }
    }
    if (url === 'https://api.commandcode.ai/alpha/billing/credits') {
      if (auth === 'Bearer ccg-canceling-key') {
        return new Response(JSON.stringify({
          credits: { monthlyCredits: 39.5 },
          windowLimits: {
            fiveHour: { used: 1.5, cap: 14, resetAt: fixedNow + 3600_000 },
            weekly: { used: 7, cap: 35, resetAt: fixedNow + 86_400_000 },
          },
        }), { status: 200 });
      }
      return new Response('payment required', { status: 402 });
    }
    if (url === 'https://api.commandcode.ai/alpha/usage/summary') {
      if (auth === 'Bearer ccg-canceling-key') {
        return new Response(JSON.stringify({ totalCost: 30.5 }), { status: 200 });
      }
      return new Response('payment required', { status: 402 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const env = {
      OCG_ACTIVE: 'ocg-active-key',
      OCG_EXPIRED: 'ocg-expired-key',
      OCG_PAST: 'ocg-past-key',
      CCG_CANCELING: 'ccg-canceling-key',
      CCG_EXPIRED: 'ccg-expired-key',
    };
    const cfg = resolveDashboardConfig({
      homeDir: dir,
      env,
      config: {
        capabilities: { dashboard: true },
        timezone: 'Asia/Shanghai',
        cpr: {
          backends: [
            { name: 'ocg-active', family: 'ocg', base_url: 'https://opencode.ai/zen/go/v1', key_env: 'OCG_ACTIVE' },
            { name: 'ocg-403', family: 'ocg', base_url: 'https://opencode.ai/zen/go/v1', key_env: 'OCG_EXPIRED' },
            { name: 'ocg-past', family: 'ocg', base_url: 'https://opencode.ai/zen/go/v1', key_env: 'OCG_PAST' },
            { name: 'ccg-canceling', family: 'ccg', base_url: 'https://api.commandcode.ai/provider/v1', key_env: 'CCG_CANCELING' },
            { name: 'ccg-expired', family: 'ccg', base_url: 'https://api.commandcode.ai/provider/v1', key_env: 'CCG_EXPIRED' },
            { name: 'ocg-disabled', family: 'ocg', enabled: false, base_url: 'https://opencode.ai/zen/go/v1', key_env: 'OCG_ACTIVE' },
            { name: 'ocg-nokey', family: 'ocg', base_url: 'https://opencode.ai/zen/go/v1', key_env: 'MISSING_VAR' },
          ],
        },
      },
    });
    const dash = createDashboardServer(cfg, { env, fetchImpl: mockFetch, now: () => fixedNow });
    await new Promise((resolve) => dash.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${dash.server.address().port}`;

    try {
      const payload = await (await fetch(`${base}/api/subscriptions`)).json();
      const byName = Object.fromEntries(payload.subscriptions.map((s) => [s.name, s]));

      assert.equal(byName['ocg-active'].state, 'active');
      assert.equal(byName['ocg-active'].windows.length, 3);
      assert.equal(byName['ocg-active'].windows[2].percent, 40);

      assert.equal(byName['ocg-403'].state, 'expired');
      assert.match(byName['ocg-403'].error, /No active subscription/);

      assert.equal(byName['ocg-past'].state, 'expired');

      assert.equal(byName['ccg-canceling'].state, 'canceling');
      assert.equal(byName['ccg-canceling'].autoRenew, false);
      assert.equal(byName['ccg-canceling'].monthlyRemaining, 39.5);
      assert.equal(byName['ccg-canceling'].windows[2].cap, 70);

      assert.equal(byName['ccg-expired'].state, 'expired');
      assert.equal(byName['ocg-disabled'].state, 'disabled');
      assert.equal(byName['ocg-nokey'].state, 'missing_key');

      // Transient 500 falls back to stale cached snapshot when ?refresh=1
      failTransient = true;
      const refreshed = await (await fetch(`${base}/api/subscriptions?refresh=1`)).json();
      const activeStale = refreshed.subscriptions.find((s) => s.name === 'ocg-active');
      assert.equal(activeStale.state, 'active');
      assert.equal(activeStale.stale, true);
      assert.match(activeStale.staleError, /HTTP 500/);
    } finally {
      await dash.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard /api/subscriptions includes display-only google_ai from agy usage and handles logged-out state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-dash-agy-'));
  const fixedNow = Date.parse('2026-12-14T03:30:00.000Z');
  let loggedOut = false;

  const mockRunAgy = async () => {
    if (loggedOut) {
      return { ok: false, json: null, error: 'not logged in: run agy login' };
    }
    return {
      ok: true,
      json: {
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.97, reset_time: '2026-12-21T01:00:00Z' },
                  { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-14T07:00:00Z' },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-15T15:30:00Z' },
                  { id: '3p-5h', window: '5h', remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      },
      error: null,
    };
  };

  try {
    const cfg = resolveDashboardConfig({
      homeDir: dir,
      config: {
        capabilities: { dashboard: true },
        timezone: 'Asia/Shanghai',
        dashboard: { google_ai: { enabled: true, command: 'agy', name: 'google-ai' } },
        cpr: { backends: [] },
      },
    });
    const dash = createDashboardServer(cfg, { runAgyUsage: mockRunAgy, now: () => fixedNow });
    await new Promise((resolve) => dash.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${dash.server.address().port}`;

    try {
      const payload = await (await fetch(`${base}/api/subscriptions`)).json();
      assert.equal(payload.subscriptions.length, 1);
      const g = payload.subscriptions[0];
      assert.equal(g.name, 'google-ai');
      assert.equal(g.routed, false);
      assert.equal(g.state, 'active');
      assert.equal(g.windows.length, 4);
      assert.equal(g.windows[0].label, 'Gemini · 5 小时');
      assert.ok(Math.abs(g.windows[0].percent - 10) < 0.01);
      assert.equal(g.windows[1].label, 'Gemini · 每周');
      assert.ok(Math.abs(g.windows[1].percent - 3) < 0.01);
      assert.equal(g.windows[2].label, 'Claude/GPT · 5 小时');
      assert.equal(g.windows[2].percent, 0);
      assert.equal(g.windows[3].label, 'Claude/GPT · 每周');
      assert.equal(g.windows[3].percent, 50);

      loggedOut = true;
      const refreshed = await (await fetch(`${base}/api/subscriptions?refresh=1`)).json();
      assert.equal(refreshed.subscriptions[0].state, 'expired');
      assert.equal(refreshed.subscriptions[0].stateLabel, '未登录 / 已登出');
    } finally {
      await dash.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard /api/subscriptions implements stale-while-revalidate and disk cache across restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-dash-swr-'));
  let nowMs = Date.parse('2026-12-14T03:00:00.000Z');
  let upstreamCalls = 0;
  let pctValue = 10;

  const mockFetch = async () => {
    upstreamCalls += 1;
    await new Promise((r) => setTimeout(r, 40));
    return new Response(JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: pctValue, resetsAt: '2026-12-14T06:00:00.000Z' },
        weekly: { status: 'ok', percent: pctValue, resetsAt: '2026-12-21T00:00:00.000Z' },
        monthly: { status: 'ok', percent: pctValue, resetsAt: '2027-01-08T03:00:00.000Z' },
      },
    }), { status: 200 });
  };

  try {
    const env = { OCG_K: 'k1' };
    const cfg = resolveDashboardConfig({
      homeDir: dir,
      env,
      config: {
        capabilities: { dashboard: true },
        timezone: 'Asia/Shanghai',
        cpr: {
          backends: [{ name: 'ocg-swr', family: 'ocg', base_url: 'https://opencode.ai/zen/go/v1', key_env: 'OCG_K' }],
        },
      },
    });
    const dash1 = createDashboardServer(cfg, {
      env,
      fetchImpl: mockFetch,
      now: () => nowMs,
      subscriptionCacheTtlMs: 60_000,
    });
    await new Promise((resolve) => dash1.server.listen(0, '127.0.0.1', resolve));
    const base1 = `http://127.0.0.1:${dash1.server.address().port}`;

    try {
      // Cold start populates memory + disk cache
      const first = await (await fetch(`${base1}/api/subscriptions`)).json();
      assert.equal(first.revalidating, false);
      assert.equal(first.subscriptions[0].windows[0].percent, 10);
      assert.equal(upstreamCalls, 1);

      // Advance past TTL -> returns stale immediately with revalidating: true, then ?wait=1 gets fresh value
      nowMs += 65_000;
      pctValue = 25;
      const t0 = Date.now();
      const staleRes = await (await fetch(`${base1}/api/subscriptions`)).json();
      const elapsed = Date.now() - t0;
      assert.equal(staleRes.revalidating, true);
      assert.equal(staleRes.subscriptions[0].windows[0].percent, 10);
      assert.ok(elapsed < 35, `expected instant stale return, took ${elapsed}ms`);

      const freshRes = await (await fetch(`${base1}/api/subscriptions?wait=1`)).json();
      assert.equal(freshRes.revalidating, false);
      assert.equal(freshRes.subscriptions[0].windows[0].percent, 25);
      assert.equal(upstreamCalls, 2);
    } finally {
      await dash1.close();
    }

    // New server instance picks up disk cache immediately after restart
    nowMs += 65_000;
    pctValue = 40;
    const dash2 = createDashboardServer(cfg, {
      env,
      fetchImpl: mockFetch,
      now: () => nowMs,
      subscriptionCacheTtlMs: 60_000,
    });
    await new Promise((resolve) => dash2.server.listen(0, '127.0.0.1', resolve));
    const base2 = `http://127.0.0.1:${dash2.server.address().port}`;
    try {
      const restarted = await (await fetch(`${base2}/api/subscriptions`)).json();
      assert.equal(restarted.revalidating, true);
      assert.equal(restarted.subscriptions[0].windows[0].percent, 25);
      const updated = await (await fetch(`${base2}/api/subscriptions?wait=1`)).json();
      assert.equal(updated.revalidating, false);
      assert.equal(updated.subscriptions[0].windows[0].percent, 40);
    } finally {
      await dash2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
