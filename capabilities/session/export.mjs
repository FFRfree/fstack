/**
 * Export a session from sessions.db to Markdown (default) or JSONL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assertCapabilityEnabled, formatTimestamp, isCliMain, loadConfig, resolveTimeZone } from '../core/env.mjs';
import {
  openSessionsReadOnly,
  renderShowMarkdown,
  resolveDbPath,
  showSession,
} from './session.mjs';

export function exportSession(db, id, { jsonl = false, format, tools = false, thinking = false, full = false, timeZone } = {}) {
  const useJsonl = Boolean(jsonl || format === 'jsonl');
  const data = showSession(db, id, { turns: Number.MAX_SAFE_INTEGER, tools, thinking, full, timeZone });
  if (!data) return null;

  if (!useJsonl) {
    const opts = { ...data.opts, capBody: false };
    const md = renderShowMarkdown({ ...data, opts });
    return { format: 'md', content: `${md}\n`, totalTurns: data.total_turns, exportedTurns: data.shown.length };
  }

  const lines = [];
  for (const { turn, messages } of data.shown) {
    const time = formatTimestamp(turn.ts, { timeZone, withYear: true });
    for (const msg of messages) {
      const text = msg.parts.filter((p) => p.type === 'text' || p.type === 'tool_result').map((p) => p.text || '').join('\n');
      const reasoning = msg.parts.filter((p) => p.type === 'reasoning').map((p) => p.text || '').join('\n');
      const toolCalls = msg.parts
        .filter((p) => p.type === 'tool_call')
        .map((p) => ({ id: p.meta?.id, name: p.meta?.name || 'tool', arguments: p.text || '' }));
      const toolName = msg.role === 'tool'
        ? ((msg.tool_call_id && data.toolNames.get(msg.tool_call_id)) || msg.name || 'tool')
        : undefined;
      lines.push(JSON.stringify({
        session_id: id,
        turn: turn.seq,
        ts: turn.ts,
        time,
        role: msg.role,
        ...(toolName ? { tool_name: toolName } : {}),
        ...(text ? { text } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      }));
    }
  }
  return {
    format: 'jsonl',
    content: lines.length > 0 ? `${lines.join('\n')}\n` : '',
    totalTurns: data.total_turns,
    exportedTurns: data.shown.length,
  };
}

export function runExportCli(argv = process.argv.slice(2), deps = {}) {
  const opts = { jsonl: false, tools: false, thinking: false, full: false };
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--jsonl') opts.jsonl = true;
    else if (a === '--md') opts.jsonl = false;
    else if (a === '--tools') opts.tools = true;
    else if (a === '--thinking') opts.thinking = true;
    else if (a === '--full') opts.full = true;
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--db') opts.dbPath = argv[++i];
    else if (a === '-h' || a === '--help') {
      process.stdout.write('Usage: fstack session export <session-id> [--md|--jsonl] [--tools] [--thinking] [--full] [--out file] [--db path]\n');
      return 0;
    } else if (a.startsWith('-')) {
      process.stderr.write(`Unknown flag: ${a}\n`);
      return 2;
    } else {
      pos.push(a);
    }
  }
  const id = pos[0];
  if (!id) {
    process.stderr.write('Usage: fstack session export <session-id> [--md|--jsonl] [--tools] [--thinking] [--full] [--out file]\n');
    return 2;
  }

  const env = deps.env ?? process.env;
  let cfg;
  try {
    cfg = deps.config ?? loadConfig({ homeDir: deps.homeDir, env });
    assertCapabilityEnabled(cfg, 'session', false);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const timeZone = resolveTimeZone({ config: cfg, env });

  const dbPath = resolveDbPath({ dbPath: opts.dbPath ?? deps.dbPath, homeDir: deps.homeDir, config: deps.config, env });
  let db;
  try {
    db = openSessionsReadOnly(dbPath);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  try {
    const res = exportSession(db, id, opts);
    if (!res) {
      process.stderr.write(`Session not found: ${id}\n`);
      return 1;
    }
    if (opts.out) {
      fs.writeFileSync(opts.out, res.content);
      process.stdout.write(`Exported ${res.exportedTurns}/${res.totalTurns} turns (${res.format}) -> ${opts.out}\n`);
    } else {
      process.stdout.write(res.content);
    }
    return 0;
  } finally {
    db.close();
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = runExportCli();
}
