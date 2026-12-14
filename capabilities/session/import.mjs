/**
 * Incremental session importer for DSH (.jsonl / multi-frame .jsonl.zstd) and Antigravity transcripts.
 * Writes into sessions.db using schema v1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { assertCapabilityEnabled, expandHome, isCliMain, loadConfig, userHomeDir } from '../core/env.mjs';
import { openSessionsWritable } from './schema.mjs';
import { resolveDbPath } from './session.mjs';

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/;
const PBTXT_TITLE_RE = /title:\s*"((?:[^"\\]|\\.)*)"/;

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(v) {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function asRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function parseMeta(v) {
  try {
    return asRecord(JSON.parse(typeof v === 'string' ? v : '{}'));
  } catch {
    return {};
  }
}

export function decodeZstdFrames(raw) {
  if (raw.length < 4 || !ZSTD_MAGIC.every((b, i) => raw[i] === b)) {
    throw new Error('Missing zstd magic header');
  }
  const magicPositions = [];
  for (let i = 0; i + 4 <= raw.length; i += 1) {
    if (raw[i] === 0x28 && raw[i + 1] === 0xb5 && raw[i + 2] === 0x2f && raw[i + 3] === 0xfd) {
      magicPositions.push(i);
    }
  }
  const out = [];
  let cursor = 0;
  let candidate = 0;
  while (cursor < raw.length) {
    while (candidate < magicPositions.length && magicPositions[candidate] <= cursor) candidate += 1;
    let decoded = null;
    let nextCursor = -1;
    for (let j = candidate; j < magicPositions.length; j += 1) {
      try {
        decoded = zlib.zstdDecompressSync(raw.subarray(cursor, magicPositions[j]));
        nextCursor = magicPositions[j];
        candidate = j + 1;
        break;
      } catch {
        // Not a frame boundary; try next magic offset
      }
    }
    if (decoded === null) {
      decoded = zlib.zstdDecompressSync(raw.subarray(cursor));
      nextCursor = raw.length;
    }
    out.push(decoded);
    cursor = nextCursor;
  }
  return Buffer.concat(out).toString('utf8');
}

function pickDshGeneration(sessionDir) {
  let best = null;
  let entries;
  try {
    entries = fs.readdirSync(sessionDir);
  } catch {
    return null;
  }
  for (const name of entries) {
    const m = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/.exec(name);
    if (!m) continue;
    const candidate = {
      file: path.join(sessionDir, name),
      version: m[1] === undefined ? 0 : Number(m[1]),
      compressed: m[2] === '.zstd',
    };
    if (!best || candidate.version > best.version) best = candidate;
  }
  return best;
}

function contentToParts(content, textType, { skipToolCalls = false } = {}) {
  const parts = [];
  if (typeof content === 'string') {
    if (content.length > 0) parts.push({ type: textType, text: content });
    return parts;
  }
  if (!Array.isArray(content)) return parts;
  for (const raw of content) {
    const item = asRecord(raw);
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof item.text === 'string' && item.text.length > 0) parts.push({ type: textType, text: item.text });
    } else if (type === 'image' || type === 'image_url') {
      const meta = { ...item };
      delete meta.type;
      parts.push({ type: 'image', text: null, meta });
    } else if (type === 'reasoning' || type === 'thinking') {
      const text = item.text ?? item.thinking;
      if (typeof text === 'string' && text.length > 0) parts.push({ type: 'reasoning', text });
    } else if (skipToolCalls && type === 'tool-call') {
      // Canonical tool_call parts are recorded by DSH `tool/call` events.
      continue;
    } else {
      parts.push({ type: 'other', text: JSON.stringify(item) });
    }
  }
  return parts;
}

export function syncFromDsh(db, { root, rebuild = false, logger = console } = {}) {
  if (!root || !fs.existsSync(root)) {
    throw new Error(`DSH sessions root not found: ${root || '(empty)'}`);
  }
  const startedAt = Date.now();
  const stat = {
    source: 'dsh',
    root,
    sessions_seen: 0,
    sessions_changed: 0,
    sessions_added: 0,
    turns_added: 0,
    messages_added: 0,
    parts_added: 0,
    skipped_sessions: 0,
    failed_sessions: 0,
    elapsed_ms: 0,
  };

  const findSource = db.prepare('SELECT * FROM source_sessions WHERE source_id = ? AND native_id = ?');
  const insertSourceSession = db.prepare(`
    INSERT INTO source_sessions(source_id, native_id, tenant, title, cwd, parent_native_id, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at, meta_json)
    VALUES (?, ?, 'dsh', ?, ?, ?, ?, ?, 0, 'active', ?, ?, '{}')`);
  const updateSourceSession = db.prepare(`
    UPDATE source_sessions SET title = ?, cwd = ?, parent_native_id = ?, ended_at = ?, last_seen_at = ?, model = ?, meta_json = ? WHERE id = ?`);
  const updateSourceSessionCount = db.prepare('UPDATE source_sessions SET turn_count = ? WHERE id = ?');
  const findLink = db.prepare('SELECT conversation_id FROM conversation_links WHERE source_session_id = ?');
  const insertConversation = db.prepare('INSERT INTO conversations(title, started_at, ended_at) VALUES (?, ?, ?)');
  const updateConversation = db.prepare('UPDATE conversations SET title = ?, started_at = ?, ended_at = ? WHERE id = ?');
  const insertLink = db.prepare(`
    INSERT INTO conversation_links(conversation_id, source_session_id, method, confidence, evidence_json)
    VALUES (?, ?, 'native_id', 'exact', '{}') ON CONFLICT DO NOTHING`);
  const findTurnByNative = db.prepare('SELECT id FROM turns WHERE source_session_id = ? AND native_turn_id = ?');
  const nextTurnSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turns WHERE source_session_id = ?');
  const lastKnownModel = db.prepare('SELECT model FROM turns WHERE source_session_id = ? AND model IS NOT NULL ORDER BY seq DESC LIMIT 1');
  const insertTurn = db.prepare(`
    INSERT INTO turns(source_session_id, seq, native_turn_id, ts, model, status, meta_json)
    VALUES (?, ?, ?, ?, ?, 'ok', ?)`);
  const updateTurnMeta = db.prepare('UPDATE turns SET meta_json = ? WHERE id = ?');
  const updateTurnUsage = db.prepare(
    'UPDATE turns SET prompt_tokens = ?, completion_tokens = ?, cache_tokens = ?, cache_write_tokens = ? WHERE id = ?',
  );
  const updateTurnTiming = db.prepare('UPDATE turns SET ms = COALESCE(?, ms), ttft_ms = COALESCE(?, ttft_ms) WHERE id = ?');
  const updateTurnStatus = db.prepare('UPDATE turns SET status = ?, error_kind = ?, meta_json = ? WHERE id = ?');
  const lastTurnForDshTurn = db.prepare('SELECT id, meta_json FROM turns WHERE source_session_id = ? AND native_turn_id LIKE ? ORDER BY seq DESC LIMIT 1');
  const turnMetaOf = db.prepare('SELECT meta_json FROM turns WHERE id = ?');
  const nextMessageSeq = db.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM messages WHERE turn_id = ?');
  const insertMessage = db.prepare(`
    INSERT INTO messages(turn_id, seq, role, tool_call_id, origin, meta_json) VALUES (?, ?, ?, ?, ?, ?)`);
  const findAssistantMsg = db.prepare(`
    SELECT m.id AS id, COALESCE((SELECT MAX(idx) FROM parts WHERE message_id = m.id), -1) AS max_idx
    FROM messages m WHERE m.turn_id = ? AND m.role = 'assistant' ORDER BY m.seq DESC LIMIT 1`);
  const insertPart = db.prepare('INSERT INTO parts(message_id, idx, type, text, blob_hash, meta_json) VALUES (?, ?, ?, ?, NULL, ?)');
  const insertRun = db.prepare('INSERT INTO import_runs(source_id, started_at, finished_at, stats_json) VALUES (?, ?, ?, ?)');

  const ensureTurn = (turn, step, time, sourceSessionId) => {
    const nativeTurnId = `${turn}/${step}`;
    const existing = findTurnByNative.get(sourceSessionId, nativeTurnId);
    if (existing) return Number(existing.id);
    const seqRow = nextTurnSeq.get(sourceSessionId);
    const known = lastKnownModel.get(sourceSessionId);
    const inheritedModel = typeof known?.model === 'string' ? known.model : null;
    const inserted = insertTurn.run(
      sourceSessionId,
      Number(seqRow.seq),
      nativeTurnId,
      time,
      inheritedModel,
      JSON.stringify({ dsh_turn: turn, dsh_step: step, ...(inheritedModel ? { model_inherited: true } : {}) }),
    );
    stat.turns_added += 1;
    return Number(inserted.lastInsertRowid);
  };

  const appendMessage = (turnId, role, toolCallId, origin, parts, dshSeq, extraMeta = null) => {
    const seqRow = nextMessageSeq.get(turnId);
    const msgMeta = extraMeta ? { dsh_seq: dshSeq, ...extraMeta } : { dsh_seq: dshSeq };
    const inserted = insertMessage.run(turnId, Number(seqRow.seq), role, toolCallId, origin, JSON.stringify(msgMeta));
    const messageId = Number(inserted.lastInsertRowid);
    stat.messages_added += 1;
    parts.forEach((p, idx) => {
      insertPart.run(messageId, idx, p.type, p.text, p.meta === undefined ? null : JSON.stringify(p.meta));
      stat.parts_added += 1;
    });
  };

  const appendToolCall = (turnId, callId, name, args, dshSeq) => {
    const assistant = findAssistantMsg.get(turnId);
    if (!assistant) {
      appendMessage(turnId, 'assistant', null, 'response', [{ type: 'tool_call', text: args, meta: { id: callId, name } }], dshSeq);
      return;
    }
    insertPart.run(Number(assistant.id), Number(assistant.max_idx) + 1, 'tool_call', args, JSON.stringify({ id: callId, name }));
    stat.parts_added += 1;
  };

  db.exec('BEGIN');
  try {
    const sourceRow = db.prepare(`
      INSERT INTO sources(kind, root, format_version, last_scan_at, meta_json)
      VALUES ('dsh', ?, 'dsh_v4', ?, '{}')
      ON CONFLICT(kind, root) DO UPDATE SET last_scan_at = excluded.last_scan_at
      RETURNING id`).get(root, startedAt);
    const sourceId = Number(sourceRow.id);
    const knownByGenKey = new Set();
    if (!rebuild) {
      for (const row of db.prepare('SELECT meta_json FROM source_sessions WHERE source_id = ?').all(sourceId)) {
        const k = strOrNull(parseMeta(row.meta_json).gen_key);
        if (k) knownByGenKey.add(k);
      }
    }

    for (const project of fs.readdirSync(root).sort()) {
      const projectDir = path.join(root, project);
      let sessionDirs;
      try {
        if (!fs.statSync(projectDir).isDirectory()) continue;
        sessionDirs = fs.readdirSync(projectDir).sort();
      } catch {
        continue;
      }
      for (const sessionName of sessionDirs) {
        const sessionDir = path.join(projectDir, sessionName);
        const generation = pickDshGeneration(sessionDir);
        if (!generation) continue;
        stat.sessions_seen += 1;

        let fileStat;
        try {
          fileStat = fs.statSync(generation.file);
        } catch {
          stat.failed_sessions += 1;
          continue;
        }
        const genKey = `${generation.file}:${fileStat.size}:${Math.round(fileStat.mtimeMs)}`;
        if (!rebuild && knownByGenKey.has(genKey)) {
          stat.skipped_sessions += 1;
          continue;
        }
        let text;
        try {
          const raw = fs.readFileSync(generation.file);
          text = generation.compressed ? decodeZstdFrames(raw) : raw.toString('utf8');
        } catch (err) {
          logger.warn?.(`[sessions-dsh] decode failed: ${generation.file}: ${err.message}`);
          stat.failed_sessions += 1;
          continue;
        }

        const lines = text.split('\n').filter((l) => l.length > 0);
        if (lines.length === 0) {
          stat.skipped_sessions += 1;
          continue;
        }
        let header;
        try {
          const v = JSON.parse(lines[0]);
          if (v.type !== 'session' || !v.id) throw new Error('invalid header');
          header = {
            id: String(v.id),
            createdAt: Number(v.createdAt) || 0,
            cwd: strOrNull(v.cwd),
            parentSession: strOrNull(v.parentSession),
            isSeeded: v.isSeeded === true,
            agentPreset: strOrNull(v.agentPreset),
            delegationDepth: Number(v.delegationDepth) || 0,
          };
        } catch {
          stat.failed_sessions += 1;
          continue;
        }

        const nativeId = header.id || sessionName;
        const existing = findSource.get(sourceId, nativeId);
        let sourceSessionId;
        let meta;
        if (!existing) {
          const ins = insertSourceSession.run(
            sourceId, nativeId, null, header.cwd, header.parentSession,
            header.createdAt, header.createdAt, header.createdAt, header.createdAt,
          );
          sourceSessionId = Number(ins.lastInsertRowid);
          meta = {};
          stat.sessions_added += 1;
        } else {
          sourceSessionId = Number(existing.id);
          meta = parseMeta(existing.meta_json);
        }

        const changed = rebuild || meta.gen_key !== genKey;
        const generationChanged = changed && (rebuild || (typeof meta.gen_file === 'string' && meta.gen_file !== path.basename(generation.file)));
        if (!changed) {
          stat.skipped_sessions += 1;
          continue;
        }
        stat.sessions_changed += 1;
        if (generationChanged && existing) {
          db.prepare('DELETE FROM turns WHERE source_session_id = ?').run(sourceSessionId);
        }

        let inheritedCut = 0;
        if (header.isSeeded) {
          for (const line of lines) {
            if (!line.includes('"type":"session/end-seed"')) continue;
            try {
              const ev = JSON.parse(line);
              const seq = Number(ev.seq);
              if (Number.isFinite(seq)) inheritedCut = Math.max(inheritedCut, seq + 1);
            } catch {}
          }
        }

        let latestTitle = null;
        for (const line of lines) {
          if (!line.includes('"type":"session/title"')) continue;
          try {
            const ev = JSON.parse(line);
            const data = asRecord(ev.data);
            const seq = Number(ev.seq);
            if (typeof data.title === 'string' && Number.isFinite(seq) && (!latestTitle || seq > latestTitle.seq)) {
              latestTitle = { seq, title: data.title };
            }
          } catch {}
        }

        const baseline = Math.max(inheritedCut - 1, -1);
        const cursor = generationChanged
          ? baseline
          : (typeof meta.event_cursor === 'number' && Number.isFinite(meta.event_cursor) ? meta.event_cursor : baseline);

        let sessionModel = typeof existing?.model === 'string' ? existing.model : null;
        let appliedThrough = cursor;
        let stopped = false;
        let open = null;
        const stepStarts = new Map();

        for (const line of lines.slice(1)) {
          let ev;
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          const seq = Number(ev.seq);
          if (!Number.isFinite(seq)) continue;
          const time = Number(ev.time) || 0;
          const data = asRecord(ev.data);
          const evTurn = numOrNull(data.turn);
          const evStep = numOrNull(data.step);

          if (seq <= appliedThrough) {
            if (ev.type === 'step/start' && evTurn !== null && evStep !== null && time > 0) {
              stepStarts.set(`${evTurn}/${evStep}`, time);
            }
            continue;
          }

          switch (ev.type) {
            case 'step/start': {
              if (evTurn === null || evStep === null) { stopped = true; break; }
              const turnId = ensureTurn(evTurn, evStep, time, sourceSessionId);
              open = { nativeTurnId: `${evTurn}/${evStep}`, turnId };
              if (time > 0) stepStarts.set(open.nativeTurnId, time);
              break;
            }
            case 'request/context': {
              if (!open) { stopped = true; break; }
              const model = strOrNull(data.model);
              if (model) {
                db.prepare('UPDATE turns SET model = ? WHERE id = ?').run(model, open.turnId);
                sessionModel = model;
              }
              const metaRow = turnMetaOf.get(open.turnId);
              const tMeta = parseMeta(metaRow?.meta_json);
              updateTurnMeta.run(JSON.stringify({
                ...tMeta,
                provider: strOrNull(data.provider) ?? tMeta.provider ?? null,
                context_window: numOrNull(data.contextWindow) ?? tMeta.context_window ?? null,
              }), open.turnId);
              break;
            }
            case 'request/header': {
              if (!open) break;
              const config = asRecord(asRecord(data.header).config);
              const model = strOrNull(config.model);
              if (model) {
                db.prepare('UPDATE turns SET model = ? WHERE id = ? AND model IS NULL').run(model, open.turnId);
                sessionModel = sessionModel ?? model;
              }
              break;
            }
            case 'system/message':
            case 'user/message': {
              if (!open) { stopped = true; break; }
              const msg = asRecord(data.message);
              appendMessage(
                open.turnId,
                ev.type === 'system/message' ? 'system' : 'user',
                null,
                'request',
                contentToParts(msg.content ?? data.content, 'text'),
                seq,
              );
              break;
            }
            case 'assistant/message': {
              if (evTurn === null || evStep === null) { stopped = true; break; }
              const nativeTurnId = `${evTurn}/${evStep}`;
              let turnId = open && open.nativeTurnId === nativeTurnId ? open.turnId : null;
              if (turnId === null) {
                turnId = ensureTurn(evTurn, evStep, time, sourceSessionId);
                open = { nativeTurnId, turnId };
              }
              const msg = asRecord(data.message);
              appendMessage(turnId, 'assistant', null, 'response', contentToParts(msg.content, 'text', { skipToolCalls: true }), seq);
              const u = asRecord(data.usage);
              const pTok = numOrNull(u.inputTokens);
              const cTok = numOrNull(u.outputTokens);
              const crTok = numOrNull(u.cacheReadTokens);
              const cwTok = numOrNull(u.cacheWriteTokens);
              if (pTok !== null || cTok !== null || crTok !== null || cwTok !== null) {
                updateTurnUsage.run(pTok, cTok, crTok, cwTok, turnId);
              }
              const startMs = stepStarts.get(nativeTurnId);
              if (startMs && Array.isArray(data.stream)) {
                const firstChunk = data.stream.find((c) => numOrNull(c?.time) !== null);
                if (firstChunk && Number(firstChunk.time) >= startMs) {
                  updateTurnTiming.run(null, Number(firstChunk.time) - startMs, turnId);
                }
              }
              break;
            }
            case 'tool/call': {
              if (evTurn === null || evStep === null) { stopped = true; break; }
              const turnId = ensureTurn(evTurn, evStep, time, sourceSessionId);
              appendToolCall(
                turnId,
                strOrNull(data.callId) ?? '',
                strOrNull(data.name) ?? 'tool',
                typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? ''),
                seq,
              );
              break;
            }
            case 'tool/result': {
              if (!open && (evTurn === null || evStep === null)) { stopped = true; break; }
              const turnId = (evTurn !== null && evStep !== null)
                ? ensureTurn(evTurn, evStep, time, sourceSessionId)
                : open.turnId;
              const msg = asRecord(data.message);
              const callId = strOrNull(msg.toolCallId) ?? strOrNull(asRecord(msg.source).callId);
              const errObj = asRecord(data.error);
              const errText = strOrNull(errObj.message) ?? strOrNull(errObj.code) ?? strOrNull(errObj.name)
                ?? (typeof data.error === 'string' && data.error ? data.error : null);
              const isError = msg.isError === true || Boolean(errText);
              const partMeta = isError ? { isError: true, ...(errText ? { error: errText } : {}) } : undefined;
              const parts = contentToParts(msg.content, 'tool_result').map((p) => (
                partMeta && p.type === 'tool_result' ? { ...p, meta: { ...(p.meta || {}), ...partMeta } } : p
              ));
              if (parts.length === 0 && partMeta) {
                parts.push({ type: 'tool_result', text: errText || '', meta: partMeta });
              }
              appendMessage(turnId, 'tool', callId, 'request', parts, seq, partMeta ?? null);
              break;
            }
            case 'step/end': {
              if (evTurn === null || evStep === null) break;
              const key = `${evTurn}/${evStep}`;
              const startMs = stepStarts.get(key);
              if (startMs && time >= startMs) {
                const row = findTurnByNative.get(sourceSessionId, key);
                if (row) updateTurnTiming.run(time - startMs, null, Number(row.id));
              }
              break;
            }
            case 'turn/end': {
              if (evTurn === null) break;
              const reason = asRecord(data.reason);
              const kind = strOrNull(reason.kind);
              if (kind && kind !== 'completed') {
                const turnRow = (open && open.nativeTurnId.startsWith(`${evTurn}/`))
                  ? { id: open.turnId, meta_json: turnMetaOf.get(open.turnId)?.meta_json }
                  : lastTurnForDshTurn.get(sourceSessionId, `${evTurn}/%`);
                if (turnRow) {
                  const errObj = asRecord(reason.error);
                  const errKind = strOrNull(errObj.code) ?? strOrNull(errObj.name) ?? kind;
                  const errMsg = strOrNull(errObj.message);
                  const tMeta = parseMeta(turnRow.meta_json);
                  if (errMsg) tMeta.error = errMsg;
                  updateTurnStatus.run(kind === 'error' ? 'error' : kind, errKind, JSON.stringify(tMeta), Number(turnRow.id));
                }
              }
              break;
            }
            default:
              break;
          }
          if (stopped) break;
          appliedThrough = seq;
        }

        let endedAt = header.createdAt;
        let lastLineSeq = -1;
        if (lines.length > 1) {
          try {
            const last = JSON.parse(lines[lines.length - 1]);
            endedAt = Number(last.time) || header.createdAt;
            const s = Number(last.seq);
            if (Number.isFinite(s)) lastLineSeq = s;
          } catch {}
        }

        const title = latestTitle?.title ?? strOrNull(existing?.title);
        const link = findLink.get(sourceSessionId);
        if (!link?.conversation_id) {
          const conv = insertConversation.run(title, header.createdAt, endedAt);
          insertLink.run(Number(conv.lastInsertRowid), sourceSessionId);
        } else {
          updateConversation.run(title, header.createdAt, endedAt, Number(link.conversation_id));
        }

        const turnCount = Number(db.prepare('SELECT COUNT(*) AS n FROM turns WHERE source_session_id = ?').get(sourceSessionId).n);
        const replayComplete = appliedThrough >= lastLineSeq;
        const nextMeta = {
          ...meta,
          event_cursor: appliedThrough,
          ...(replayComplete ? { gen_key: genKey, gen_file: path.basename(generation.file) } : {}),
          inherited_cut: inheritedCut > 0 ? inheritedCut : undefined,
          agent_preset: header.agentPreset ?? undefined,
          delegation_depth: header.delegationDepth,
        };
        updateSourceSession.run(title, header.cwd, header.parentSession, endedAt, endedAt, sessionModel, JSON.stringify(nextMeta), sourceSessionId);
        updateSourceSessionCount.run(turnCount, sourceSessionId);
      }
    }

    const finishedAt = Date.now();
    stat.elapsed_ms = finishedAt - startedAt;
    insertRun.run(sourceId, startedAt, finishedAt, JSON.stringify(stat));
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  stat.elapsed_ms = Date.now() - startedAt;
  return stat;
}

export function extractUserText(raw) {
  const m = USER_REQUEST_RE.exec(raw);
  return m ? m[1].trim() : raw;
}

function extractSystemTitle(raw, agentName = null) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const tagMatch = /<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(raw);
  let body = (tagMatch ? tagMatch[1] : raw).trim();
  const contentIdx = body.indexOf('content=');
  if (contentIdx >= 0) body = body.slice(contentIdx + 'content='.length).trim();
  const stripped = body.replace(/^Read\s+\S+(?:\s+and\s+\S+)*\s+before anything else\.?\s*/i, '').trim();
  const clean = (stripped || body).replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const prefix = agentName ? `[${agentName}] ` : '';
  return `${prefix}${clean}`.slice(0, 56);
}

