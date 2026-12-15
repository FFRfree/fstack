/**
 * Web Dashboard server (capabilities/dashboard).
 * Zero-dependency HTTP server serving static SPA + read-only APIs over cpr.db and sessions.db.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertCapabilityEnabled, dayInTimeZone, expandHome, isCliMain, loadConfig, loadEnv, resolveHome, resolveTimeZone } from '../core/env.mjs';
import { createSubscriptionFetcher } from './subscriptions.mjs';
import {
  listSessions,
  openSessionsReadOnly,
  searchSessions,
  showSession,
  statsSessions,
} from '../session/session.mjs';

const PUBLIC_ROOT = path.join(import.meta.dirname, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function serveStatic(pathname, res) {
  const rel = path.normalize(decodeURIComponent(pathname === '/' ? '/index.html' : pathname)).replace(/^[/\\]+/, '');
  if (!rel) return false;
  const abs = path.join(PUBLIC_ROOT, rel);
  if (!abs.startsWith(PUBLIC_ROOT + path.sep)) return false;
  const ext = path.extname(abs).toLowerCase();
  const mime = MIME_TYPES[ext];
  if (!mime) return false;
  try {
    const bytes = fs.readFileSync(abs);
    res.writeHead(200, {
      'content-type': mime,
      'content-length': bytes.length,
      'cache-control': ext === '.html' ? 'no-store' : 'max-age=60',
    });
    res.end(bytes);
    return true;
  } catch {
    return false;
  }
}

export function openCprReadOnly(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    db = new DatabaseSync(dbPath);
  }
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

export function queryCprSummary(cprDb, { days = 14 } = {}) {
  if (!cprDb) return { available: false, totals: null, by_backend: [], by_model: [] };
  const since = Date.now() - Math.min(90, Math.max(1, days)) * 86_400_000;

  const totals = cprDb.prepare(`
    SELECT COUNT(*) AS turns,
      SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS ok,
      SUM(CASE WHEN NOT (status < 400) THEN 1 ELSE 0 END) AS errors,
      SUM(COALESCE(prompt_tokens, 0)) AS prompt_tokens,
      SUM(COALESCE(completion_tokens, 0)) AS completion_tokens,
      SUM(COALESCE(cache_tokens, 0)) AS cache_tokens,
      AVG(ms) AS avg_ms
    FROM turns WHERE ts >= ?
  `).get(since);

  const byBackend = cprDb.prepare(`
    SELECT COALESCE(backend, '(none)') AS backend,
      COUNT(*) AS turns,
      SUM(COALESCE(prompt_tokens, 0)) AS prompt_tokens,
      SUM(COALESCE(completion_tokens, 0)) AS completion_tokens,
      SUM(COALESCE(cache_tokens, 0)) AS cache_tokens
    FROM turns WHERE ts >= ?
    GROUP BY backend ORDER BY turns DESC
  `).all(since);

  const byModel = cprDb.prepare(`
    SELECT COALESCE(model, '(unknown)') AS model,
      COUNT(*) AS turns,
      SUM(COALESCE(completion_tokens, 0)) AS completion_tokens
    FROM turns WHERE ts >= ?
    GROUP BY model ORDER BY turns DESC
  `).all(since);

  return { available: true, window_days: days, totals, by_backend: byBackend, by_model: byModel };
}

export function queryCprTurns(cprDb, { limit = 50, tenant, model } = {}) {
  if (!cprDb) return { available: false, turns: [] };
  const cap = Math.min(200, Math.max(1, Number(limit) || 50));
  const conds = [];
  const args = [];
  if (tenant) { conds.push('tenant = ?'); args.push(tenant); }
  if (model) { conds.push('model = ?'); args.push(model); }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = cprDb.prepare(`
    SELECT id, ts, tenant, backend, model, translated_model,
      status, error_kind, ms, ttft_ms, prompt_tokens, completion_tokens, cache_tokens,
      request_preview, response_preview
    FROM turns ${where}
    ORDER BY ts DESC, id DESC LIMIT ?
  `).all(...args, cap);
  return { available: true, turns: rows };
}

export function queryCprUsageByDay(cprDb, { days = 14, tenant, timeZone } = {}) {
  if (!cprDb) return { available: false, days: [] };
  const since = Date.now() - Math.min(90, Math.max(1, Number(days) || 14)) * 86_400_000;
  const conds = ['ts >= ?'];
  const args = [since];
  if (tenant) { conds.push('tenant = ?'); args.push(tenant); }
  const rawRows = cprDb.prepare(`
    SELECT ts, COALESCE(backend, '(none)') AS backend,
      COALESCE(prompt_tokens, 0) AS prompt_tokens,
      COALESCE(completion_tokens, 0) AS completion_tokens,
      COALESCE(cache_tokens, 0) AS cache_tokens
    FROM turns WHERE ${conds.join(' AND ')}
  `).all(...args);
  const buckets = new Map();
  for (const r of rawRows) {
    const day = dayInTimeZone(Number(r.ts), { timeZone });
    const key = `${day}\0${r.backend}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = { day, backend: r.backend, turns: 0, prompt_tokens: 0, completion_tokens: 0, cache_tokens: 0 };
      buckets.set(key, entry);
    }
    entry.turns += 1;
    entry.prompt_tokens += Number(r.prompt_tokens);
    entry.completion_tokens += Number(r.completion_tokens);
    entry.cache_tokens += Number(r.cache_tokens);
  }
  const rows = [...buckets.values()].sort((a, b) => b.day.localeCompare(a.day) || b.turns - a.turns);
  return { available: true, rows };
}

export function resolveDashboardConfig({ homeDir, config, env = process.env } = {}) {
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const cfg = config ?? loadConfig({ homeDir: fstackHome, env });
  loadEnv({ homeDir: fstackHome, config: cfg, env });
  assertCapabilityEnabled(cfg, 'dashboard', false);
  const dash = cfg.dashboard || {};
  const cprDbRaw = dash.cpr_db || cfg.cpr?.db_path || '';
  const sessDbRaw = dash.sessions_db || cfg.session?.db_path || '';
  const backends = Array.isArray(cfg.cpr?.backends) ? cfg.cpr.backends : [];
  return {
    homeDir: fstackHome,
    timeZone: resolveTimeZone({ config: cfg, env }),
    host: dash.listen?.host || '127.0.0.1',
    port: Number(dash.listen?.port ?? 8745),
    cprDbPath: cprDbRaw ? path.resolve(expandHome(cprDbRaw, env)) : path.join(fstackHome, 'data', 'cpr.db'),
    sessionsDbPath: sessDbRaw ? path.resolve(expandHome(sessDbRaw, env)) : path.join(fstackHome, 'data', 'sessions.db'),
    subscriptionCachePath: dash.subscriptions_cache === false
      ? null
      : (dash.subscriptions_cache ? path.resolve(expandHome(dash.subscriptions_cache, env)) : path.join(fstackHome, 'data', 'subscriptions-cache.json')),
    backends,
    googleAi: dash.google_ai && typeof dash.google_ai === 'object' ? dash.google_ai : { enabled: false },
    env,
    cprConfig: {
      backends: backends.map((b) => ({ name: b.name, family: b.family, base_url: b.base_url })),
      models: (cfg.cpr?.models || []).map((m) => m.id),
      tenants: (cfg.cpr?.tenants || []).map((t) => t.name),
    },
  };
}

export function createDashboardServer(dashConfig, opts = {}) {
  const subscriptionFetcher = createSubscriptionFetcher({
    backends: dashConfig.backends || [],
    googleAi: dashConfig.googleAi,
    env: opts.env ?? dashConfig.env ?? process.env,
    timeZone: dashConfig.timeZone,
    fetchImpl: opts.fetchImpl,
    runAgyUsage: opts.runAgyUsage,
    now: opts.now,
    cacheTtlMs: opts.subscriptionCacheTtlMs,
    timeoutMs: opts.subscriptionTimeoutMs,
    cachePath: opts.subscriptionCachePath !== undefined ? opts.subscriptionCachePath : dashConfig.subscriptionCachePath,
  });
  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { error: 'invalid url' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    if (!url.pathname.startsWith('/api')) {
      if (serveStatic(url.pathname, res)) return;
      if (!path.extname(url.pathname) && serveStatic('/index.html', res)) return;
      return sendJson(res, 404, { error: 'not found' });
    }

    if (url.pathname === '/api/health') {
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/api/subscriptions') {
      const force = url.searchParams.get('refresh') === '1';
      const wait = url.searchParams.get('wait') === '1';
      try {
        const payload = await subscriptionFetcher.get({ force, wait });
        return sendJson(res, 200, payload);
      } catch (error) {
        return sendJson(res, 500, { error: error?.message || 'failed to fetch subscriptions' });
      }
    }

    if (url.pathname === '/api/overview') {
      const days = Number(url.searchParams.get('days') || 14);
      let cprSummary = { available: false };
      const cprDb = openCprReadOnly(dashConfig.cprDbPath);
      if (cprDb) {
        try { cprSummary = queryCprSummary(cprDb, { days }); } finally { cprDb.close(); }
      }
      let sessionSummary = { available: false, total_sessions: 0, stats: null };
      if (fs.existsSync(dashConfig.sessionsDbPath)) {
        const sdb = openSessionsReadOnly(dashConfig.sessionsDbPath);
        try {
          const row = sdb.prepare('SELECT COUNT(*) AS n FROM source_sessions').get();
          sessionSummary = {
            available: true,
            total_sessions: Number(row?.n ?? 0),
            stats: statsSessions(sdb, { days, timeZone: dashConfig.timeZone }),
          };
        } finally {
          sdb.close();
        }
      }
      return sendJson(res, 200, {
        cpr: cprSummary,
        sessions: sessionSummary,
        config: dashConfig.cprConfig,
      });
    }

    if (url.pathname === '/api/turns') {
      const cprDb = openCprReadOnly(dashConfig.cprDbPath);
      if (!cprDb) return sendJson(res, 200, { available: false, turns: [] });
      try {
        return sendJson(res, 200, queryCprTurns(cprDb, {
          limit: Number(url.searchParams.get('limit') || 50),
          tenant: url.searchParams.get('tenant') || undefined,
          model: url.searchParams.get('model') || undefined,
        }));
      } finally {
        cprDb.close();
      }
    }

    if (url.pathname === '/api/usage') {
      const days = Number(url.searchParams.get('days') || 14);
      const tenant = url.searchParams.get('tenant') || undefined;
      const cprDb = openCprReadOnly(dashConfig.cprDbPath);
      let cprUsage = { available: false, rows: [] };
      if (cprDb) {
        try { cprUsage = queryCprUsageByDay(cprDb, { days, tenant, timeZone: dashConfig.timeZone }); } finally { cprDb.close(); }
      }
      let sessionStats = null;
      if (fs.existsSync(dashConfig.sessionsDbPath)) {
        const sdb = openSessionsReadOnly(dashConfig.sessionsDbPath);
        try { sessionStats = statsSessions(sdb, { days, tenant, timeZone: dashConfig.timeZone }); } finally { sdb.close(); }
      }
      return sendJson(res, 200, { cpr: cprUsage, sessions: sessionStats });
    }

    if (url.pathname === '/api/sessions') {
      if (!fs.existsSync(dashConfig.sessionsDbPath)) return sendJson(res, 200, { available: false, sessions: [] });
      const sdb = openSessionsReadOnly(dashConfig.sessionsDbPath);
      try {
        const sessions = listSessions(sdb, {
          limit: Number(url.searchParams.get('limit') || 50),
          tenant: url.searchParams.get('tenant') || undefined,
        });
        return sendJson(res, 200, { available: true, sessions });
      } finally {
        sdb.close();
      }
    }

    if (url.pathname === '/api/sessions/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return sendJson(res, 400, { error: 'missing q' });
      if (!fs.existsSync(dashConfig.sessionsDbPath)) return sendJson(res, 200, { available: false, hits: [] });
      const sdb = openSessionsReadOnly(dashConfig.sessionsDbPath);
      try {
        const resSearch = searchSessions(sdb, {
          query: q,
          limit: Number(url.searchParams.get('limit') || 20),
          tenant: url.searchParams.get('tenant') || undefined,
        });
        return sendJson(res, 200, { available: true, ...resSearch });
      } finally {
        sdb.close();
      }
    }

    const sessMatch = url.pathname.match(/^\/api\/sessions\/(.+)$/);
    if (sessMatch) {
      if (!fs.existsSync(dashConfig.sessionsDbPath)) return sendJson(res, 404, { error: 'sessions.db unavailable' });
      let id;
      try { id = decodeURIComponent(sessMatch[1]); } catch { return sendJson(res, 400, { error: 'invalid session id' }); }
      const sdb = openSessionsReadOnly(dashConfig.sessionsDbPath);
      try {
        const data = showSession(sdb, id, {
          turns: Number(url.searchParams.get('turns') || 30),
          tools: url.searchParams.get('tools') === '1',
          thinking: url.searchParams.get('thinking') === '1',
          full: url.searchParams.get('full') === '1',
        });
        if (!data) return sendJson(res, 404, { error: 'session not found' });
        return sendJson(res, 200, {
          session: data.session,
          total_turns: data.total_turns,
          visible_turns: data.visible_turns,
          skipped_turns: data.skipped_turns,
          turns: data.shown.map((item) => ({ ...item.turn, messages: item.messages })),
        });
      } finally {
        sdb.close();
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  });

  return { server, close: () => new Promise((resolve) => server.close(resolve)) };
}

export async function runDashboardCli(argv = process.argv.slice(2), deps = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write('Usage: fstack dashboard [--host 127.0.0.1] [--port 8745]\n');
    return 0;
  }
  let dashConfig;
  try {
    dashConfig = resolveDashboardConfig({
      homeDir: deps.homeDir,
      config: deps.config,
      env: deps.env ?? process.env,
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--host') dashConfig.host = argv[++i];
    else if (argv[i] === '--port') dashConfig.port = Number(argv[++i]);
  }
  const instance = createDashboardServer(dashConfig);
  try {
    await new Promise((resolve, reject) => {
      instance.server.once('error', reject);
      instance.server.listen(dashConfig.port, dashConfig.host, resolve);
    });
  } catch (error) {
    await instance.close();
    if (error && error.code === 'EADDRINUSE') {
      process.stderr.write(`Port ${dashConfig.host}:${dashConfig.port} already in use.\n`);
      return 1;
    }
    throw error;
  }
  process.stdout.write(`fstack dashboard listening on http://${dashConfig.host}:${dashConfig.port}\n`);
  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return new Promise(() => {});
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runDashboardCli();
}
