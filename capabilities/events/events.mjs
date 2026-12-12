/**
 * Event bus, 4-stage filter/debounce/cooldown/budget/gate funnel, and audit ledger (events.db).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertCapabilityEnabled, expandHome, isCliMain, loadConfig, parseDurationMs, resolveHome, resolveTimeZone, startOfDayInTimeZone } from '../core/env.mjs';

export { parseDurationMs, startOfDayInTimeZone };

export const EVENTS_SCHEMA_VERSION = 1;

const EVENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  id           TEXT    NOT NULL UNIQUE,
  type         TEXT    NOT NULL,
  source       TEXT    NOT NULL,
  subject      TEXT    NOT NULL DEFAULT '',
  ts           INTEGER NOT NULL,
  dedupe_key   TEXT,
  causation_id TEXT,
  hop_depth    INTEGER NOT NULL DEFAULT 0,
  data_json    TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events(type, ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_subject_ts ON events(subject, ts DESC);

CREATE TABLE IF NOT EXISTS evaluations (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id     TEXT    NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  job_name     TEXT    NOT NULL,
  rule_index   INTEGER NOT NULL DEFAULT 0,
  ts           INTEGER NOT NULL,
  stage        TEXT    NOT NULL,
  verdict      TEXT    NOT NULL,
  reason       TEXT    NOT NULL DEFAULT '',
  run_id       TEXT,
  exit_code    INTEGER,
  audit_status TEXT,
  meta_json    TEXT
);
CREATE INDEX IF NOT EXISTS idx_eval_event ON evaluations(event_id);
CREATE INDEX IF NOT EXISTS idx_eval_job_ts ON evaluations(job_name, ts DESC);

CREATE TABLE IF NOT EXISTS rule_state (
  job_name          TEXT    NOT NULL,
  rule_index        INTEGER NOT NULL DEFAULT 0,
  rule_key          TEXT    NOT NULL,
  last_event_id     TEXT,
  last_event_ts     INTEGER,
  pending_since_ts  INTEGER,
  pending_event_ids TEXT    NOT NULL DEFAULT '[]',
  last_fired_at     INTEGER,
  running_run_id    TEXT,
  running_since_ts  INTEGER,
  PRIMARY KEY (job_name, rule_index, rule_key)
);

CREATE TABLE IF NOT EXISTS kv_state (
  key        TEXT    PRIMARY KEY,
  value_json TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

const LAST_SEQ_KEY = 'dispatch.last_event_seq';
const DEFAULT_MAX_PER_DAY = 20;
const DEFAULT_JOB_TIMEOUT_MS = 30 * 60_000;

export function resolveEventsDbPath({ dbPath, homeDir, config, env = process.env } = {}) {
  if (dbPath) return path.resolve(expandHome(dbPath, env));
  if (env.FSTACK_EVENTS_DB) return path.resolve(expandHome(env.FSTACK_EVENTS_DB, env));
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const cfg = config ?? loadConfig({ homeDir: fstackHome, env });
  const configured = typeof cfg.events?.db_path === 'string' ? cfg.events.db_path.trim() : '';
  if (configured) return path.resolve(expandHome(configured, env));
  return path.join(fstackHome, 'data', 'events.db');
}

export function openEventsDb(dbPath, { readOnly = false } = {}) {
  if (readOnly) {
    if (!fs.existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    return db;
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA foreign_keys=ON');
  const ver = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (ver > EVENTS_SCHEMA_VERSION) {
    db.close();
    throw new Error(`events.db schema v${ver} is newer than v${EVENTS_SCHEMA_VERSION}`);
  }
  if (ver < EVENTS_SCHEMA_VERSION) {
    db.exec('BEGIN');
    try {
      db.exec(EVENTS_SCHEMA);
      db.exec(`PRAGMA user_version = ${EVENTS_SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }
  return db;
}

export function withEventsDb(opts = {}, fn) {
  const dbPath = resolveEventsDbPath(opts);
  const db = openEventsDb(dbPath, { readOnly: Boolean(opts.readOnly) });
  if (!db) return null;
  try {
    return fn(db, dbPath);
  } finally {
    db.close();
  }
}

export function rowToEvent(r) {
  let data = {};
  try { data = JSON.parse(String(r.data_json || '{}')); } catch {}
  return {
    seq: Number(r.seq),
    id: String(r.id),
    type: String(r.type),
    source: String(r.source),
    subject: String(r.subject || ''),
    ts: Number(r.ts),
    dedupeKey: r.dedupe_key ? String(r.dedupe_key) : undefined,
    causationId: r.causation_id ? String(r.causation_id) : undefined,
    hopDepth: Number(r.hop_depth ?? 0),
    data,
  };
}

function checkEventsGate(opts = {}) {
  if (opts.config || opts.homeDir || !opts.dbPath) {
    const env = opts.env ?? process.env;
    const cfg = opts.config ?? loadConfig({ homeDir: opts.homeDir, env });
    assertCapabilityEnabled(cfg, 'events', false);
  }
}

export function emitEvent(input, opts = {}) {
  checkEventsGate(opts);
  const dbPath = resolveEventsDbPath(opts);
  const db = openEventsDb(dbPath);
  try {
    const id = `evt_${crypto.randomBytes(8).toString('hex')}`;
    const ts = input.ts ?? Date.now();
    const res = db.prepare(`
      INSERT INTO events(id, type, source, subject, ts, dedupe_key, causation_id, hop_depth, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.type,
      input.source || 'cli',
      input.subject || '',
      ts,
      input.dedupeKey ?? null,
      input.causationId ?? null,
      input.hopDepth ?? 0,
      JSON.stringify(input.data ?? {}),
    );
    return { seq: Number(res.lastInsertRowid), id, type: input.type, source: input.source || 'cli', subject: input.subject || '', ts };
  } finally {
    db.close();
  }
}

export function listEvents({ limit = 20, type, ...opts } = {}) {
  checkEventsGate(opts);
  const dbPath = resolveEventsDbPath(opts);
  const db = openEventsDb(dbPath, { readOnly: true });
  if (!db) return [];
  try {
    const cap = Math.min(200, Math.max(1, Number(limit) || 20));
    const rows = type
      ? db.prepare('SELECT * FROM events WHERE type = ? ORDER BY seq DESC LIMIT ?').all(type, cap)
      : db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(cap);
    return rows.map(rowToEvent);
  } finally {
    db.close();
  }
}

export function pruneEvents({ beforeTs, type, ...opts } = {}) {
  checkEventsGate(opts);
  const dbPath = resolveEventsDbPath(opts);
  if (!fs.existsSync(dbPath)) return { deleted: 0 };
  const db = openEventsDb(dbPath);
  try {
    const clauses = [];
    const args = [];
    if (beforeTs !== undefined) {
      clauses.push('ts < ?');
      args.push(Number(beforeTs));
    }
    if (type) {
      clauses.push('type = ?');
      args.push(type);
    }
    if (clauses.length === 0) {
      throw new Error('pruneEvents requires beforeTs or type');
    }
    const res = db.prepare(`DELETE FROM events WHERE ${clauses.join(' AND ')}`).run(...args);
    return { deleted: Number(res.changes ?? 0) };
  } finally {
    db.close();
  }
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchEventType(pattern, eventType) {
  const p = String(pattern || '').trim();
  if (p === '**' || p === eventType) return true;
  const pParts = p.split('.');
  const vParts = String(eventType || '').split('.');
  const match = (pi, vi) => {
    if (pi === pParts.length && vi === vParts.length) return true;
    if (pi === pParts.length) return false;
    const pat = pParts[pi];
    if (pat === '**') {
      for (let k = vi; k <= vParts.length; k += 1) {
        if (match(pi + 1, k)) return true;
      }
      return false;
    }
    if (vi === vParts.length) return false;
    const re = new RegExp(`^${escapeRegex(pat).replace(/\\\*/g, '.*')}$`);
    return re.test(vParts[vi]) && match(pi + 1, vi + 1);
  };
  return match(0, 0);
}

export function matchSubject(pattern, subject) {
  if (pattern === undefined || pattern === '*' || pattern === '**') return true;
  if (pattern === subject) return true;
  const re = new RegExp(`^${escapeRegex(pattern).replace(/\\\*\\\*/g, '.*').replace(/\\\*/g, '[^/]*')}$`);
  return re.test(subject);
}

export function computeRuleKey(trigger, event) {
  if (typeof trigger.dedupeKey === 'function') {
    const k = trigger.dedupeKey(event);
    if (k) return k;
  } else if (typeof trigger.dedupeKey === 'string' && trigger.dedupeKey) {
    return trigger.dedupeKey;
  }
  return event.dedupeKey || event.subject || '*';
}

export function collectMaturedBuckets(db, activeJobs, { dryRun = false, now = Date.now(), advanceCursor = true } = {}) {
  const matured = [];
  const kvRow = db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(LAST_SEQ_KEY);
  let lastSeq = 0;
  if (kvRow) {
    try { lastSeq = Number(JSON.parse(kvRow.value_json)) || 0; } catch {}
  }

  const newRows = db.prepare('SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT 500').all(lastSeq);
  const events = newRows.map(rowToEvent);
  const scannedEvents = events.length;

  const getState = db.prepare('SELECT * FROM rule_state WHERE job_name = ? AND rule_index = ? AND rule_key = ?');
  const upsertState = db.prepare(`
    INSERT INTO rule_state(job_name, rule_index, rule_key, last_event_id, last_event_ts, pending_since_ts, pending_event_ids, last_fired_at, running_run_id, running_since_ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(job_name, rule_index, rule_key) DO UPDATE SET
      last_event_id = excluded.last_event_id,
      last_event_ts = excluded.last_event_ts,
      pending_since_ts = excluded.pending_since_ts,
      pending_event_ids = excluded.pending_event_ids,
      last_fired_at = excluded.last_fired_at,
      running_run_id = excluded.running_run_id,
      running_since_ts = excluded.running_since_ts
  `);

  for (const ev of events) {
    for (const job of activeJobs) {
      const triggers = Array.isArray(job.decl?.triggers) ? job.decl.triggers : [];
      for (let ruleIndex = 0; ruleIndex < triggers.length; ruleIndex += 1) {
        const trigger = triggers[ruleIndex];
        if (!trigger || trigger.type !== 'event') continue;
        if (trigger.ignoreSelf !== false && (ev.source === `job:${job.name}` || ev.source.startsWith(`job:${job.name}:`))) {
          continue;
        }
        if (!matchEventType(trigger.event, ev.type)) continue;
        if (!matchSubject(trigger.subject, ev.subject)) continue;
        if (trigger.filter && !trigger.filter(ev)) continue;

        const ruleKey = computeRuleKey(trigger, ev);
        if (trigger.debounce) {
          const st = getState.get(job.name, ruleIndex, ruleKey);
          let pendingIds = [];
          try { pendingIds = JSON.parse(st?.pending_event_ids || '[]'); } catch {}
          pendingIds.push(ev.id);
          const pendingSince = st?.pending_since_ts ? Number(st.pending_since_ts) : ev.ts;
          if (!dryRun) {
            upsertState.run(
              job.name, ruleIndex, ruleKey,
              ev.id, ev.ts, pendingSince, JSON.stringify(pendingIds),
              st?.last_fired_at ?? null, st?.running_run_id ?? null, st?.running_since_ts ?? null,
            );
          }
        } else {
          matured.push({ job, trigger, ruleIndex, ruleKey, batchedEvents: [ev], primaryEvent: ev });
        }
      }
    }
    lastSeq = Math.max(lastSeq, ev.seq);
  }

  if (!dryRun && advanceCursor && events.length > 0) {
    db.prepare(`
      INSERT INTO kv_state(key, value_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    `).run(LAST_SEQ_KEY, JSON.stringify(lastSeq), now);
  }

  // Collect matured debounce buckets
  const pendingRows = db.prepare("SELECT * FROM rule_state WHERE pending_event_ids != '[]'").all();
  for (const st of pendingRows) {
    const job = activeJobs.find((j) => j.name === st.job_name);
    const trigger = job?.decl?.triggers?.[Number(st.rule_index)];
    if (!job || trigger?.type !== 'event' || !trigger?.debounce) continue;
    const debounceMs = parseDurationMs(trigger.debounce);
    const lastEventTs = Number(st.last_event_ts || 0);
    if (now - lastEventTs < debounceMs) continue;

    let ids = [];
    try { ids = JSON.parse(st.pending_event_ids || '[]'); } catch {}
    if (ids.length === 0) continue;
    const placeholders = ids.map(() => '?').join(',');
    const evRows = db.prepare(`SELECT * FROM events WHERE id IN (${placeholders}) ORDER BY seq ASC`).all(...ids);
    const batched = evRows.map(rowToEvent);
    if (batched.length === 0) continue;

    if (!dryRun) {
      upsertState.run(
        st.job_name, st.rule_index, st.rule_key,
        st.last_event_id, st.last_event_ts, null, '[]',
        st.last_fired_at, st.running_run_id, st.running_since_ts,
      );
    }
    matured.push({
      job,
      trigger,
      ruleIndex: Number(st.rule_index),
      ruleKey: String(st.rule_key),
      batchedEvents: batched,
      primaryEvent: batched[batched.length - 1],
    });
  }

  return { scannedEvents, matured };
}

export async function evaluateBucket(resolvedDb, bucket, { dryRun = false, now = Date.now(), env = process.env, runner, timeZone } = {}) {
  const { job, trigger, ruleIndex, ruleKey, batchedEvents, primaryEvent } = bucket;
  const conn = openEventsDb(resolvedDb);
  let state;
  let firedToday = 0;
  try {
    state = conn.prepare('SELECT * FROM rule_state WHERE job_name = ? AND rule_index = ? AND rule_key = ?').get(job.name, ruleIndex, ruleKey);
    const row = conn.prepare("SELECT COUNT(*) AS n FROM evaluations WHERE job_name = ? AND verdict = 'fired' AND ts >= ?").get(job.name, startOfDayInTimeZone(now, { timeZone }));
    firedToday = Number(row?.n ?? 0);
  } finally {
    conn.close();
  }

  const recordEval = (stage, verdict, reason, extra = {}) => {
    if (dryRun) return;
    const c = openEventsDb(resolvedDb);
    try {
      c.prepare(`
        INSERT INTO evaluations(event_id, job_name, rule_index, ts, stage, verdict, reason, run_id, exit_code, meta_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        primaryEvent.id, job.name, ruleIndex, now, stage, verdict, reason,
        extra.runId ?? null, extra.exitCode ?? null,
        JSON.stringify({ ruleKey, batchedCount: batchedEvents.length }),
      );
    } finally {
      c.close();
    }
  };

  if (trigger.cooldown && state?.last_fired_at != null) {
    const cooldownMs = parseDurationMs(trigger.cooldown);
    if (now - Number(state.last_fired_at) < cooldownMs) {
      const reason = `cooldown active (${trigger.cooldown})`;
      recordEval('cooldown', 'suppressed', reason);
      return { jobName: job.name, eventId: primaryEvent.id, stage: 'cooldown', verdict: 'suppressed', reason };
    }
  }

  const maxPerDay = trigger.maxPerDay ?? DEFAULT_MAX_PER_DAY;
  if (firedToday >= maxPerDay) {
    const reason = `daily budget reached (${firedToday}/${maxPerDay})`;
    recordEval('budget', 'suppressed', reason);
    return { jobName: job.name, eventId: primaryEvent.id, stage: 'budget', verdict: 'suppressed', reason };
  }

  if (trigger.mode === 'single' && state?.running_run_id) {
    const timeoutMs = parseDurationMs((job.decl.timeout || '30m').replace(/min$/i, 'm'));
    if (now - Number(state.running_since_ts || 0) < timeoutMs) {
      const reason = `already running (${state.running_run_id})`;
      recordEval('lock', 'suppressed', reason);
      return { jobName: job.name, eventId: primaryEvent.id, stage: 'lock', verdict: 'suppressed', reason };
    }
  }

  let gateContext;
  if (typeof trigger.gate === 'function') {
    const verdict = await trigger.gate({ event: primaryEvent, batchedEvents, jobName: job.name, env, now });
    if (!verdict?.fire) {
      const reason = verdict?.reason || 'gate rejected';
      recordEval('gate', 'rejected', reason);
      return { jobName: job.name, eventId: primaryEvent.id, stage: 'gate', verdict: 'rejected', reason };
    }
    gateContext = verdict.context;
  }

  if (dryRun) {
    return { jobName: job.name, eventId: primaryEvent.id, stage: 'exec', verdict: 'dry_run', reason: 'would execute' };
  }

  const runId = `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const c1 = openEventsDb(resolvedDb);
  try {
    c1.prepare(`
      INSERT INTO rule_state(job_name, rule_index, rule_key, last_fired_at, running_run_id, running_since_ts)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_name, rule_index, rule_key) DO UPDATE SET
        last_fired_at = excluded.last_fired_at,
        running_run_id = excluded.running_run_id,
        running_since_ts = excluded.running_since_ts
    `).run(job.name, ruleIndex, ruleKey, now, runId, now);
  } finally {
    c1.close();
  }

  let execRes;
  try {
    execRes = await runner(job.name, {
      runId,
      eventContext: { event: primaryEvent, batchedEvents, gateContext },
    });
  } finally {
    const c2 = openEventsDb(resolvedDb);
    try {
      c2.prepare('UPDATE rule_state SET running_run_id = NULL, running_since_ts = NULL WHERE job_name = ? AND rule_index = ? AND rule_key = ?')
        .run(job.name, ruleIndex, ruleKey);
    } finally {
      c2.close();
    }
  }

  recordEval('exec', 'fired', `exit=${execRes.code}`, { runId, exitCode: execRes.code });
  return { jobName: job.name, eventId: primaryEvent.id, stage: 'exec', verdict: 'fired', runId, exitCode: execRes.code };
}

export async function dispatchEvents({
  env = process.env,
  homeDir,
  config,
  dbPath,
  jobsDir,
  dryRun = false,
  now = Date.now(),
  jobFilter,
  execJobFn,
  loadJobsFn,
} = {}) {
  checkEventsGate({ env, homeDir, config, dbPath });
  const cfg = config ?? loadConfig({ homeDir, env });
  const timeZone = resolveTimeZone({ config: cfg, env });
  const resolvedDb = resolveEventsDbPath({ dbPath, homeDir, config: cfg, env });
  const { loadJobs, execJob } = await import('../jobs/jobs.mjs');
  const loader = loadJobsFn ?? (() => loadJobs({ homeDir, config: cfg, env, jobsDir }));
  const runner = execJobFn ?? ((jobName, opts) => execJob(jobName, { homeDir, config: cfg, env, jobsDir, ...opts }));

  const loadedJobs = (await loader()).filter((j) => j.decl && j.enabled !== false && j.decl.enabled !== false);
  const activeJobs = jobFilter ? loadedJobs.filter((j) => j.name === jobFilter) : loadedJobs;

  const db = openEventsDb(resolvedDb);
  let collected;
  try {
    collected = collectMaturedBuckets(db, activeJobs, {
      dryRun,
      now,
      advanceCursor: !jobFilter,
    });
  } finally {
    db.close();
  }

  const actions = [];
  for (const bucket of collected.matured) {
    actions.push(await evaluateBucket(resolvedDb, bucket, { dryRun, now, env, runner, timeZone }));
  }

  return { now, dryRun, scannedEvents: collected.scannedEvents, maturedBuckets: collected.matured.length, actions };
}

export async function runEventsCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage:',
      '  fstack events emit <type> [--source s] [--subject sub] [--dedupe-key k] [--data json] [--json]',
      '  fstack events list [--limit 20] [--type t] [--json]',
      '  fstack events dispatch [--dry-run] [--job name] [--json]   (note: systemd timer runs every 1m in prod)',
      '  fstack events prune [--before 7d|YYYY-MM-DD] [--type t] [--json]',
    ].join('\n') + '\n');
    return 0;
  }

  const flags = { _: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--dry-run') flags[a.slice(2)] = true;
    else if (['--source', '--subject', '--dedupe', '--dedupe-key', '--data', '--limit', '--type', '--job', '--before', '--db'].includes(a)) {
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) {
      process.stderr.write(`Unknown flag: ${a}\n`);
      return 2;
    } else {
      flags._.push(a);
    }
  }

  const baseOpts = { dbPath: flags.db ?? deps.dbPath, homeDir: deps.homeDir, env: deps.env ?? process.env };

  try {
    if (sub === 'emit') {
      const type = flags._[0];
      if (!type) {
        process.stderr.write('Usage: fstack events emit <type> [--source s] [--subject sub] [--dedupe-key k] [--data json]\n');
        return 2;
      }
      let data = {};
      if (flags.data) {
        try {
          data = JSON.parse(flags.data);
        } catch (err) {
          process.stderr.write(`Invalid --data JSON: ${err.message}\n`);
          return 2;
        }
      }
      const ev = emitEvent({
        type,
        source: flags.source,
        subject: flags.subject,
        dedupeKey: flags['dedupe-key'] ?? flags.dedupe,
        data,
      }, baseOpts);
      if (flags.json) process.stdout.write(`${JSON.stringify(ev, null, 2)}\n`);
      else process.stdout.write(`Emitted ${ev.id} (${ev.type} · subject=${ev.subject || '-'})\n`);
      return 0;
    }

    if (sub === 'list') {
      const rows = listEvents({ ...baseOpts, limit: flags.limit, type: flags.type });
      if (flags.json) process.stdout.write(`${JSON.stringify({ events: rows }, null, 2)}\n`);
      else {
        for (const r of rows) {
          process.stdout.write(`#${r.seq} ${r.id} ${new Date(r.ts).toISOString()} ${r.type} (${r.source} -> ${r.subject || '-'})\n`);
        }
      }
      return 0;
    }

    if (sub === 'dispatch') {
      const res = await dispatchEvents({
        ...baseOpts,
        dryRun: Boolean(flags['dry-run']),
        jobFilter: flags.job,
      });
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        process.stdout.write(`Dispatched: scanned=${res.scannedEvents}, matured=${res.maturedBuckets}, actions=${res.actions.length}\n`);
        for (const a of res.actions) {
          process.stdout.write(`  - ${a.jobName}: ${a.stage}/${a.verdict} (${a.reason || `exit=${a.exitCode}`})\n`);
        }
      }
      return 0;
    }

    if (sub === 'prune') {
      let beforeTs;
      if (flags.before) {
        if (/^\d+(?:\.\d+)?\s*(ms|s|m|h|d)$/i.test(flags.before)) {
          beforeTs = Date.now() - parseDurationMs(flags.before);
        } else {
          const parsed = Date.parse(flags.before);
          if (Number.isNaN(parsed)) {
            process.stderr.write(`Invalid --before value: ${flags.before}\n`);
            return 2;
          }
          beforeTs = parsed;
        }
      }
      const res = pruneEvents({ ...baseOpts, beforeTs, type: flags.type });
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`Pruned ${res.deleted} events\n`);
      return 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  // 不用顶层 await：jobs.mjs 静态 import 本文件（parseDurationMs），CLI 入口即 events.mjs 时
  // 顶层 await 会形成 环形依赖 + TLA 死锁（jobs.mjs 等本文件求值完，本文件在 await jobs.mjs），
  // 表现为 "unsettled top-level await" exit 13，dispatch 每 tick 失败（2026-12-10 09:41 起复现）。
  runEventsCli().then(
    (code) => { process.exitCode = code; },
    () => { process.exitCode = 1; },
  );
}
