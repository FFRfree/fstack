/**
 * Read-only query tool for sessions.db using Node built-in node:sqlite.
 * Subcommands: list | projects | show | transcript | search | calls | grep | stats | import | export
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertCapabilityEnabled,
  dayInTimeZone,
  expandHome,
  formatTimestamp,
  isCliMain,
  loadConfig,
  parseDurationMs,
  resolveHome,
  resolveTimeZone,
  startOfDayInTimeZone,
} from '../core/env.mjs';
import {
  cleanMessageText,
  formatToolPrimaryArg,
  isToolResultError,
  parseDetailSpec,
  parseTurnsSpec,
  renderTranscript,
  stripAnsi,
  truncateMiddle,
} from './transcript.mjs';

const PREVIEW_CAP = 1500;
const THINKING_CAP = 800;
const TOOL_CALL_CAP = 160;
const TOOL_RESULT_CAP = 400;
const WEEK_MS = 7 * 86_400_000;
const SQLITE_IN_CHUNK = 400;

const TABLE_COLS_CACHE = new WeakMap();

function getTableColumns(db, table) {
  let byTable = TABLE_COLS_CACHE.get(db);
  if (!byTable) {
    byTable = new Map();
    TABLE_COLS_CACHE.set(db, byTable);
  }
  let cols = byTable.get(table);
  if (!cols) {
    cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => String(r.name)));
    byTable.set(table, cols);
  }
  return cols;
}

function humanTokens(value) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function capText(text, cap) {
  if (text.length <= cap) return text;
  return truncateMiddle(text, cap);
}

function capInline(text, cap) {
  const flat = oneLine(text);
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function safeParseJsonObj(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractSnippet(body, query, maxChars = 140) {
  const flat = oneLine(body);
  const token = (String(query || '').split(/\s+/)[0] || String(query || '')).toLowerCase();
  const at = token ? flat.toLowerCase().indexOf(token) : -1;
  if (at < 0) return flat.slice(0, maxChars);
  return extractMatchWindow(flat, at, token.length, maxChars);
}

function extractMatchWindow(flat, at, matchLen, maxChars = 140) {
  const lead = Math.min(40, Math.floor(maxChars * 0.3));
  const trail = Math.max(20, maxChars - lead);
  let start = Math.max(0, at - lead);
  let end = Math.min(flat.length, at + matchLen + trail);
  if (start > 0 && flat.charCodeAt(start) >= 0xdc00 && flat.charCodeAt(start) <= 0xdfff) start -= 1;
  if (end < flat.length && flat.charCodeAt(end) >= 0xdc00 && flat.charCodeAt(end) <= 0xdfff) end += 1;
  return `${start > 0 ? '…' : ''}${flat.slice(start, at)}«${flat.slice(at, at + matchLen)}»${flat.slice(at + matchLen, end)}${end < flat.length ? '…' : ''}`;
}

export function buildFtsMatch(query) {
  return String(query || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => `"${tok.replace(/"/g, '""')}"`)
    .join(' ');
}

/**
 * Parse a time bound: epoch ms, Date, relative age (`90m`, `36h`, `8d`, `2w`),
 * YYYY-MM-DD (local midnight in `timeZone`), or ISO datetime string.
 */
export function parseTimeBound(value, { name = 'time', now = Date.now(), timeZone } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Invalid ${name}: ${value}`);
    return value;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (Number.isNaN(ms)) throw new Error(`Invalid ${name} Date`);
    return ms;
  }
  const text = String(value).trim();
  if (!text) return undefined;
  if (/^\d+$/.test(text)) return Number(text);
  const weekMatch = /^(\d+(?:\.\d+)?)\s*w$/i.exec(text);
  if (weekMatch) return now - Math.round(Number(weekMatch[1]) * WEEK_MS);
  if (/^\d+(?:\.\d+)?\s*(?:ms|s|m|h|d)$/i.test(text)) {
    return now - parseDurationMs(text);
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (day) {
    const noonUtc = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12, 0, 0);
    return startOfDayInTimeZone(noonUtc, { timeZone });
  }
  const parsed = Date.parse(text);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid ${name} "${value}". Expected age (e.g. 8d, 2w, 36h), YYYY-MM-DD, or ISO datetime.`);
  }
  return parsed;
}

export function resolveTimeWindow({ since, until, now = Date.now(), timeZone } = {}) {
  const s = parseTimeBound(since, { name: 'since', now, timeZone });
  const u = parseTimeBound(until, { name: 'until', now, timeZone });
  if (s !== undefined && u !== undefined && s >= u) {
    throw new Error('since must be before until');
  }
  return { since: s, until: u };
}

export function normalizeProjectFilter(project, cwd) {
  const raw = project !== undefined ? project : cwd;
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '*') return undefined;
  return path.resolve(expandHome(trimmed));
}

function buildRegex(pattern, flags = '') {
  if (pattern instanceof RegExp) {
    let merged = '';
    for (const f of `${pattern.flags}${flags || ''}`) {
      if ('ims'.includes(f) && !merged.includes(f)) merged += f;
    }
    return new RegExp(pattern.source, merged);
  }
  const f = String(flags || '').replace(/g/g, '');
  if (!/^[ims]*$/.test(f)) {
    throw new Error(`Invalid regex flags "${flags}". Allowed: i, m, s.`);
  }
  return new RegExp(String(pattern), f);
}

function normalizeToolFilter(tool) {
  if (tool === undefined || tool === null || tool === '') return undefined;
  const arr = Array.isArray(tool) ? tool : String(tool).split(',');
  const cleaned = arr.map((t) => String(t).trim()).filter(Boolean);
  return cleaned.length > 0 ? new Set(cleaned) : undefined;
}

export function resolveDbPath({ dbPath, homeDir, config, env = process.env } = {}) {
  if (dbPath) return path.resolve(expandHome(dbPath, env));
  if (env.FSTACK_SESSION_DB) return path.resolve(expandHome(env.FSTACK_SESSION_DB, env));
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const cfg = config ?? loadConfig({ homeDir: fstackHome, env });
  const configured = typeof cfg.session?.db_path === 'string' ? cfg.session.db_path.trim() : '';
  if (configured) return path.resolve(expandHome(configured, env));
  return path.join(fstackHome, 'data', 'sessions.db');
}