function parseWorkspaceCwd(rawUris) {
  if (typeof rawUris !== 'string' || !rawUris.trim()) return null;
  try {
    const list = JSON.parse(rawUris);
    if (!Array.isArray(list)) return null;
    for (const entry of list) {
      if (typeof entry !== 'string' || !entry) continue;
      if (entry.startsWith('file://')) {
        try { return fileURLToPath(entry); } catch { return entry.replace(/^file:\/\//, ''); }
      }
      return entry;
    }
  } catch {}
  return null;
}

function readAntigravitySummaries(root) {
  const result = new Map();
  const dbPath = path.join(root, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return result;
  let db = null;
  try {
    try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch { db = new DatabaseSync(dbPath); }
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    if (tables.has('conversation_summaries')) {
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name));
      const agentSel = cols.has('agent_name') ? ', agent_name' : ', NULL AS agent_name';
      for (const r of db.prepare(`SELECT conversation_id, title, workspace_uris, parent_conversation_id${agentSel} FROM conversation_summaries`).all()) {
        const id = strOrNull(r.conversation_id);
        if (!id) continue;
        result.set(id, {
          title: strOrNull(r.title),
          cwd: parseWorkspaceCwd(r.workspace_uris),
          parentNativeId: strOrNull(r.parent_conversation_id),
          agentName: strOrNull(r.agent_name),
        });
      }
    }
    if (tables.has('conversation_parents')) {
      for (const r of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()) {
        const id = strOrNull(r.conversation_id);
        const parentId = strOrNull(r.parent_id);
        if (!id || !parentId) continue;
        const existing = result.get(id);
        if (existing) {
          if (!existing.parentNativeId) existing.parentNativeId = parentId;
        } else {
          result.set(id, { title: null, cwd: null, parentNativeId: parentId });
        }
      }
    }
  } catch {
    return new Map();
  } finally {
    try { db?.close(); } catch {}
  }
  return result;
}

function readAnnotationTitle(root, id) {
  const pbtxtPath = path.join(root, 'annotations', `${id}.pbtxt`);
  try {
    if (!fs.existsSync(pbtxtPath)) return null;
    const m = PBTXT_TITLE_RE.exec(fs.readFileSync(pbtxtPath, 'utf8'));
    return m ? strOrNull(JSON.parse(`"${m[1]}"`)) : null;
  } catch {
    return null;
  }
}

export function syncFromAntigravity(db, { root, rebuild = false, logger = console } = {}) {
  const brainDir = root ? path.join(root, 'brain') : '';
  if (!root || !fs.existsSync(brainDir)) {
    throw new Error(`Antigravity root/brain directory not found: ${root || '(empty)'}`);
  }
  const startedAt = Date.now();
  const stat = {
    source: 'antigravity',
    root,
    sessions_seen: 0,
    sessions_changed: 0,
    sessions_added: 0,
    turns_added: 0,
    messages_added: 0,
    parts_added: 0,
    skipped_sessions: 0,
    failed_sessions: 0,
    elapsed_ms: 0,
  };

  const summaries = readAntigravitySummaries(root);
  const findSource = db.prepare('SELECT * FROM source_sessions WHERE source_id = ? AND native_id = ?');
  const insertSourceSession = db.prepare(`
    INSERT INTO source_sessions(source_id, native_id, tenant, title, cwd, parent_native_id, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at, meta_json)
    VALUES (?, ?, 'antigravity', ?, ?, ?, ?, ?, 0, 'active', ?, ?, '{}')`);
  const updateSourceSession = db.prepare(`
    UPDATE source_sessions SET title = ?, cwd = ?, parent_native_id = ?, started_at = ?, ended_at = ?, last_seen_at = ?, model = ?, meta_json = ? WHERE id = ?`);
  const updateSourceSessionMetaOnly = db.prepare('UPDATE source_sessions SET title = ?, cwd = ?, parent_native_id = ? WHERE id = ?');
  const updateSourceSessionCount = db.prepare('UPDATE source_sessions SET turn_count = ? WHERE id = ?');
  const findLink = db.prepare('SELECT conversation_id FROM conversation_links WHERE source_session_id = ?');
  const insertConversation = db.prepare('INSERT INTO conversations(title, started_at, ended_at) VALUES (?, ?, ?)');
  const updateConversation = db.prepare('UPDATE conversations SET title = ?, started_at = ?, ended_at = ? WHERE id = ?');
  const updateConversationTitle = db.prepare('UPDATE conversations SET title = ? WHERE id = ?');
  const insertLink = db.prepare(`
    INSERT INTO conversation_links(conversation_id, source_session_id, method, confidence, evidence_json)
    VALUES (?, ?, 'native_id', 'exact', '{}') ON CONFLICT DO NOTHING`);
  const findTurnByNative = db.prepare('SELECT id FROM turns WHERE source_session_id = ? AND native_turn_id = ?');
  const nextTurnSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM turns WHERE source_session_id = ?');
  const insertTurn = db.prepare(`
    INSERT INTO turns(source_session_id, seq, native_turn_id, ts, model, status, error_kind, prompt_tokens, completion_tokens, cache_tokens, meta_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const nextMessageSeq = db.prepare('SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM messages WHERE turn_id = ?');
  const insertMessage = db.prepare(`
    INSERT INTO messages(turn_id, seq, role, name, tool_call_id, origin, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertPart = db.prepare('INSERT INTO parts(message_id, idx, type, text, blob_hash, meta_json) VALUES (?, ?, ?, ?, NULL, ?)');
  const insertRun = db.prepare('INSERT INTO import_runs(source_id, started_at, finished_at, stats_json) VALUES (?, ?, ?, ?)');

  const appendMessage = (turnId, msg) => {
    const seqRow = nextMessageSeq.get(turnId);
    const ins = insertMessage.run(turnId, Number(seqRow.seq), msg.role, msg.name, msg.toolCallId, msg.origin, JSON.stringify({ agy_step: msg.stepIndex }));
    const messageId = Number(ins.lastInsertRowid);
    stat.messages_added += 1;
    msg.parts.forEach((p, idx) => {
      insertPart.run(messageId, idx, p.type, p.text, p.meta === undefined ? null : JSON.stringify(p.meta));
      stat.parts_added += 1;
    });
  };

  const toolCallsFromRow = (raw, stepIndex) => {
    if (!Array.isArray(raw)) return [];
    return raw.map((item, idx) => {
      const tc = asRecord(item);
      return {
        id: strOrNull(tc.id) ?? `agy-${stepIndex}-${idx}`,
        name: strOrNull(tc.name) ?? 'tool',
        args: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {}),
      };
    });
  };

  db.exec('BEGIN');
  try {
    const sourceRow = db.prepare(`
      INSERT INTO sources(kind, root, format_version, last_scan_at, meta_json)
      VALUES ('antigravity', ?, 'agy_transcript_v1', ?, '{}')
      ON CONFLICT(kind, root) DO UPDATE SET last_scan_at = excluded.last_scan_at
      RETURNING id`).get(root, startedAt);
    const sourceId = Number(sourceRow.id);

    for (const nativeId of fs.readdirSync(brainDir).sort()) {
      if (nativeId.startsWith('.')) continue;
      const sessionDir = path.join(brainDir, nativeId);
      try { if (!fs.statSync(sessionDir).isDirectory()) continue; } catch { continue; }
      const logsDir = path.join(sessionDir, '.system_generated', 'logs');
      const logFile = ['transcript_full.jsonl', 'transcript.jsonl']
        .map((n) => path.join(logsDir, n))
        .find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
      if (!logFile) continue;
      stat.sessions_seen += 1;

      let fileStat;
      let rawText;
      try {
        fileStat = fs.statSync(logFile);
        rawText = fs.readFileSync(logFile, 'utf8');
      } catch (err) {
        logger.warn?.(`[sessions-agy] read failed: ${logFile}: ${err.message}`);
        stat.failed_sessions += 1;
        continue;
      }

      const genKey = `${logFile}:${fileStat.size}:${Math.round(fileStat.mtimeMs)}`;
      const summary = summaries.get(nativeId);
      const pbtxtTitle = readAnnotationTitle(root, nativeId);
      const existing = findSource.get(sourceId, nativeId);
      const meta = existing ? parseMeta(existing.meta_json) : {};
      const prevFile = strOrNull(meta.gen_file);
      const currentFile = path.basename(logFile);
      const generationChanged = rebuild || (prevFile !== null && prevFile !== currentFile);
      const changed = rebuild || generationChanged || meta.gen_key !== genKey;

      if (!changed && existing) {
        const nextTitle = summary?.title ?? pbtxtTitle ?? strOrNull(existing.title);
        const nextCwd = summary?.cwd ?? strOrNull(existing.cwd);
        const nextParent = summary?.parentNativeId ?? strOrNull(existing.parent_native_id);
        if (nextTitle !== strOrNull(existing.title) || nextCwd !== strOrNull(existing.cwd) || nextParent !== strOrNull(existing.parent_native_id)) {
          const sourceSessionId = Number(existing.id);
          updateSourceSessionMetaOnly.run(nextTitle, nextCwd, nextParent, sourceSessionId);
          const link = findLink.get(sourceSessionId);
          if (link?.conversation_id) updateConversationTitle.run(nextTitle, Number(link.conversation_id));
          stat.sessions_changed += 1;
        } else {
          stat.skipped_sessions += 1;
        }
        continue;
      }

      const events = [];
      for (const line of rawText.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed);
        } catch {}
      }
      if (events.length === 0) {
        stat.skipped_sessions += 1;
        continue;
      }

      const fallbackTs = Math.round(fileStat.mtimeMs);
      const firstTs = (events[0]?.created_at ? Date.parse(events[0].created_at) : NaN) || fallbackTs;
      const lastTs = (events[events.length - 1]?.created_at ? Date.parse(events[events.length - 1].created_at) : NaN) || firstTs;
      const lastLineStepIndex = numOrNull(events[events.length - 1]?.step_index) ?? -1;

      let sourceSessionId;
      if (!existing) {
        const ins = insertSourceSession.run(
          sourceId, nativeId, summary?.title ?? pbtxtTitle ?? null,
          summary?.cwd ?? null, summary?.parentNativeId ?? null, firstTs, lastTs, firstTs, lastTs,
        );
        sourceSessionId = Number(ins.lastInsertRowid);
        stat.sessions_added += 1;
      } else {
        sourceSessionId = Number(existing.id);
      }

      stat.sessions_changed += 1;
      if (generationChanged && existing) {
        db.prepare('DELETE FROM turns WHERE source_session_id = ?').run(sourceSessionId);
      }

      const cursor = generationChanged
        ? -1
        : (typeof meta.step_cursor === 'number' && Number.isFinite(meta.step_cursor) ? meta.step_cursor : -1);

      let sessionModel = generationChanged ? null : strOrNull(existing?.model);
      let firstUserText = null;
      let firstSystemText = null;
      let prevToolCalls = [];
      let genericOffset = 0;
      let pending = [];
      let appliedThrough = cursor;
      let stopped = false;
      const lastTurnRow = generationChanged
        ? null
        : db.prepare('SELECT id FROM turns WHERE source_session_id = ? ORDER BY seq DESC LIMIT 1').get(sourceSessionId);
      let lastTurnId = lastTurnRow ? Number(lastTurnRow.id) : null;

      for (const ev of events) {
        const stepIndex = numOrNull(ev.step_index);
        if (stepIndex === null) continue;
        const type = strOrNull(ev.type) ?? '';

        if (stepIndex <= cursor) {
          if (type === 'USER_INPUT' && firstUserText === null && typeof ev.content === 'string') {
            firstUserText = extractUserText(ev.content);
          } else if (type === 'SYSTEM_MESSAGE' && firstSystemText === null && typeof ev.content === 'string') {
            firstSystemText = ev.content;
          } else if (type === 'PLANNER_RESPONSE') {
            prevToolCalls = toolCallsFromRow(ev.tool_calls, stepIndex);
            genericOffset = 0;
            const km = strOrNull(ev.model);
            if (km) sessionModel = km;
          }
          continue;
        }

        if (type === 'USER_INPUT') {
          const clean = extractUserText(typeof ev.content === 'string' ? ev.content : '');
          if (firstUserText === null && clean.length > 0) firstUserText = clean;
          pending.push({
            role: 'user', name: null, toolCallId: null, origin: 'request', stepIndex,
            parts: clean.length > 0 ? [{ type: 'text', text: clean }] : [],
          });
        } else if (type === 'SYSTEM_MESSAGE') {
          const text = typeof ev.content === 'string' ? ev.content : '';
          if (firstSystemText === null && text.length > 0) firstSystemText = text;
          pending.push({
            role: 'system', name: null, toolCallId: null, origin: 'request', stepIndex,
            parts: text.length > 0 ? [{ type: 'text', text }] : [],
          });
        } else if (type === 'ERROR_MESSAGE') {
          const errText = (typeof ev.error === 'string' && ev.error) ? ev.error : (typeof ev.content === 'string' ? ev.content : '');
          pending.push({
            role: 'system', name: null, toolCallId: null, origin: 'response', stepIndex, isError: true,
            parts: errText.length > 0 ? [{ type: 'text', text: `[error] ${errText}` }] : [],
          });
        } else if (type === 'GENERIC') {
          const matched = genericOffset < prevToolCalls.length ? prevToolCalls[genericOffset] : undefined;
          genericOffset += 1;
          const text = (typeof ev.content === 'string' && ev.content) ? ev.content : (typeof ev.error === 'string' ? ev.error : '');
          const partMeta = { agy_step: stepIndex };
          if (typeof ev.status === 'string') partMeta.agy_status = ev.status;
          if (typeof ev.error === 'string' && ev.error) partMeta.error = ev.error;
          if (matched) { partMeta.id = matched.id; partMeta.name = matched.name; }
          pending.push({
            role: 'tool', name: matched?.name ?? null, toolCallId: matched?.id ?? null, origin: 'request', stepIndex,
            parts: [{ type: 'tool_result', text, meta: partMeta }],
          });
        } else if (type === 'PLANNER_RESPONSE') {
          if (ev.status === 'RUNNING') {
            stopped = true;
            break;
          }
          const nextToolCalls = toolCallsFromRow(ev.tool_calls, stepIndex);
          const model = strOrNull(ev.model) ?? sessionModel;
          if (model) sessionModel = model;
          const nativeTurnId = `step/${stepIndex}`;
          const existingTurn = findTurnByNative.get(sourceSessionId, nativeTurnId);
          if (!existingTurn) {
            const seqRow = nextTurnSeq.get(sourceSessionId);
            const ts = (ev.created_at ? Date.parse(ev.created_at) : NaN) || lastTs;
            const isErr = ev.status === 'ERROR';
            const turnMeta = { agy_step: stepIndex };
            if (typeof ev.error === 'string' && ev.error) turnMeta.error = ev.error;
            const ins = insertTurn.run(
              sourceSessionId, Number(seqRow.seq), nativeTurnId, ts, model,
              isErr ? 'error' : 'ok',
              isErr ? (typeof ev.error === 'string' && ev.error ? 'planner_error' : 'error') : null,
              numOrNull(ev.input_tokens), numOrNull(ev.output_tokens), numOrNull(ev.cache_read_tokens),
              JSON.stringify(turnMeta),
            );
            const turnId = Number(ins.lastInsertRowid);
            lastTurnId = turnId;
            stat.turns_added += 1;
            for (const reqMsg of pending) appendMessage(turnId, reqMsg);
            const assistantParts = [];
            if (typeof ev.thinking === 'string' && ev.thinking) assistantParts.push({ type: 'reasoning', text: ev.thinking });
            if (typeof ev.content === 'string' && ev.content) assistantParts.push({ type: 'text', text: ev.content });
            for (const tc of nextToolCalls) assistantParts.push({ type: 'tool_call', text: tc.args, meta: { id: tc.id, name: tc.name } });
            if (assistantParts.length === 0 && typeof ev.error === 'string' && ev.error) {
              assistantParts.push({ type: 'text', text: ev.error });
            }
            appendMessage(turnId, { role: 'assistant', name: null, toolCallId: null, origin: 'response', stepIndex, parts: assistantParts });
          } else {
            lastTurnId = Number(existingTurn.id);
          }
          pending = [];
          prevToolCalls = nextToolCalls;
          genericOffset = 0;
          appliedThrough = stepIndex;
        }
        if (stopped) break;
      }

      const tailEv = events[events.length - 1];
      const isTerminalTail = Boolean(
        tailEv
        && ((tailEv.type === 'GENERIC' && tailEv.status === 'CANCELED')
          || tailEv.type === 'ERROR_MESSAGE'
          || tailEv.type === 'CHECKPOINT'),
      );
      const isIdle = (Date.now() - fileStat.mtimeMs) >= 60_000;
      if (!stopped && lastLineStepIndex > appliedThrough && (isTerminalTail || isIdle)) {
        // Attach trailing tool results to the preceding PLANNER_RESPONSE turn that invoked them.
        while (pending.length > 0 && pending[0].role === 'tool' && lastTurnId !== null) {
          appendMessage(lastTurnId, pending.shift());
        }
        if (pending.length > 0) {
          const tailStep = numOrNull(tailEv?.step_index) ?? lastLineStepIndex;
          const nativeTurnId = `step/${tailStep}`;
          if (!findTurnByNative.get(sourceSessionId, nativeTurnId)) {
            const seqRow = nextTurnSeq.get(sourceSessionId);
            const hasErr = pending.some((m) => m.isError);
            const ins = insertTurn.run(
              sourceSessionId, Number(seqRow.seq), nativeTurnId, lastTs, sessionModel,
              hasErr ? 'error' : 'ok', hasErr ? 'error_message' : null,
              null, null, null,
              JSON.stringify({ agy_step: tailStep, trailing: true }),
            );
            const turnId = Number(ins.lastInsertRowid);
            stat.turns_added += 1;
            for (const reqMsg of pending) appendMessage(turnId, reqMsg);
          }
          pending = [];
        }
        appliedThrough = lastLineStepIndex;
      }

      const fallbackUserTitle = firstUserText ? firstUserText.replace(/\s+/g, ' ').trim().slice(0, 48) : null;
      const fallbackSysTitle = !fallbackUserTitle && firstSystemText
        ? extractSystemTitle(firstSystemText, summary?.agentName)
        : null;
      const title = summary?.title ?? pbtxtTitle ?? fallbackUserTitle ?? fallbackSysTitle ?? strOrNull(existing?.title);
      const cwd = summary?.cwd ?? strOrNull(existing?.cwd);
      const parent = summary?.parentNativeId ?? strOrNull(existing?.parent_native_id);
      const started = (!existing || generationChanged) ? firstTs : (numOrNull(existing.started_at) ?? firstTs);

      const link = findLink.get(sourceSessionId);
      if (!link?.conversation_id) {
        const conv = insertConversation.run(title, started, lastTs);
        insertLink.run(Number(conv.lastInsertRowid), sourceSessionId);
      } else {
        updateConversation.run(title, started, lastTs, Number(link.conversation_id));
      }

      const turnCount = Number(db.prepare('SELECT COUNT(*) AS n FROM turns WHERE source_session_id = ?').get(sourceSessionId).n);
      const replayComplete = !stopped && lastLineStepIndex >= 0 && appliedThrough >= lastLineStepIndex;
      const nextMeta = { ...meta, step_cursor: appliedThrough, gen_file: currentFile };
      if (replayComplete) nextMeta.gen_key = genKey;
      else delete nextMeta.gen_key;

      updateSourceSession.run(title, cwd, parent, started, lastTs, lastTs, sessionModel, JSON.stringify(nextMeta), sourceSessionId);
      updateSourceSessionCount.run(turnCount, sourceSessionId);
    }

    const finishedAt = Date.now();
    stat.elapsed_ms = finishedAt - startedAt;
    insertRun.run(sourceId, startedAt, finishedAt, JSON.stringify(stat));
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  stat.elapsed_ms = Date.now() - startedAt;
  return stat;
}

export function runImport({
  sources,
  dshRoot,
  antigravityRoot,
  dbPath,
  rebuild = false,
  timer = false,
  homeDir,
  env = process.env,
} = {}) {
  const cfg = loadConfig({ homeDir, env });
  assertCapabilityEnabled(cfg, 'session', false);
  const syncCfg = cfg.session?.sync || {};
  const resolvedDb = resolveDbPath({ dbPath, homeDir, config: cfg, env });
  const explicitSources = Array.isArray(sources) && sources.length > 0;
  const resolvedSources = explicitSources
    ? sources
    : (Array.isArray(syncCfg.sources) ? syncCfg.sources : []);

  const intervalMin = Number(syncCfg.interval_minutes ?? 5);
  const stateFile = path.join(path.dirname(resolvedDb), 'sessions-sync-state.json');
  if (timer && !rebuild && intervalMin > 0) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const dueAt = Number(state.last_run_at || 0) + intervalMin * 60_000 - 5_000;
      if (Date.now() < dueAt) {
        return { ok: true, skipped: 'interval', next_due_at: dueAt, sources: resolvedSources, sessions_db: resolvedDb, results: [] };
      }
    } catch {}
  }

  const home = userHomeDir(env);
  const dshRaw = dshRoot || env.FSTACK_DSH_ROOT || syncCfg.dsh_root || '';
  const resolvedDshRoot = dshRaw ? expandHome(dshRaw, env) : '';
  const resolvedAgyRoot = expandHome(antigravityRoot || env.FSTACK_ANTIGRAVITY_ROOT || syncCfg.antigravity_root || path.join(home, '.gemini', 'antigravity-cli'), env);

  const db = openSessionsWritable(resolvedDb);
  const results = [];
  try {
    for (const src of resolvedSources) {
      if (src === 'dsh') {
        if (!explicitSources && (!resolvedDshRoot || !fs.existsSync(resolvedDshRoot))) {
          results.push({ source: 'dsh', skipped: true, reason: 'root not configured or missing' });
          continue;
        }
        results.push(syncFromDsh(db, { root: resolvedDshRoot, rebuild }));
      } else if (src === 'antigravity') {
        if (!explicitSources && (!resolvedAgyRoot || !fs.existsSync(path.join(resolvedAgyRoot, 'brain')))) {
          results.push({ source: 'antigravity', skipped: true, reason: 'root not found' });
          continue;
        }
        results.push(syncFromAntigravity(db, { root: resolvedAgyRoot, rebuild }));
      } else {
        throw new Error(`Unsupported session import source: ${src} (expected dsh | antigravity)`);
      }
    }
    if (timer) {
      try {
        fs.writeFileSync(stateFile, `${JSON.stringify({ last_run_at: Date.now() }, null, 2)}\n`);
      } catch {}
    }
    return { ok: true, sources: resolvedSources, mode: rebuild ? 'rebuild' : 'incremental', sessions_db: resolvedDb, results };
  } finally {
    db.close();
  }
}

