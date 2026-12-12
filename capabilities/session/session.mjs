/**
 * Read-only query tool for sessions.db using Node built-in node:sqlite.
 * Subcommands: list | show | search | stats
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertCapabilityEnabled, dayInTimeZone, expandHome, formatTimestamp, isCliMain, loadConfig, resolveHome, resolveTimeZone } from '../core/env.mjs';

const PREVIEW_CAP = 1500;
const THINKING_CAP = 800;
const TOOL_CALL_CAP = 160;
const TOOL_RESULT_CAP = 400;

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
  return `${text.slice(0, cap)}\n… (truncated, ${text.length} chars; pass --full)`;
}

function capInline(text, cap) {
  const flat = oneLine(text);
  return flat.length > cap ? `${flat.slice(0, cap)}…` : flat;
}

export function extractSnippet(body, query, maxChars = 140) {
  const flat = oneLine(body);
  const token = (String(query || '').split(/\s+/)[0] || String(query || '')).toLowerCase();
  const at = token ? flat.toLowerCase().indexOf(token) : -1;
  if (at < 0) return flat.slice(0, maxChars);
  const lead = Math.min(40, Math.floor(maxChars * 0.3));
  const trail = Math.max(20, maxChars - lead);
  const start = Math.max(0, at - lead);
  const end = Math.min(flat.length, at + token.length + trail);
  return `${start > 0 ? '…' : ''}${flat.slice(start, at)}«${flat.slice(at, at + token.length)}»${flat.slice(at + token.length, end)}${end < flat.length ? '…' : ''}`;
}

export function buildFtsMatch(query) {
  return String(query || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => `"${tok.replace(/"/g, '""')}"`)
    .join(' ');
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

export function listSessions(db, { tenant, limit = 20, offset = 0 } = {}) {
  const cap = Math.min(500, Math.max(1, Number(limit) || 20));
  const skip = Math.max(0, Number(offset) || 0);
  const rows = tenant !== undefined
    ? db.prepare(`${SESSION_SELECT} WHERE ss.tenant = ? ORDER BY ss.last_seen_at DESC LIMIT ? OFFSET ?`).all(tenant, cap, skip)
    : db.prepare(`${SESSION_SELECT} ORDER BY ss.last_seen_at DESC LIMIT ? OFFSET ?`).all(cap, skip);
  return rows.map(mapSessionRow);
}

export function queryTurns(db, { sessionId, fromSeq, toSeq, status, model, limit = 50, offset = 0 } = {}) {
  const clauses = [];
  const args = [];
  if (sessionId !== undefined) {
    clauses.push('ss.native_id = ?');
    args.push(sessionId);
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
  const record = db.prepare(`${SESSION_SELECT}
    WHERE ss.native_id = ?
    ORDER BY CASE s.kind WHEN 'gateway' THEN 0 ELSE 1 END LIMIT 1`).get(id);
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
    const turnIds = turns.map((t) => t.id);
    const placeholders = turnIds.map(() => '?').join(',');
    const messageRows = db.prepare(`
      SELECT m.id AS message_id, m.turn_id, m.seq, m.role, m.name, m.tool_call_id, m.origin,
        p.idx, p.type, p.text, p.meta_json
      FROM messages m LEFT JOIN parts p ON p.message_id = m.id
      WHERE m.turn_id IN (${placeholders})
      ORDER BY m.turn_id, m.seq, p.idx`).all(...turnIds);

    const turnById = new Map(turns.map((t) => [t.id, t]));
    const msgById = new Map();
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
          parts: [],
        };
        msgById.set(msgId, msg);
        turn.messages.push(msg);
      }
      if (row.type != null) {
        let meta = null;
        if (typeof row.meta_json === 'string') {
          try {
            const parsed = JSON.parse(row.meta_json);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed;
          } catch {
            meta = null;
          }
        }
        msg.parts.push({ type: String(row.type), text: typeof row.text === 'string' ? row.text : null, meta });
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

export function showSession(db, id, { turns = 10, tools = false, thinking = false, full = false, timeZone } = {}) {
  const view = readConversation(db, id);
  if (!view) return null;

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
    const messages = [];
    for (const msg of turn.messages) {
      const parts = filterMessageParts(msg, opts);
      if (parts.length > 0) messages.push({ ...msg, parts });
    }
    if (messages.length > 0 || turn.status !== 'ok') visible.push({ turn, messages });
    else skipped += 1;
  }

  const win = full ? visible.length : Math.min(visible.length, Math.max(1, Number(turns) || 10));
  const shown = visible.slice(Math.max(0, visible.length - win));

  return {
    session: view.session,
    total_turns: view.total_turns,
    visible_turns: visible.length,
    skipped_turns: skipped,
    truncated: !full && visible.length > shown.length,
    shown,
    toolNames,
    opts,
  };
}

export function renderShowMarkdown(data) {
  const { session: s, shown, toolNames, opts, skipped_turns: skipped, truncated, visible_turns: vis } = data;
  const lines = [`# ${s.title || `Session ${s.id}`}`, ''];
  const meta = [`**id**: \`${s.id}\``, `**tenant**: ${s.tenant}`, `**turns**: ${data.total_turns}`];
  if (s.context_tokens !== null) meta.push(`**ctx**: ${humanTokens(s.context_tokens)}`);
  if (s.status && s.status !== 'active') meta.push(`**status**: ${s.status}`);
  lines.push(`- ${meta.join(' · ')}`);
  if (s.created_at || s.last_seen_at) {
    lines.push(`- **time**: ${s.created_at ? formatTimestamp(s.created_at, { timeZone: opts.timeZone, withYear: true }) : '–'} ~ ${s.last_seen_at ? formatTimestamp(s.last_seen_at, { timeZone: opts.timeZone, withYear: true }) : '–'}`);
  }
  const notes = [];
  if (truncated) notes.push(`showing last ${shown.length}/${vis} turns`);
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
          : `- \`tool\` **${name}** (${raw.length} chars): ${capInline(raw, TOOL_RESULT_CAP)}`);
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
        lines.push('', `**Thinking:**\n${opts.capBody ? capText(body, THINKING_CAP) : body}`);
      }
      if (texts.length > 0) {
        const body = texts.join('\n\n');
        lines.push('', `**${label}:**\n${opts.capBody ? capText(body, PREVIEW_CAP) : body}`);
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
  model,
  status,
  since,
  slow = false,
  dedupeBySession = false,
  limit = 50,
  offset = 0,
} = {}) {
  const rawQuery = String(query || '').trim();
  const tokens = rawQuery.split(/\s+/).filter(Boolean);
  const hasShortToken = tokens.length === 0 || tokens.some((t) => t.length < 3);
  const hasNonTextPart = Array.isArray(partTypes) && partTypes.some((pt) => pt !== 'text');
  const useSlow = Boolean(slow || hasShortToken || hasNonTextPart);

  const cap = Math.min(500, Math.max(1, Number(limit) || 50));
  const skip = Math.max(0, Number(offset) || 0);
  const fetchCap = dedupeBySession ? Math.min(2000, (cap + skip) * 5) : cap;
  const fetchOffset = dedupeBySession ? 0 : skip;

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
    if (since !== undefined && since > 0) {
      clauses.push('t.ts >= ?');
      args.push(since);
    }
  } else {
    fromClause = `FROM parts p JOIN messages m ON m.id = p.message_id
      JOIN turns t ON t.id = m.turn_id
      JOIN source_sessions ss ON ss.id = t.source_session_id`;
    const cutoff = since !== undefined ? since : (Date.now() - 90 * 86_400_000);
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
          args.push(`%${tok.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
        }
      } else {
        clauses.push("p.text LIKE ? ESCAPE '\\'");
        args.push(`%${rawQuery.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
      }
    }
  }

  if (Array.isArray(roles) && roles.length > 0) {
    clauses.push(`m.role IN (${roles.map(() => '?').join(',')})`);
    args.push(...roles);
  }
  if (tenant !== undefined) {
    clauses.push('ss.tenant = ?');
    args.push(tenant);
  }
  if (model !== undefined) {
    clauses.push('t.model = ?');
    args.push(model);
  }
  if (status !== undefined) {
    clauses.push('t.status = ?');
    args.push(status);
  }

  const sql = `SELECT ss.native_id AS session_id, t.seq AS turn_seq, t.ts AS ts, t.model AS model,
      t.status AS turn_status, m.role AS role, p.type AS part_type, p.text AS text, ss.tenant AS tenant
    ${fromClause}
    WHERE ${clauses.join(' AND ')}
    ORDER BY t.ts DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...args, fetchCap, fetchOffset);

  if (!dedupeBySession) {
    return { mode: useSlow ? 'like' : 'fts_trigram', fallbackReason: useSlow ? (slow ? 'slow' : hasNonTextPart ? 'non_text_part' : 'short_token') : null, rows };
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
  return {
    mode: useSlow ? 'like' : 'fts_trigram',
    fallbackReason: useSlow ? (slow ? 'slow' : hasNonTextPart ? 'non_text_part' : 'short_token') : null,
    rows: deduped.slice(skip),
  };
}

export function searchSessions(db, { query, limit = 10, tenant, slow = false, since, timeZone } = {}) {
  const cap = Math.min(100, Math.max(1, Number(limit) || 10));
  const res = queryParts(db, {
    query,
    roles: ['user', 'assistant'],
    partTypes: ['text'],
    tenant,
    since,
    slow,
    dedupeBySession: true,
    limit: cap,
  });

  const hits = res.rows.map((r) => ({
    session_id: String(r.session_id),
    ts: Number(r.ts ?? 0),
    time: formatTimestamp(Number(r.ts ?? 0), { timeZone, withYear: true }),
    turn_seq: Number(r.turn_seq ?? 0),
    role: String(r.role),
    snippet: extractSnippet(String(r.text ?? ''), query),
    tenant: String(r.tenant ?? 'default'),
  }));
  return {
    query,
    mode: res.mode,
    ...(res.fallbackReason ? { fallback_reason: res.fallbackReason } : {}),
    hits,
  };
}

export function statsSessions(db, { days = 14, tenant, now = Date.now(), timeZone } = {}) {
  const clampedDays = Math.min(90, Math.max(1, Number(days) || 14));
  const since = now - clampedDays * 86_400_000;
  const tenantSql = tenant !== undefined ? ' AND ss.tenant = ?' : '';
  const tenantArgs = tenant !== undefined ? [tenant] : [];
  const from = `FROM turns t JOIN source_sessions ss ON ss.id = t.source_session_id WHERE t.ts >= ?${tenantSql}`;

  const totals = db.prepare(`SELECT COUNT(*) AS turns,
    SUM(CASE WHEN t.status = 'ok' THEN 1 ELSE 0 END) AS ok,
    SUM(CASE WHEN t.status = 'error' THEN 1 ELSE 0 END) AS errors,
    SUM(CASE WHEN t.status = 'incomplete' THEN 1 ELSE 0 END) AS incomplete,
    SUM(COALESCE(t.prompt_tokens,0)) AS prompt_tokens,
    SUM(COALESCE(t.completion_tokens,0)) AS completion_tokens,
    SUM(COALESCE(t.cache_tokens,0)) AS cache_tokens
    ${from}`).get(since, ...tenantArgs) || {};

  const byModel = db.prepare(`SELECT t.model AS model, COUNT(*) AS turns, SUM(COALESCE(t.completion_tokens,0)) AS completion_tokens
    ${from} GROUP BY t.model ORDER BY turns DESC`).all(since, ...tenantArgs);
  const byTenant = db.prepare(`SELECT ss.tenant AS tenant, COUNT(*) AS turns
    ${from} GROUP BY ss.tenant ORDER BY turns DESC`).all(since, ...tenantArgs);

  return { window_days: clampedDays, since: dayInTimeZone(since, { timeZone }), totals, by_model: byModel, by_tenant: byTenant };
}

function parseFlags(argv, valueFlags) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--tools' || a === '--thinking' || a === '--full' || a === '--slow' || a === '--all') {
      flags[a.slice(2)] = true;
    } else if (valueFlags.has(a)) {
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

export async function runSessionCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage:',
      '  fstack session list [--limit 20] [--offset 0] [--tenant x] [--json]',
      '  fstack session show <id> [--turns 10] [--tools] [--thinking] [--full] [--json]',
      '  fstack session search <query> [--limit 10] [--tenant x] [--since YYYY-MM-DD] [--all] [--slow] [--json]',
      '  fstack session stats [--days 14] [--tenant x] [--json]',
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
    flags = parseFlags(argv.slice(1), new Set(['--limit', '--offset', '--tenant', '--turns', '--days', '--since', '--db']));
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
      const sessions = listSessions(db, { tenant: flags.tenant, limit: flags.limit, offset: flags.offset });
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
      } else {
        process.stdout.write(`# Sessions (${sessions.length}${flags.tenant ? ` · ${flags.tenant}` : ''})\n\n`);
        for (const s of sessions) {
          const parts = [`\`${s.id}\``, formatTimestamp(s.last_seen_at ?? 0, { timeZone, withYear: true }), s.tenant, `${s.turn_count}t`];
          if (s.context_tokens !== null) parts.push(`ctx ${humanTokens(s.context_tokens)}`);
          if (s.title) parts.push(s.title);
          process.stdout.write(`- ${parts.join(' · ')}\n`);
        }
      }
      return 0;
    }

    if (sub === 'show') {
      const id = flags._[0];
      if (!id) {
        process.stderr.write('Usage: fstack session show <id> [--turns 10] [--tools] [--thinking] [--full] [--json]\n');
        return 2;
      }
      const data = showSession(db, id, {
        turns: flags.turns,
        tools: Boolean(flags.tools),
        thinking: Boolean(flags.thinking),
        full: Boolean(flags.full),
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
        };
        process.stdout.write(`${JSON.stringify(jsonPayload, null, 2)}\n`);
      } else {
        process.stdout.write(`${renderShowMarkdown(data)}\n`);
      }
      return 0;
    }

    if (sub === 'search') {
      const query = flags._.join(' ').trim();
      if (!query) {
        process.stderr.write('Usage: fstack session search <query> [--limit 10] [--tenant x] [--since YYYY-MM-DD] [--all] [--slow] [--json]\n');
        return 2;
      }
      let sinceMs;
      if (flags.all) {
        sinceMs = 0;
      } else if (flags.since !== undefined) {
        const parsed = Date.parse(flags.since);
        if (Number.isNaN(parsed)) {
          process.stderr.write(`Invalid --since date: ${flags.since}\n`);
          return 2;
        }
        sinceMs = parsed;
      }
      const res = searchSessions(db, {
        query,
        limit: flags.limit,
        tenant: flags.tenant,
        slow: Boolean(flags.slow),
        since: sinceMs,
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
          process.stdout.write(`- \`${h.session_id}\` · Turn ${h.turn_seq} · ${h.time} · **${h.role}**: ${h.snippet}\n`);
        }
      }
      return 0;
    }

    if (sub === 'stats') {
      const res = statsSessions(db, { days: flags.days, tenant: flags.tenant, timeZone });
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
      }
      return 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } finally {
    db.close();
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runSessionCli();
}