export function openSessionsReadOnly(dbPath) {
  if (!fs.existsSync(dbPath)) {
    throw new Error(`sessions.db not found at ${dbPath}. Configure session.db_path in $FSTACK_HOME/config.json.`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA busy_timeout=5000');
  return db;
}

export function withSessionDb(opts = {}, fn) {
  let timeZone = opts.timeZone;
  if (opts.config || opts.homeDir || !opts.dbPath) {
    const env = opts.env ?? process.env;
    const cfg = opts.config ?? loadConfig({ homeDir: opts.homeDir, env });
    assertCapabilityEnabled(cfg, 'session', false);
    if (!timeZone) timeZone = resolveTimeZone({ config: cfg, env });
  } else {
    timeZone = resolveTimeZone({ env: opts.env ?? process.env, timeZone });
  }
  const dbPath = resolveDbPath(opts);
  const db = openSessionsReadOnly(dbPath);
  try {
    return fn(db, timeZone);
  } finally {
    db.close();
  }
}

export function contextTokensOf(sourceKind, prompt, cache, completion, cacheWrite) {
  const p = prompt == null ? null : Number(prompt);
  const c = cache == null ? null : Number(cache);
  const cw = cacheWrite == null ? null : Number(cacheWrite);
  const o = completion == null ? null : Number(completion);
  if (p === null && c === null && cw === null) return null;
  const input = (sourceKind === 'antigravity' || sourceKind === 'dsh')
    ? (p ?? 0) + (c ?? 0) + (cw ?? 0)
    : (p ?? 0);
  return input + (o ?? 0);
}

const SESSION_SELECT = `SELECT ss.*, s.kind AS source_kind,
  lt.prompt_tokens AS last_prompt_tokens,
  lt.cache_tokens AS last_cache_tokens,
  lt.cache_write_tokens AS last_cache_write_tokens,
  lt.completion_tokens AS last_completion_tokens
  FROM source_sessions ss
  JOIN sources s ON s.id = ss.source_id
  LEFT JOIN turns lt ON lt.id = (
    SELECT t.id FROM turns t
    WHERE t.source_session_id = ss.id
      AND (t.prompt_tokens IS NOT NULL OR t.cache_tokens IS NOT NULL OR t.cache_write_tokens IS NOT NULL)
    ORDER BY t.seq DESC LIMIT 1
  )`;

export function mapSessionRow(r) {
  return {
    id: String(r.native_id ?? ''),
    tenant: String(r.tenant ?? 'default'),
    title: typeof r.title === 'string' ? r.title : null,
    cwd: typeof r.cwd === 'string' ? r.cwd : null,
    model: typeof r.model === 'string' ? r.model : null,
    created_at: r.started_at == null ? null : Number(r.started_at),
    last_seen_at: r.last_seen_at == null ? null : Number(r.last_seen_at),
    turn_count: Number(r.turn_count ?? 0),
    context_tokens: contextTokensOf(
      String(r.source_kind ?? ''),
      r.last_prompt_tokens,
      r.last_cache_tokens,
      r.last_completion_tokens,
      r.last_cache_write_tokens,
    ),
    status: String(r.status ?? 'active'),
  };
}

/**
 * Resolve an exact session id or unique id prefix to its `SESSION_SELECT` row.
 * Throws if multiple sessions share the prefix; returns `null` if none match.
 */
export function resolveSessionRecord(db, idOrPrefix) {
  const query = String(idOrPrefix ?? '').trim();
  if (!query) return null;
  const exact = db.prepare(`${SESSION_SELECT}
    WHERE ss.native_id = ?
    ORDER BY CASE s.kind WHEN 'gateway' THEN 0 ELSE 1 END LIMIT 1`).get(query);
  if (exact) return exact;

  const matches = db.prepare(`SELECT DISTINCT ss.native_id
    FROM source_sessions ss
    WHERE ss.native_id LIKE ? ESCAPE '\\'
    ORDER BY ss.last_seen_at DESC LIMIT 6`).all(`${escapeLike(query)}%`);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const shown = matches.slice(0, 5).map((m) => m.native_id).join(', ');
    const countLabel = matches.length >= 6 ? '6+' : String(matches.length);
    throw new Error(`Ambiguous session id prefix "${query}" matches ${countLabel} sessions (${shown}); use a longer prefix.`);
  }
  const resolvedId = String(matches[0].native_id);
  return db.prepare(`${SESSION_SELECT}
    WHERE ss.native_id = ?
    ORDER BY CASE s.kind WHEN 'gateway' THEN 0 ELSE 1 END LIMIT 1`).get(resolvedId);
}

/**
 * Resolve an exact session id or unique prefix to its canonical `native_id`, or `null` if not found.
 */
export function resolveSessionId(db, idOrPrefix) {
  const rec = resolveSessionRecord(db, idOrPrefix);
  return rec ? String(rec.native_id) : null;
}

function appendSessionScopeClauses(db, clauses, args, { tenant, project, cwd, since, until, timeZone } = {}) {
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  const resolvedProject = normalizeProjectFilter(project, cwd);
  if (resolvedProject !== undefined) {
    if (!getTableColumns(db, 'source_sessions').has('cwd')) {
      clauses.push('0 = 1');
    } else {
      clauses.push('ss.cwd = ?');
      args.push(resolvedProject);
    }
  }
  const win = resolveTimeWindow({ since, until, timeZone });
  if (win.since !== undefined) {
    clauses.push('ss.last_seen_at >= ?');
    args.push(win.since);
  }
  if (win.until !== undefined) {
    clauses.push('COALESCE(ss.started_at, ss.last_seen_at) < ?');
    args.push(win.until);
  }
}

export function listSessions(db, { tenant, project, cwd, since, until, timeZone, limit = 20, offset = 0 } = {}) {
  const cap = Math.min(500, Math.max(1, Number(limit) || 20));
  const skip = Math.max(0, Number(offset) || 0);
  const clauses = [];
  const args = [];
  appendSessionScopeClauses(db, clauses, args, { tenant, project, cwd, since, until, timeZone });
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`${SESSION_SELECT} ${where} ORDER BY ss.last_seen_at DESC LIMIT ? OFFSET ?`).all(...args, cap, skip);
  return rows.map(mapSessionRow);
}