export function runImportCli(argv = process.argv.slice(2), deps = {}) {
  const opts = { sources: [], rebuild: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--rebuild') opts.rebuild = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--from') opts.sources.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--dsh-root') opts.dshRoot = argv[++i];
    else if (a === '--antigravity-root') opts.antigravityRoot = argv[++i];
    else if (a === '--db') opts.dbPath = argv[++i];
    else if (a === '-h' || a === '--help') {
      process.stdout.write('Usage: fstack session import [--from dsh|antigravity] [--dsh-root dir] [--antigravity-root dir] [--db path] [--rebuild] [--json]\n');
      return 0;
    } else {
      process.stderr.write(`Unknown flag: ${a}\n`);
      return 2;
    }
  }

  try {
    const env = deps.env ?? process.env;
    const res = runImport({
      ...opts,
      timer: env.FSTACK_SESSION_SYNC_TIMER === '1',
      homeDir: deps.homeDir,
      env,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (res.skipped) {
      process.stdout.write(`Skipped (${res.skipped}); next due at ${new Date(res.next_due_at).toISOString()}\n`);
      return 0;
    }
    for (const r of res.results) {
      process.stdout.write(`[${r.source}] ${r.sessions_changed}/${r.sessions_seen} changed (+${r.sessions_added} sessions, +${r.turns_added} turns, +${r.messages_added} msgs, ${r.elapsed_ms}ms)\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = runImportCli();
}