export function listProjects(db, { tenant, since, until, timeZone, limit = 20 } = {}) {
  const cap = Math.min(500, Math.max(1, Number(limit) || 20));
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');
  const clauses = [];
  const args = [];
  appendSessionScopeClauses(db, clauses, args, { tenant, since, until, timeZone });
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT ss.*, s.kind AS source_kind
    FROM source_sessions ss
    JOIN sources s ON s.id = ss.source_id
    ${where}
    ORDER BY ss.last_seen_at DESC`).all(...args);

  const byProject = new Map();
  for (const r of rows) {
    const cwdVal = hasCwd && typeof r.cwd === 'string' && r.cwd.trim() ? r.cwd : null;
    const key = cwdVal ?? '(unknown)';
    let bucket = byProject.get(key);
    if (!bucket) {
      bucket = {
        project: cwdVal,
        sessions: 0,
        turns: 0,
        last_seen_at: Number(r.last_seen_at ?? 0) || null,
        latest: mapSessionRow(r),
      };
      byProject.set(key, bucket);
    }
    bucket.sessions += 1;
    bucket.turns += Number(r.turn_count ?? 0);
  }
  return [...byProject.values()]
    .sort((a, b) => (b.last_seen_at ?? 0) - (a.last_seen_at ?? 0))
    .slice(0, cap);
}

export function queryTurns(db, { sessionId, fromSeq, toSeq, status, model, since, until, timeZone, limit = 50, offset = 0 } = {}) {
  const clauses = [];
  const args = [];
  if (sessionId !== undefined) {
    const resolved = resolveSessionId(db, sessionId);
    if (!resolved) return [];
    clauses.push('ss.native_id = ?');
    args.push(resolved);
  }
  if (fromSeq !== undefined) {
    clauses.push('t.seq >= ?');
    args.push(Number(fromSeq));
  }
  if (toSeq !== undefined) {
    clauses.push('t.seq <= ?');
    args.push(Number(toSeq));
  }
  if (status !== undefined) {
    clauses.push('t.status = ?');
    args.push(status);
  }
  if (model !== undefined) {
    clauses.push('t.model = ?');
    args.push(model);
  }
  const win = resolveTimeWindow({ since, until, timeZone });
  if (win.since !== undefined) {
    clauses.push('t.ts >= ?');
    args.push(win.since);
  }
  if (win.until !== undefined) {
    clauses.push('t.ts < ?');
    args.push(win.until);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const cap = Math.min(1000, Math.max(1, Number(limit) || 50));
  const skip = Math.max(0, Number(offset) || 0);
  const sql = `SELECT ss.native_id AS session_id, t.id, t.seq, t.ts, t.model, t.translated_model,
      t.status, t.error_kind, t.subscription, t.ms, t.prompt_tokens, t.completion_tokens,
      t.cache_tokens, t.cache_write_tokens
    FROM turns t
    JOIN source_sessions ss ON ss.id = t.source_session_id
    ${where}
    ORDER BY t.ts DESC, t.seq ASC LIMIT ? OFFSET ?`;
  return db.prepare(sql).all(...args, cap, skip);
}

export function readConversation(db, id) {
  const record = resolveSessionRecord(db, id);
  if (!record) return null;

  const sourceSessionId = Number(record.id);
  const turnRows = db.prepare('SELECT * FROM turns WHERE source_session_id = ? ORDER BY seq ASC').all(sourceSessionId);
  const turns = turnRows.map((row) => ({
    id: Number(row.id),
    seq: Number(row.seq),
    ts: Number(row.ts ?? 0),
    model: typeof row.model === 'string' ? row.model : null,
    translated_model: typeof row.translated_model === 'string' ? row.translated_model : null,
    status: String(row.status ?? 'ok'),
    error_kind: typeof row.error_kind === 'string' ? row.error_kind : null,
    subscription: typeof row.subscription === 'string' ? row.subscription : null,
    prompt_tokens: typeof row.prompt_tokens === 'number' ? row.prompt_tokens : null,
    completion_tokens: typeof row.completion_tokens === 'number' ? row.completion_tokens : null,
    cache_tokens: typeof row.cache_tokens === 'number' ? row.cache_tokens : null,
    ms: typeof row.ms === 'number' ? row.ms : null,
    messages: [],
  }));

  if (turns.length > 0) {
    const hasMsgMeta = getTableColumns(db, 'messages').has('meta_json');
    const msgMetaSel = hasMsgMeta ? 'm.meta_json AS msg_meta_json' : 'NULL AS msg_meta_json';
    const turnIds = turns.map((t) => t.id);
    const turnById = new Map(turns.map((t) => [t.id, t]));
    const msgById = new Map();
    for (let i = 0; i < turnIds.length; i += SQLITE_IN_CHUNK) {
      const chunk = turnIds.slice(i, i + SQLITE_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const messageRows = db.prepare(`
        SELECT m.id AS message_id, m.turn_id, m.seq, m.role, m.name, m.tool_call_id, m.origin, ${msgMetaSel},
          p.idx, p.type, p.text, p.meta_json
        FROM messages m LEFT JOIN parts p ON p.message_id = m.id
        WHERE m.turn_id IN (${placeholders})
        ORDER BY m.turn_id, m.seq, p.idx`).all(...chunk);

      for (const row of messageRows) {
        const turn = turnById.get(Number(row.turn_id));
        if (!turn) continue;
        const msgId = Number(row.message_id);
        let msg = msgById.get(msgId);
        if (!msg) {
          msg = {
            seq: Number(row.seq),
            role: String(row.role ?? 'user'),
            name: typeof row.name === 'string' ? row.name : null,
            tool_call_id: typeof row.tool_call_id === 'string' ? row.tool_call_id : null,
            origin: typeof row.origin === 'string' ? row.origin : null,
            meta: safeParseJsonObj(row.msg_meta_json),
            parts: [],
          };
          msgById.set(msgId, msg);
          turn.messages.push(msg);
        }
        if (row.type != null) {
          msg.parts.push({
            type: String(row.type),
            text: typeof row.text === 'string' ? row.text : null,
            meta: safeParseJsonObj(row.meta_json),
          });
        }
      }
    }
  }

  return { session: mapSessionRow(record), turns, total_turns: turns.length };
}

export function filterMessageParts(msg, opts) {
  if (msg.role === 'system') {
    if (!opts.showSystem) return [];
    return msg.parts.filter((p) => p.type === 'text' && (p.text || '').trim().length > 0);
  }
  if (msg.role === 'tool') {
    if (!opts.showTools) return [];
    return msg.parts.filter((p) => (p.type === 'tool_result' || p.type === 'text') && (p.text || '').length > 0);
  }
  const kept = [];
  for (const part of msg.parts) {
    if (part.type === 'text' && (part.text || '').trim().length > 0) kept.push(part);
    else if (part.type === 'image') kept.push(part);
    else if (part.type === 'reasoning' && opts.showThinking && (part.text || '').trim().length > 0) kept.push(part);
    else if (part.type === 'tool_call' && opts.showTools) kept.push(part);
    else if (part.type === 'tool_result' && opts.showTools && (part.text || '').length > 0) kept.push(part);
  }
  return kept;
}

function isRangeTurnsSpec(turns) {
  if (Array.isArray(turns)) return true;
  if (typeof turns === 'number') return turns < 0;
  if (typeof turns === 'string') return /[,.-]|^-/.test(turns.trim());
  return false;
}

export function showSession(db, id, {
  turns = 10,
  tools = false,
  thinking = false,
  full = false,
  budget,
  detail,
  since,
  until,
  timeZone,
} = {}) {
  const view = readConversation(db, id);
  if (!view) return null;

  const win = resolveTimeWindow({ since, until, timeZone });
  const opts = {
    showTools: full || tools,
    showThinking: full || thinking,
    showSystem: full,
    full,
    capBody: !full,
    timeZone,
  };

  const toolNames = new Map();
  for (const turn of view.turns) {
    for (const msg of turn.messages) {
      for (const part of msg.parts) {
        if (part.type === 'tool_call' && part.meta?.id && part.meta?.name) {
          toolNames.set(String(part.meta.id), String(part.meta.name));
        }
      }
    }
  }

  const visible = [];
  let skipped = 0;
  for (const turn of view.turns) {
    if (win.since !== undefined && turn.ts < win.since) continue;
    if (win.until !== undefined && turn.ts >= win.until) continue;
    const messages = [];
    for (const msg of turn.messages) {
      const parts = filterMessageParts(msg, opts);
      if (parts.length > 0) messages.push({ ...msg, parts });
    }
    if (messages.length > 0 || turn.status !== 'ok') visible.push({ turn, messages });
    else skipped += 1;
  }

  let shown;
  if (full) {
    shown = visible;
  } else if (isRangeTurnsSpec(turns)) {
    const [fromRaw, toRaw] = parseTurnsSpec(turns);
    const maxSeq = view.turns.length > 0 ? view.turns[view.turns.length - 1].seq : 0;
    const from = fromRaw < 0 ? maxSeq + 1 + fromRaw : fromRaw;
    const to = toRaw < 0 ? maxSeq + 1 + toRaw : toRaw;
    shown = visible.filter((item) => item.turn.seq >= from && item.turn.seq <= to);
  } else {
    const winCount = Math.min(visible.length, Math.max(1, Number(turns) || 10));
    shown = visible.slice(Math.max(0, visible.length - winCount));
  }

  const transcript = (budget !== undefined || detail !== undefined)
    ? renderTranscript(view, {
      budget,
      detail,
      turns: isRangeTurnsSpec(turns) ? turns : undefined,
      since: win.since,
      until: win.until,
      includeThinking: full || thinking,
      includeSystem: full,
      timeZone,
    })
    : undefined;

  return {
    session: view.session,
    total_turns: view.total_turns,
    visible_turns: visible.length,
    skipped_turns: skipped,
    truncated: !full && visible.length > shown.length,
    shown,
    toolNames,
    opts,
    ...(transcript ? { transcript } : {}),
  };
}

export function transcriptSession(db, id, {
  budget = 4000,
  detail = 'auto',
  turns,
  since,
  until,
  thinking = false,
  full = false,
  timeZone,
} = {}) {
  const view = readConversation(db, id);
  if (!view) return null;
  const win = resolveTimeWindow({ since, until, timeZone });
  return renderTranscript(view, {
    budget: full && budget === 4000 ? Number.POSITIVE_INFINITY : budget,
    detail: full && detail === 'auto' ? 'full' : detail,
    turns,
    since: win.since,
    until: win.until,
    includeThinking: full || thinking,
    includeSystem: full,
    timeZone,
  });
}

export function renderShowMarkdown(data) {
  if (data.transcript) return data.transcript.text;

  const { session: s, shown, toolNames, opts, skipped_turns: skipped, truncated, visible_turns: vis } = data;
  const lines = [`# ${s.title || `Session ${s.id}`}`, ''];
  const meta = [`**id**: \`${s.id}\``, `**tenant**: ${s.tenant}`, `**turns**: ${data.total_turns}`];
  if (s.cwd) meta.push(`**cwd**: \`${s.cwd}\``);
  if (s.context_tokens !== null) meta.push(`**ctx**: ${humanTokens(s.context_tokens)}`);
  if (s.status && s.status !== 'active') meta.push(`**status**: ${s.status}`);
  lines.push(`- ${meta.join(' · ')}`);
  if (s.created_at || s.last_seen_at) {
    lines.push(`- **time**: ${s.created_at ? formatTimestamp(s.created_at, { timeZone: opts.timeZone, withYear: true }) : '–'} ~ ${s.last_seen_at ? formatTimestamp(s.last_seen_at, { timeZone: opts.timeZone, withYear: true }) : '–'}`);
  }
  const notes = [];
  if (truncated) notes.push(`showing ${shown.length}/${vis} turns`);
  if (!opts.full && skipped > 0) notes.push(`${skipped} tool/thinking-only turns hidden`);
  if (notes.length > 0) lines.push('', `> ${notes.join(' · ')}`);

  if (shown.length === 0) {
    lines.push('', '_(no text messages under current filter; try --tools, --thinking, or --full)_');
    return lines.join('\n');
  }

  for (const { turn, messages } of shown) {
    const header = [`### Turn ${turn.seq}`, formatTimestamp(turn.ts, { timeZone: opts.timeZone, withYear: false })];
    if (turn.status !== 'ok') header.push(turn.error_kind ? `${turn.status}(${turn.error_kind})` : turn.status);
    if (turn.model) header.push(turn.model);
    if (turn.ms !== null) header.push(`${turn.ms}ms`);
    lines.push('', header.join(' · '));

    for (const msg of messages) {
      if (msg.role === 'tool') {
        const name = (msg.tool_call_id && toolNames.get(msg.tool_call_id)) || msg.name || 'tool';
        const raw = msg.parts.map((p) => p.text || '').join('\n').trim();
        lines.push('', opts.capBody === false
          ? `**Tool (${name}):**\n\n\`\`\`\n${raw}\n\`\`\``
          : `- \`tool\` **${name}** (${raw.length} chars): ${capInline(stripAnsi(raw), TOOL_RESULT_CAP)}`);
        continue;
      }
      const label = msg.role === 'user' ? 'User' : msg.role === 'assistant' ? 'Assistant' : msg.role;
      const texts = [];
      const thinking = [];
      const calls = [];
      for (const part of msg.parts) {
        if (part.type === 'text' && part.text) texts.push(part.text.trim());
        else if (part.type === 'image') texts.push('[image]');
        else if (part.type === 'reasoning' && part.text) thinking.push(part.text.trim());
        else if (part.type === 'tool_call') {
          calls.push({ name: part.meta?.name || 'tool', args: part.text || '' });
        }
      }
      if (thinking.length > 0) {
        const body = thinking.join('\n\n');
        lines.push('', `**Thinking:**\n${opts.capBody ? capText(cleanMessageText(body), THINKING_CAP) : body}`);
      }
      if (texts.length > 0) {
        const body = texts.join('\n\n');
        lines.push('', `**${label}:**\n${opts.capBody ? capText(cleanMessageText(body), PREVIEW_CAP) : body}`);
      }
      if (calls.length > 0) {
        lines.push('', calls.map((c) => {
          const args = opts.capBody === false ? c.args : capInline(c.args, TOOL_CALL_CAP);
          return args ? `- \`call\` **${c.name}**: \`${args}\`` : `- \`call\` **${c.name}**`;
        }).join('\n'));
      }
    }
  }
  return lines.join('\n');
}

export function queryParts(db, {
  query,
  roles,
  partTypes,
  tenant,
  project,
  cwd,
  model,
  status,
  since,
  until,
  slow = false,
  dedupeBySession = false,
  timeZone,
  limit = 50,
  offset = 0,
} = {}) {
  const rawQuery = String(query || '').trim();
  const tokens = rawQuery.split(/\s+/).filter(Boolean);
  const hasShortToken = tokens.length === 0 || tokens.some((t) => t.length < 3);
  const hasNonTextPart = Array.isArray(partTypes) && partTypes.some((pt) => pt !== 'text');
  const useSlow = Boolean(slow || hasShortToken || hasNonTextPart);

  const cap = Math.min(2000, Math.max(1, Number(limit) || 50));
  const skip = Math.max(0, Number(offset) || 0);
  const fetchCap = dedupeBySession ? Math.min(2000, (cap + skip) * 5) : cap;
  const fetchOffset = dedupeBySession ? 0 : skip;

  const win = resolveTimeWindow({ since, until, timeZone });
  const resolvedProject = normalizeProjectFilter(project, cwd);
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');

  const clauses = [];
  const args = [];
  let fromClause;

  if (!useSlow) {
    fromClause = `FROM parts_fts JOIN parts p ON p.id = parts_fts.rowid
      JOIN messages m ON m.id = p.message_id
      JOIN turns t ON t.id = m.turn_id
      JOIN source_sessions ss ON ss.id = t.source_session_id`;
    clauses.push('parts_fts MATCH ?');
    args.push(buildFtsMatch(rawQuery));
    if (win.since !== undefined && win.since > 0) {
      clauses.push('t.ts >= ?');
      args.push(win.since);
    }
  } else {
    fromClause = `FROM parts p JOIN messages m ON m.id = p.message_id
      JOIN turns t ON t.id = m.turn_id
      JOIN source_sessions ss ON ss.id = t.source_session_id`;
    const cutoff = win.since !== undefined ? win.since : (Date.now() - 90 * 86_400_000);
    if (cutoff > 0) {
      clauses.push('t.ts >= ?');
      args.push(cutoff);
    }
    const types = Array.isArray(partTypes) && partTypes.length > 0 ? partTypes : ['text'];
    clauses.push(`p.type IN (${types.map(() => '?').join(',')})`);
    args.push(...types);
    if (rawQuery.length > 0) {
      if (tokens.length > 1) {
        for (const tok of tokens) {
          clauses.push("p.text LIKE ? ESCAPE '\\'");
          args.push(`%${escapeLike(tok)}%`);
        }
      } else {
        clauses.push("p.text LIKE ? ESCAPE '\\'");
        args.push(`%${escapeLike(rawQuery)}%`);
      }
    }
  }

  if (win.until !== undefined) {
    clauses.push('t.ts < ?');
    args.push(win.until);
  }
  if (Array.isArray(roles) && roles.length > 0) {
    clauses.push(`m.role IN (${roles.map(() => '?').join(',')})`);
    args.push(...roles);
  }
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  if (resolvedProject !== undefined) {
    if (!hasCwd) clauses.push('0 = 1');
    else {
      clauses.push('ss.cwd = ?');
      args.push(resolvedProject);
    }
  }
  if (model !== undefined) {
    clauses.push('t.model = ?');
    args.push(model);
  }
  if (status !== undefined) {
    clauses.push('t.status = ?');
    args.push(status);
  }

  const cwdSelect = hasCwd ? 'ss.cwd AS cwd' : 'NULL AS cwd';
  const sql = `SELECT ss.native_id AS session_id, ss.title AS title, ${cwdSelect},
      ss.last_seen_at AS session_last_seen_at,
      t.seq AS turn_seq, t.ts AS ts, t.model AS model,
      t.status AS turn_status, m.role AS role, p.type AS part_type, p.text AS text, ss.tenant AS tenant
    ${fromClause}
    WHERE ${clauses.join(' AND ')}
    ORDER BY t.ts DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...args, fetchCap, fetchOffset);

  const mode = useSlow ? 'like' : 'fts_trigram';
  const fallbackReason = useSlow ? (slow ? 'slow' : hasNonTextPart ? 'non_text_part' : 'short_token') : null;
  if (!dedupeBySession) {
    return { mode, fallbackReason, rows };
  }

  const deduped = [];
  const seen = new Set();
  for (const r of rows) {
    const sid = String(r.session_id);
    if (seen.has(sid)) continue;
    seen.add(sid);
    deduped.push(r);
    if (deduped.length >= skip + cap) break;
  }
  return { mode, fallbackReason, rows: deduped.slice(skip) };
}

function findMatchingTitles(db, query, { tenant, project, cwd, since, until, timeZone, limit = 50 } = {}) {
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const clauses = ['ss.title IS NOT NULL', "ss.title != ''"];
  const args = [];
  for (const tok of tokens) {
    clauses.push("LOWER(ss.title) LIKE ? ESCAPE '\\'");
    args.push(`%${escapeLike(tok)}%`);
  }
  appendSessionScopeClauses(db, clauses, args, { tenant, project, cwd, since, until, timeZone });
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');
  const cwdCol = hasCwd ? 'ss.cwd AS cwd' : 'NULL AS cwd';
  return db.prepare(`SELECT ss.native_id AS session_id, ss.title AS title, ${cwdCol},
      ss.tenant AS tenant, ss.last_seen_at AS last_seen_at
    FROM source_sessions ss
    WHERE ${clauses.join(' AND ')}
    ORDER BY ss.last_seen_at DESC LIMIT ?`).all(...args, limit);
}

export function searchSessions(db, {
  query,
  limit = 10,
  tenant,
  project,
  cwd,
  slow = false,
  since,
  until,
  matchesPerSession = 3,
  timeZone,
} = {}) {
  const cap = Math.min(100, Math.max(1, Number(limit) || 10));
  const maxMatches = Math.max(1, Number(matchesPerSession) || 3);
  const res = queryParts(db, {
    query,
    roles: ['user', 'assistant'],
    partTypes: ['text'],
    tenant,
    project,
    cwd,
    since,
    until,
    slow,
    dedupeBySession: false,
    timeZone,
    limit: Math.min(2000, cap * Math.max(5, maxMatches * 3)),
  });

  const bySession = new Map();
  const ensureBucket = (sid, seed) => {
    let b = bySession.get(sid);
    if (!b) {
      b = {
        session_id: sid,
        title: seed.title ?? null,
        cwd: seed.cwd ?? null,
        tenant: String(seed.tenant ?? 'default'),
        ts: Number(seed.ts ?? 0),
        turn_seq: Number(seed.turn_seq ?? 0),
        role: String(seed.role ?? 'title'),
        snippet: seed.snippet,
        last_seen_at: Number(seed.last_seen_at ?? seed.ts ?? 0),
        matches: [],
      };
      bySession.set(sid, b);
    }
    return b;
  };

  for (const t of findMatchingTitles(db, query, { tenant, project, cwd, since, until, timeZone, limit: cap })) {
    const sid = String(t.session_id);
    const ts = Number(t.last_seen_at ?? 0);
    const b = ensureBucket(sid, {
      title: t.title,
      cwd: t.cwd ?? null,
      tenant: t.tenant,
      ts,
      turn_seq: 0,
      role: 'title',
      snippet: String(t.title),
      last_seen_at: ts,
    });
    b.matches.push({
      source: 'title',
      turn_seq: null,
      ts: ts || null,
      time: ts ? formatTimestamp(ts, { timeZone, withYear: true }) : null,
      snippet: extractSnippet(String(t.title), query),
    });
  }

  for (const r of res.rows) {
    const sid = String(r.session_id);
    const ts = Number(r.ts ?? 0);
    const snippet = extractSnippet(String(r.text ?? ''), query);
    const b = ensureBucket(sid, {
      title: typeof r.title === 'string' ? r.title : null,
      cwd: typeof r.cwd === 'string' ? r.cwd : null,
      tenant: r.tenant,
      ts,
      turn_seq: Number(r.turn_seq ?? 0),
      role: String(r.role),
      snippet,
      last_seen_at: Number(r.session_last_seen_at ?? ts),
    });
    if (b.role === 'title' && b.matches.length === 1) {
      // Promote first message hit to primary fields while keeping title in matches
      b.ts = ts;
      b.turn_seq = Number(r.turn_seq ?? 0);
      b.role = String(r.role);
      b.snippet = snippet;
    }
    if (b.matches.length < maxMatches) {
      b.matches.push({
        source: String(r.role),
        turn_seq: Number(r.turn_seq ?? 0),
        ts,
        time: formatTimestamp(ts, { timeZone, withYear: true }),
        snippet,
      });
    }
  }

  const hits = [...bySession.values()]
    .sort((a, b) => (b.last_seen_at || b.ts) - (a.last_seen_at || a.ts))
    .slice(0, cap)
    .map((b) => ({
      session_id: b.session_id,
      title: b.title,
      cwd: b.cwd,
      ts: b.ts,
      time: formatTimestamp(b.ts, { timeZone, withYear: true }),
      turn_seq: b.turn_seq,
      role: b.role,
      snippet: b.snippet,
      tenant: b.tenant,
      matches: b.matches,
    }));

  return {
    query,
    mode: res.mode,
    ...(res.fallbackReason ? { fallback_reason: res.fallbackReason } : {}),
    hits,
  };
}

/**
 * Query paired tool calls + results across sessions (or a single session).
 */
export function queryCalls(db, {
  sessionId,
  tool,
  match,
  result,
  error,
  flags,
  tenant,
  project,
  cwd,
  since,
  until,
  timeZone,
  limit = 50,
  offset = 0,
} = {}) {
  const cap = Math.min(2000, Math.max(1, Number(limit) || 50));
  const skip = Math.max(0, Number(offset) || 0);
  const toolSet = normalizeToolFilter(tool);
  const argsRegex = match !== undefined ? buildRegex(match, flags) : null;
  const resultRegex = result !== undefined ? buildRegex(result, flags) : null;

  const clauses = ["p.type = 'tool_call'"];
  const args = [];
  if (sessionId !== undefined) {
    const resolved = resolveSessionId(db, sessionId);
    if (!resolved) return [];
    clauses.push('ss.native_id = ?');
    args.push(resolved);
  }
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  const resolvedProject = normalizeProjectFilter(project, cwd);
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');
  if (resolvedProject !== undefined) {
    if (!hasCwd) clauses.push('0 = 1');
    else {
      clauses.push('ss.cwd = ?');
      args.push(resolvedProject);
    }
  }
  const win = resolveTimeWindow({ since, until, timeZone });
  if (win.since !== undefined) {
    clauses.push('t.ts >= ?');
    args.push(win.since);
  }
  if (win.until !== undefined) {
    clauses.push('t.ts < ?');
    args.push(win.until);
  }

  const cwdCol = hasCwd ? 'ss.cwd AS cwd' : 'NULL AS cwd';
  const callRows = db.prepare(`SELECT ss.id AS ss_id, ss.native_id AS session_id, ss.title AS title,
      ${cwdCol}, ss.tenant AS tenant,
      t.seq AS turn_seq, t.ts AS ts, t.model AS model,
      p.text AS args_raw, p.meta_json AS meta_json
    FROM parts p
    JOIN messages m ON m.id = p.message_id
    JOIN turns t ON t.id = m.turn_id
    JOIN source_sessions ss ON ss.id = t.source_session_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY t.ts DESC, p.id DESC`).all(...args);

  const candidates = [];
  const callIdsBySession = new Map();
  for (const r of callRows) {
    const meta = safeParseJsonObj(r.meta_json);
    const toolName = meta?.name ? String(meta.name) : 'tool';
    if (toolSet && !toolSet.has(toolName)) continue;
    const argsRaw = typeof r.args_raw === 'string' ? r.args_raw : '';
    if (argsRegex && !argsRegex.test(argsRaw)) continue;
    const callId = meta?.id ? String(meta.id) : null;
    const ssId = Number(r.ss_id);
    if (callId) {
      let set = callIdsBySession.get(ssId);
      if (!set) {
        set = new Set();
        callIdsBySession.set(ssId, set);
      }
      set.add(callId);
    }
    candidates.push({ row: r, toolName, callId, argsRaw });
  }

  // Batch-load matching tool_result rows keyed by `${ssId}\0${toolCallId}`
  const hasMsgMeta = getTableColumns(db, 'messages').has('meta_json');
  const msgMetaSel = hasMsgMeta ? 'm.meta_json AS msg_meta_json' : 'NULL AS msg_meta_json';
  const resultsByKey = new Map();
  for (const [ssId, idSet] of callIdsBySession) {
    const ids = [...idSet];
    for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK) {
      const chunk = ids.slice(i, i + SQLITE_IN_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const resRows = db.prepare(`SELECT m.tool_call_id AS call_id, ${msgMetaSel},
          p.text AS text, p.meta_json AS meta_json
        FROM messages m
        JOIN turns t ON t.id = m.turn_id
        JOIN parts p ON p.message_id = m.id
        WHERE t.source_session_id = ?
          AND m.role = 'tool'
          AND m.tool_call_id IN (${placeholders})
          AND p.type IN ('tool_result', 'text')
        ORDER BY m.id ASC, p.idx ASC`).all(ssId, ...chunk);
      for (const rr of resRows) {
        const key = `${ssId}\0${rr.call_id}`;
        const prev = resultsByKey.get(key) || { texts: [], isError: false };
        if (typeof rr.text === 'string' && rr.text.length > 0) prev.texts.push(rr.text);
        if (isToolResultError({ meta: safeParseJsonObj(rr.meta_json) }, { meta: safeParseJsonObj(rr.msg_meta_json) })) {
          prev.isError = true;
        }
        resultsByKey.set(key, prev);
      }
    }
  }

  const matched = [];
  for (const item of candidates) {
    const { row: r, toolName, callId, argsRaw } = item;
    const resEntry = callId ? resultsByKey.get(`${Number(r.ss_id)}\0${callId}`) : undefined;
    const resultText = resEntry ? resEntry.texts.join('\n') : null;
    const isErr = resEntry ? resEntry.isError : null;
    if (error === true && isErr !== true) continue;
    if (error === false && isErr !== false) continue;
    if (resultRegex && (resultText === null || !resultRegex.test(resultText))) continue;

    matched.push({
      session_id: String(r.session_id),
      title: typeof r.title === 'string' ? r.title : null,
      cwd: typeof r.cwd === 'string' ? r.cwd : null,
      tenant: String(r.tenant ?? 'default'),
      turn_seq: Number(r.turn_seq),
      ts: Number(r.ts ?? 0),
      time: formatTimestamp(Number(r.ts ?? 0), { timeZone, withYear: true }),
      model: typeof r.model === 'string' ? r.model : null,
      call_id: callId,
      tool: toolName,
      args_raw: argsRaw,
      args: safeParseJsonObj(argsRaw) ?? {},
      result: resultText,
      result_chars: resultText === null ? null : resultText.length,
      is_error: isErr,
    });
    if (matched.length >= skip + cap) break;
  }
  return matched.slice(skip);
}

const GREP_SOURCE_MAP = {
  user: { role: 'user', type: 'text' },
  assistant: { role: 'assistant', type: 'text' },
  thinking: { role: 'assistant', type: 'reasoning' },
  args: { role: 'assistant', type: 'tool_call' },
  result: { role: 'tool', type: 'tool_result' },
};

export function grepParts(db, {
  pattern,
  flags,
  sources,
  tool,
  sessionId,
  tenant,
  project,
  cwd,
  since,
  until,
  timeZone,
  limit = 50,
} = {}) {
  const regex = buildRegex(pattern, flags);
  const cap = Math.min(2000, Math.max(1, Number(limit) || 50));
  const wantedSources = Array.isArray(sources) && sources.length > 0
    ? sources
    : ['user', 'assistant', 'args', 'result'];
  for (const s of wantedSources) {
    if (!GREP_SOURCE_MAP[s]) {
      throw new Error(`Unknown grep source "${s}". Expected: ${Object.keys(GREP_SOURCE_MAP).join(', ')}`);
    }
  }

  const toolSet = normalizeToolFilter(tool);
  const clauses = [];
  const args = [];
  if (sessionId !== undefined) {
    const resolved = resolveSessionId(db, sessionId);
    if (!resolved) return { pattern: regex.source, hits: [] };
    clauses.push('ss.native_id = ?');
    args.push(resolved);
  }
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  const resolvedProject = normalizeProjectFilter(project, cwd);
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');
  if (resolvedProject !== undefined) {
    if (!hasCwd) clauses.push('0 = 1');
    else {
      clauses.push('ss.cwd = ?');
      args.push(resolvedProject);
    }
  }
  const win = resolveTimeWindow({ since, until, timeZone });
  if (win.since !== undefined) {
    clauses.push('t.ts >= ?');
    args.push(win.since);
  }
  if (win.until !== undefined) {
    clauses.push('t.ts < ?');
    args.push(win.until);
  }

  const srcClauses = wantedSources.map((s) => {
    const spec = GREP_SOURCE_MAP[s];
    args.push(spec.role, spec.type);
    return '(m.role = ? AND p.type = ?)';
  });
  clauses.push(`(${srcClauses.join(' OR ')})`);
  clauses.push('p.text IS NOT NULL');

  const cwdCol = hasCwd ? 'ss.cwd AS cwd' : 'NULL AS cwd';
  const rows = db.prepare(`SELECT ss.id AS ss_id, ss.native_id AS session_id, ss.title AS title, ${cwdCol}, ss.tenant AS tenant,
      t.seq AS turn_seq, t.ts AS ts, m.role AS role, m.name AS msg_name, m.tool_call_id AS msg_call_id,
      p.type AS part_type, p.text AS text, p.meta_json AS meta_json
    FROM parts p
    JOIN messages m ON m.id = p.message_id
    JOIN turns t ON t.id = m.turn_id
    JOIN source_sessions ss ON ss.id = t.source_session_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY t.ts DESC, p.id DESC`).all(...args);

  const sessionToolNames = new Map();
  const resolveToolNameForCall = (ssId, callId) => {
    if (!callId) return null;
    let map = sessionToolNames.get(ssId);
    if (!map) {
      map = new Map();
      const tcRows = db.prepare(`SELECT p.meta_json AS meta_json
        FROM parts p
        JOIN messages m ON m.id = p.message_id
        JOIN turns t ON t.id = m.turn_id
        WHERE t.source_session_id = ? AND p.type = 'tool_call'`).all(ssId);
      for (const tc of tcRows) {
        const meta = safeParseJsonObj(tc.meta_json);
        if (meta?.id && meta?.name) map.set(String(meta.id), String(meta.name));
      }
      sessionToolNames.set(ssId, map);
    }
    return map.get(String(callId)) ?? null;
  };

  const hits = [];
  for (const r of rows) {
    let source = 'assistant';
    if (r.role === 'user') source = 'user';
    else if (r.part_type === 'reasoning') source = 'thinking';
    else if (r.part_type === 'tool_call') source = 'args';
    else if (r.role === 'tool') source = 'result';

    const meta = safeParseJsonObj(r.meta_json);
    const callId = (meta?.id ? String(meta.id) : null) ?? (typeof r.msg_call_id === 'string' ? r.msg_call_id : null);
    let toolName = (meta?.name ? String(meta.name) : null) ?? (typeof r.msg_name === 'string' ? r.msg_name : null);
    if (!toolName && source === 'result' && callId) {
      toolName = resolveToolNameForCall(Number(r.ss_id), callId);
    }
    if (toolSet && (source === 'args' || source === 'result')) {
      if (!toolName || !toolSet.has(toolName)) continue;
    }

    const text = String(r.text ?? '');
    const m = regex.exec(text);
    if (!m) continue;

    const flat = oneLine(text);
    const flatMatch = regex.exec(flat);
    const target = flatMatch ? flatMatch[0] : oneLine(m[0]);
    const at = flatMatch ? flatMatch.index : (target ? flat.indexOf(target) : -1);
    const snippet = at >= 0
      ? extractMatchWindow(flat, at, target.length, 160)
      : capInline(flat, 160);

    hits.push({
      session_id: String(r.session_id),
      title: typeof r.title === 'string' ? r.title : null,
      cwd: typeof r.cwd === 'string' ? r.cwd : null,
      tenant: String(r.tenant ?? 'default'),
      turn_seq: Number(r.turn_seq),
      ts: Number(r.ts ?? 0),
      time: formatTimestamp(Number(r.ts ?? 0), { timeZone, withYear: true }),
      source,
      tool: toolName,
      call_id: (meta?.id ? String(meta.id) : null) ?? (typeof r.msg_call_id === 'string' ? r.msg_call_id : null),
      match: m[0],
      snippet,
    });
    if (hits.length >= cap) break;
  }

  return { pattern: regex.source, hits };
}

export function statsSessions(db, {
  days = 14,
  since,
  until,
  tenant,
  project,
  cwd,
  by,
  tool,
  error,
  now = Date.now(),
  timeZone,
  limit = 50,
} = {}) {
  const clampedDays = Math.min(365, Math.max(1, Number(days) || 14));
  const win = resolveTimeWindow({ since, until, now, timeZone });
  const effectiveSince = win.since !== undefined ? win.since : (now - clampedDays * 86_400_000);
  const resolvedProject = normalizeProjectFilter(project, cwd);
  const hasCwd = getTableColumns(db, 'source_sessions').has('cwd');

  const clauses = ['t.ts >= ?'];
  const args = [effectiveSince];
  if (win.until !== undefined) {
    clauses.push('t.ts < ?');
    args.push(win.until);
  }
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  if (resolvedProject !== undefined) {
    if (!hasCwd) clauses.push('0 = 1');
    else {
      clauses.push('ss.cwd = ?');
      args.push(resolvedProject);
    }
  }
  const from = `FROM turns t JOIN source_sessions ss ON ss.id = t.source_session_id WHERE ${clauses.join(' AND ')}`;

  const totals = db.prepare(`SELECT COUNT(*) AS turns,
    SUM(CASE WHEN t.status = 'ok' THEN 1 ELSE 0 END) AS ok,
    SUM(CASE WHEN t.status = 'error' THEN 1 ELSE 0 END) AS errors,
    SUM(CASE WHEN t.status = 'incomplete' THEN 1 ELSE 0 END) AS incomplete,
    SUM(COALESCE(t.prompt_tokens,0)) AS prompt_tokens,
    SUM(COALESCE(t.completion_tokens,0)) AS completion_tokens,
    SUM(COALESCE(t.cache_tokens,0)) AS cache_tokens
    ${from}`).get(...args) || {};

  const byModel = db.prepare(`SELECT t.model AS model, COUNT(*) AS turns, SUM(COALESCE(t.completion_tokens,0)) AS completion_tokens
    ${from} GROUP BY t.model ORDER BY turns DESC`).all(...args);
  const byTenant = db.prepare(`SELECT ss.tenant AS tenant, COUNT(*) AS turns
    ${from} GROUP BY ss.tenant ORDER BY turns DESC`).all(...args);

  const callsList = queryCalls(db, {
    tool,
    error,
    tenant,
    project,
    cwd,
    since: effectiveSince,
    until: win.until,
    timeZone,
    limit: 2000,
  });

  const toolAgg = new Map();
  for (const c of callsList) {
    let b = toolAgg.get(c.tool);
    if (!b) {
      b = { tool: c.tool, calls: 0, errors: 0 };
      toolAgg.set(c.tool, b);
    }
    b.calls += 1;
    if (c.is_error === true) b.errors += 1;
  }
  const byTool = [...toolAgg.values()].sort((a, b) => b.calls - a.calls);

  let byRows;
  if (by !== undefined) {
    const cap = Math.min(500, Math.max(1, Number(limit) || 50));
    if (by === 'tool') {
      byRows = byTool.slice(0, cap).map((r) => ({ key: r.tool, calls: r.calls, errors: r.errors }));
    } else if (by === 'day') {
      const buckets = new Map();
      for (const c of callsList) {
        const k = dayInTimeZone(c.ts, { timeZone });
        const b = buckets.get(k) || { key: k, calls: 0, errors: 0 };
        b.calls += 1;
        if (c.is_error === true) b.errors += 1;
        buckets.set(k, b);
      }
      byRows = [...buckets.values()].sort((a, b) => b.key.localeCompare(a.key)).slice(0, cap);
    } else if (by === 'model' || by === 'tenant' || by === 'project' || by === 'session') {
      const buckets = new Map();
      for (const c of callsList) {
        const k = by === 'model' ? (c.model ?? '(unknown)')
          : by === 'tenant' ? c.tenant
          : by === 'project' ? (c.cwd ?? '(unknown)')
          : c.session_id;
        const b = buckets.get(k) || { key: k, calls: 0, errors: 0 };
        b.calls += 1;
        if (c.is_error === true) b.errors += 1;
        buckets.set(k, b);
      }
      byRows = [...buckets.values()].sort((a, b) => b.calls - a.calls).slice(0, cap);
    } else {
      throw new Error(`Invalid stats --by "${by}". Expected: tool, day, model, tenant, project, session.`);
    }
  }

  return {
    window_days: clampedDays,
    since: dayInTimeZone(effectiveSince, { timeZone }),
    totals,
    by_model: byModel,
    by_tenant: byTenant,
    by_tool: byTool,
    ...(by !== undefined ? { by, by_rows: byRows } : {}),
  };
}

function parseFlags(argv, valueFlags, boolFlags = new Set()) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (boolFlags.has(a)) {
      flags[a.replace(/^--?/, '')] = true;
    } else if (valueFlags.has(a)) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for ${a}`);
      flags[a.slice(2)] = val;
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

const VALUE_FLAGS = new Set([
  '--limit', '--offset', '--tenant', '--project', '--cwd', '--turns', '--budget', '--detail',
  '--days', '--since', '--until', '--by', '--tool', '--match', '--result', '--flags',
  '--sources', '--session', '--db',
]);
const BOOL_FLAGS = new Set(['--json', '--tools', '--thinking', '--full', '--slow', '--all', '--error', '--ok', '-i']);

export async function runSessionCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage:',
      '  fstack session list [--limit 20] [--offset 0] [--tenant x] [--project p] [--since 7d] [--until ...] [--json]',
      '  fstack session projects [--limit 20] [--tenant x] [--since 30d] [--until ...] [--json]',
      '  fstack session show <id> [--turns 10|3-5|-1] [--budget 4000] [--detail spec] [--tools] [--thinking] [--full] [--since ...] [--until ...] [--json]',
      '  fstack session transcript <id> [--budget 4000] [--detail auto|brief|normal|full|user:full,call:brief] [--turns 3-5|-1] [--thinking] [--full] [--since ...] [--until ...] [--json]',
      '  fstack session search <query> [--limit 10] [--tenant x] [--project p] [--since 7d] [--until ...] [--all] [--slow] [--json]',
      '  fstack session calls [--tool name] [--match regex] [--result regex] [--error|--ok] [-i] [--session id] [--project p] [--tenant x] [--since 7d] [--limit 50] [--json]',
      '  fstack session grep <pattern> [--sources user,assistant,args,result,thinking] [--tool name] [-i] [--session id] [--project p] [--tenant x] [--since 7d] [--limit 50] [--json]',
      '  fstack session stats [--days 14] [--by tool|day|model|tenant|project|session] [--tool name] [--error|--ok] [--project p] [--tenant x] [--since 7d] [--json]',
      '  fstack session import [--from dsh|antigravity] [--rebuild] [--json]',
      '  fstack session export <id> [--md|--jsonl] [--tools] [--thinking] [--full] [--out file]',
    ].join('\n') + '\n');
    return 0;
  }

  let cfg;
  try {
    const env = deps.env ?? process.env;
    cfg = deps.config ?? loadConfig({ homeDir: deps.homeDir, env });
    assertCapabilityEnabled(cfg, 'session', false);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const timeZone = resolveTimeZone({ config: cfg, env: deps.env ?? process.env });

  if (sub === 'import') {
    const { runImportCli } = await import('./import.mjs');
    return runImportCli(argv.slice(1), deps);
  }
  if (sub === 'export') {
    const { runExportCli } = await import('./export.mjs');
    return runExportCli(argv.slice(1), deps);
  }

  let flags;
  try {
    flags = parseFlags(argv.slice(1), VALUE_FLAGS, BOOL_FLAGS);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  const dbPath = resolveDbPath({
    dbPath: flags.db ?? deps.dbPath,
    homeDir: deps.homeDir,
    config: deps.config,
    env: deps.env ?? process.env,
  });

  let db;
  try {
    db = openSessionsReadOnly(dbPath);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }

  try {
    if (sub === 'list') {
      const sessions = listSessions(db, {
        tenant: flags.tenant,
        project: flags.project,
        cwd: flags.cwd,
        since: flags.since,
        until: flags.until,
        timeZone,
        limit: flags.limit,
        offset: flags.offset,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
      } else {
        process.stdout.write(`# Sessions (${sessions.length}${flags.tenant ? ` · ${flags.tenant}` : ''})\n\n`);
        for (const s of sessions) {
          const parts = [`\`${s.id}\``, formatTimestamp(s.last_seen_at ?? 0, { timeZone, withYear: true }), s.tenant, `${s.turn_count}t`];
          if (s.cwd) parts.push(s.cwd);
          if (s.context_tokens !== null) parts.push(`ctx ${humanTokens(s.context_tokens)}`);
          if (s.title) parts.push(s.title);
          process.stdout.write(`- ${parts.join(' · ')}\n`);
        }
      }
      return 0;
    }

    if (sub === 'projects') {
      const projects = listProjects(db, {
        tenant: flags.tenant,
        since: flags.since,
        until: flags.until,
        timeZone,
        limit: flags.limit,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ projects }, null, 2)}\n`);
      } else {
        process.stdout.write(`# Projects (${projects.length})\n\n`);
        for (const p of projects) {
          const ts = p.last_seen_at ? formatTimestamp(p.last_seen_at, { timeZone, withYear: true }) : '–';
          process.stdout.write(`- **${p.project || '(unknown)'}** · ${p.sessions} sessions · ${p.turns} turns · active ${ts}\n`);
          process.stdout.write(`  latest \`${p.latest.id}\`${p.latest.title ? ` · ${p.latest.title}` : ''}\n`);
        }
      }
      return 0;
    }

    if (sub === 'show') {
      const id = flags._[0];
      if (!id) {
        process.stderr.write('Usage: fstack session show <id> [--turns 10|3-5|-1] [--budget 4000] [--detail spec] [--tools] [--thinking] [--full] [--json]\n');
        return 2;
      }
      const data = showSession(db, id, {
        turns: flags.turns ?? 10,
        tools: Boolean(flags.tools),
        thinking: Boolean(flags.thinking),
        full: Boolean(flags.full),
        budget: flags.budget,
        detail: flags.detail,
        since: flags.since,
        until: flags.until,
        timeZone,
      });
      if (!data) {
        process.stderr.write(`Session not found: ${id}\n`);
        return 1;
      }
      if (flags.json) {
        const jsonPayload = {
          session: data.session,
          total_turns: data.total_turns,
          visible_turns: data.visible_turns,
          skipped_turns: data.skipped_turns,
          truncated: data.truncated,
          turns: data.shown.map((item) => ({ ...item.turn, messages: item.messages })),
          ...(data.transcript ? { transcript: data.transcript } : {}),
        };
        process.stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
      } else {
        process.stdout.write(`${renderShowMarkdown(data)}\n`);
      }
      return 0;
    }

    if (sub === 'transcript') {
      const id = flags._[0];
      if (!id) {
        process.stderr.write('Usage: fstack session transcript <id> [--budget 4000] [--detail auto|brief|normal|full|user:full,call:brief] [--turns 3-5|-1] [--thinking] [--full] [--json]\n');
        return 2;
      }
      const view = transcriptSession(db, id, {
        budget: flags.budget === undefined ? 4000 : Number(flags.budget),
        detail: flags.detail ?? 'auto',
        turns: flags.turns,
        since: flags.since,
        until: flags.until,
        thinking: Boolean(flags.thinking),
        full: Boolean(flags.full),
        timeZone,
      });
      if (!view) {
        process.stderr.write(`Session not found: ${id}\n`);
        return 1;
      }
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      } else {
        process.stdout.write(`${view.text}\n`);
      }
      return 0;
    }

    if (sub === 'search') {
      const query = flags._.join(' ').trim();
      if (!query) {
        process.stderr.write('Usage: fstack session search <query> [--limit 10] [--tenant x] [--project p] [--since 7d] [--all] [--slow] [--json]\n');
        return 2;
      }
      const sinceVal = flags.all ? 0 : flags.since;
      const res = searchSessions(db, {
        query,
        limit: flags.limit,
        tenant: flags.tenant,
        project: flags.project,
        cwd: flags.cwd,
        slow: Boolean(flags.slow),
        since: sinceVal,
        until: flags.until,
        timeZone,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else if (res.hits.length === 0) {
        const note = res.fallback_reason ? ` · fallback:${res.fallback_reason}` : '';
        process.stdout.write(`No hits for "${query}" (${res.mode}${note})\n`);
      } else {
        const note = res.fallback_reason ? ` · fallback:${res.fallback_reason}` : '';
        process.stdout.write(`# Search "${query}" (${res.hits.length} · ${res.mode}${note})\n\n`);
        for (const h of res.hits) {
          const titlePart = h.title ? ` · ${h.title}` : '';
          process.stdout.write(`- \`${h.session_id}\` · ${h.time}${titlePart}\n`);
          for (const m of (h.matches || [])) {
            const loc = m.turn_seq ? `Turn ${m.turn_seq} · ` : '';
            process.stdout.write(`  - ${loc}**${m.source}**: ${m.snippet}\n`);
          }
        }
      }
      return 0;
    }

    if (sub === 'calls') {
      const errFilter = flags.error ? true : flags.ok ? false : undefined;
      const rxFlags = flags.i ? `${flags.flags || ''}i` : flags.flags;
      const rows = queryCalls(db, {
        sessionId: flags.session,
        tool: flags.tool,
        match: flags.match,
        result: flags.result,
        error: errFilter,
        flags: rxFlags,
        tenant: flags.tenant,
        project: flags.project,
        cwd: flags.cwd,
        since: flags.since,
        until: flags.until,
        timeZone,
        limit: flags.limit,
        offset: flags.offset,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ calls: rows }, null, 2)}\n`);
      } else if (rows.length === 0) {
        process.stdout.write('No matching tool calls.\n');
      } else {
        process.stdout.write(`# Tool Calls (${rows.length})\n\n`);
        for (const c of rows) {
          const statusLabel = c.is_error === true ? ' ✗' : c.is_error === false ? ' ✓' : '';
          const chars = c.result_chars !== null ? ` (${c.result_chars}c)` : '';
          process.stdout.write(`- \`${c.session_id}\` · Turn ${c.turn_seq} · ${c.time} · **${c.tool}**${statusLabel}${chars}: ${formatToolPrimaryArg(c.tool, c.args)}\n`);
          if (c.result) process.stdout.write(`  → ${capInline(stripAnsi(c.result), 160)}\n`);
        }
      }
      return 0;
    }

    if (sub === 'grep') {
      const pattern = flags._.join(' ').trim();
      if (!pattern) {
        process.stderr.write('Usage: fstack session grep <pattern> [--sources user,assistant,args,result,thinking] [--tool name] [-i] [--session id] [--json]\n');
        return 2;
      }
      const rxFlags = flags.i ? `${flags.flags || ''}i` : flags.flags;
      const sources = flags.sources ? String(flags.sources).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const res = grepParts(db, {
        pattern,
        flags: rxFlags,
        sources,
        tool: flags.tool,
        sessionId: flags.session,
        tenant: flags.tenant,
        project: flags.project,
        cwd: flags.cwd,
        since: flags.since,
        until: flags.until,
        timeZone,
        limit: flags.limit,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else if (res.hits.length === 0) {
        process.stdout.write(`No grep matches for "${pattern}".\n`);
      } else {
        process.stdout.write(`# Grep "${pattern}" (${res.hits.length})\n\n`);
        for (const h of res.hits) {
          const where = h.tool ? `${h.source}(${h.tool})` : h.source;
          process.stdout.write(`- \`${h.session_id}\` · Turn ${h.turn_seq} · ${h.time} · **${where}**: ${h.snippet}\n`);
        }
      }
      return 0;
    }

    if (sub === 'stats') {
      const errFilter = flags.error ? true : flags.ok ? false : undefined;
      const res = statsSessions(db, {
        days: flags.days,
        since: flags.since,
        until: flags.until,
        tenant: flags.tenant,
        project: flags.project,
        cwd: flags.cwd,
        by: flags.by,
        tool: flags.tool,
        error: errFilter,
        timeZone,
        limit: flags.limit,
      });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        const t = res.totals;
        process.stdout.write(`# Session Stats (last ${res.window_days}d, since ${res.since})\n\n`);
        process.stdout.write(`- **total**: ${Number(t.turns ?? 0)} turns (ok ${Number(t.ok ?? 0)} / err ${Number(t.errors ?? 0)}) · in ${humanTokens(Number(t.prompt_tokens ?? 0))} · out ${humanTokens(Number(t.completion_tokens ?? 0))} · cache ${humanTokens(Number(t.cache_tokens ?? 0))}\n`);
        if (res.by_tenant.length > 0) {
          process.stdout.write(`- **tenants**: ${res.by_tenant.map((r) => `${r.tenant} (${r.turns})`).join(' · ')}\n`);
        }
        if (res.by_model.length > 0) {
          process.stdout.write('- **models**:\n');
          for (const m of res.by_model) {
            process.stdout.write(`  - \`${m.model || '(unknown)'}\`: ${m.turns} turns · out ${humanTokens(Number(m.completion_tokens ?? 0))}\n`);
          }
        }
        if (Array.isArray(res.by_rows) && res.by_rows.length > 0) {
          process.stdout.write(`- **by ${res.by}**:\n`);
          for (const row of res.by_rows) {
            const pct = row.calls > 0 && row.errors > 0 ? ` (${((row.errors / row.calls) * 100).toFixed(1)}% err)` : '';
            process.stdout.write(`  - \`${row.key}\`: ${row.calls} calls · ${row.errors} errors${pct}\n`);
          }
        } else if (res.by_tool.length > 0) {
          process.stdout.write('- **tools**:\n');
          for (const row of res.by_tool.slice(0, 15)) {
            const pct = row.calls > 0 && row.errors > 0 ? ` (${((row.errors / row.calls) * 100).toFixed(1)}% err)` : '';
            process.stdout.write(`  - \`${row.tool}\`: ${row.calls} calls · ${row.errors} errors${pct}\n`);
          }
        }
      }
      return 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  } finally {
    db.close();
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runSessionCli();
}
