/**
 * Budgeted transcript views & message preprocessing for fstack sessions.
 * Inspired by OMP's transcript-view + message-preproc:
 * - Cleans ANSI, fenced code blocks, paired XML envelopes, and long hex hashes
 * - Middle-truncates (2/3 head + 1/3 tail) so conclusions/errors at the tail survive
 * - Groups consecutive lookup tool calls into shared-prefix path trees
 * - Walks an auto detail ladder within a character budget, then drops from the middle outward
 */
import { formatTimestamp } from '../core/env.mjs';

export const TRANSCRIPT_KINDS = Object.freeze(['user', 'assistant', 'thinking', 'call', 'result']);
export const TRANSCRIPT_LEVELS = Object.freeze(['auto', 'omit', 'brief', 'normal', 'full']);

const AUTO_LADDER = [
  { user: 'full', assistant: 'full', thinking: 'full', call: 'full', result: 'full' },
  { user: 'normal', assistant: 'normal', thinking: 'normal', call: 'normal', result: 'brief' },
  { user: 'normal', assistant: 'normal', thinking: 'brief', call: 'normal', result: 'omit' },
  { user: 'normal', assistant: 'brief', thinking: 'brief', call: 'brief', result: 'omit' },
  { user: 'brief', assistant: 'brief', thinking: 'omit', call: 'brief', result: 'omit' },
];

const BRIEF_CHARS = 200;
const NORMAL_CHARS = 1000;
const LOOKUP_TERM_CHARS = 60;
const PRIMARY_ARG_MAX = 120;
const PROMPT_KEEP_BIAS = 0.25;
const MIN_STRIPPED_CHARS = 12;
const RAW_SCAN_EDGE_CHARS = 262_144;
const CLEAN_WINDOW_EDGE_CHARS = 16_384;

const ANSI_RE = /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]/g;
const FENCED_CODE_BLOCK_RE = /```+[\s\S]*?(?:```+|$)/g;
const XML_BLOCK_RE = /<([a-zA-Z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g;
const LONG_HEX_RUN_RE = /\b[0-9a-fA-F]{12,}\b/g;
const PATH_SELECTORS_RE = /(?::(?:raw|[-+\d,]+))+$/;

const PRIMARY_ARG_KEYS = [
  'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'SearchPath', 'DirectoryPath',
  'command', 'cmd', 'CommandLine', 'pattern', 'Query', 'url', 'Url', 'query', 'prompt',
  'assignment', 'note', 'message', 'op',
];

const LOOKUPS = new Map([
  ['read', { keys: ['path', 'file_path', 'filePath'], paths: true }],
  ['read_file', { keys: ['path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile'], paths: true }],
  ['view_file', { keys: ['AbsolutePath', 'path'], paths: true }],
  ['glob', { keys: ['path', 'pattern'], paths: true }],
  ['list_dir', { keys: ['DirectoryPath', 'path'], paths: true }],
  ['grep', { keys: ['pattern', 'Query'], paths: false }],
  ['grep_search', { keys: ['Query', 'pattern'], paths: false }],
  ['find', { keys: ['query', 'Pattern', 'pattern'], paths: false }],
  ['find_by_name', { keys: ['Pattern', 'pattern', 'SearchDirectory'], paths: false }],
  ['web_search', { keys: ['query'], paths: false }],
  ['web_fetch', { keys: ['url'], paths: false }],
]);

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeSliceStart(text, idx) {
  return idx > 0 && idx < text.length && isLowSurrogate(text.charCodeAt(idx)) ? idx - 1 : idx;
}

function safeSliceEnd(text, idx) {
  return idx > 0 && idx < text.length && isLowSurrogate(text.charCodeAt(idx)) ? idx + 1 : idx;
}

function windowEdges(text, edgeChars) {
  if (text.length <= edgeChars * 2) return text;
  const headEnd = safeSliceEnd(text, edgeChars);
  const tailStart = safeSliceStart(text, text.length - edgeChars);
  return `${text.slice(0, headEnd)}\n…\n${text.slice(tailStart)}`;
}

function collapseWhitespace(text) {
  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function countLines(block) {
  let n = 0;
  for (let i = 0; i < block.length; i += 1) {
    if (block.charCodeAt(i) === 10) n += 1;
  }
  return Math.max(1, n - 1);
}

/**
 * Clean high-noise blocks (ANSI escapes, fenced code blocks, paired XML envelopes, long hashes)
 * while preserving readable placeholders.
 */
export function cleanMessageText(text, { placeholders = true } = {}) {
  const raw = stripAnsi(windowEdges(String(text ?? ''), RAW_SCAN_EDGE_CHARS));
  const codeStripped = collapseWhitespace(
    raw.replace(FENCED_CODE_BLOCK_RE, (block) => (placeholders ? `[code, ${countLines(block)} lines]` : ' ')),
  );
  const base = codeStripped.length >= MIN_STRIPPED_CHARS ? codeStripped : raw;
  const windowed = windowEdges(base, CLEAN_WINDOW_EDGE_CHARS);
  const tagStripped = windowed.replace(XML_BLOCK_RE, (_block, tag) => (placeholders ? `<${tag}/>` : ' '));
  return collapseWhitespace(tagStripped.replace(LONG_HEX_RUN_RE, (hex) => hex.slice(0, 7)));
}

/**
 * Middle-truncate text to `max` chars, preserving 2/3 head and 1/3 tail.
 */
export function truncateMiddle(text, max) {
  const str = String(text ?? '');
  if (str.length <= max) return str;
  if (max <= 0) return '';
  let omitted = str.length - max;
  let marker = '';
  let headChars = 0;
  let tailChars = 0;
  for (let pass = 0; pass < 2; pass += 1) {
    marker = `\n[… ${omitted} chars omitted …]\n`;
    const kept = Math.max(0, max - marker.length);
    headChars = Math.ceil((kept * 2) / 3);
    tailChars = kept - headChars;
    omitted = str.length - headChars - tailChars;
  }
  if (headChars === 0 && tailChars === 0) return str.slice(0, max);
  const head = str.slice(0, safeSliceStart(str, headChars));
  const tail = tailChars > 0 ? str.slice(safeSliceEnd(str, str.length - tailChars)) : '';
  const actualOmitted = str.length - head.length - tail.length;
  return `${head}\n[… ${actualOmitted} chars omitted …]\n${tail}`;
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function previewLine(text, max) {
  const flat = oneLine(text);
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1))}…` : flat;
}

function formatNumber(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

function parseCallArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function formatToolPrimaryArg(toolName, rawArgs) {
  const args = parseCallArgs(rawArgs);
  for (const key of PRIMARY_ARG_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) {
      return previewLine(v, PRIMARY_ARG_MAX);
    }
  }
  for (const v of Object.values(args)) {
    if (typeof v === 'string' && v.trim()) {
      return previewLine(v, PRIMARY_ARG_MAX);
    }
  }
  const serialized = JSON.stringify(args);
  return serialized === '{}' ? String(toolName || '') : previewLine(serialized, PRIMARY_ARG_MAX);
}

export function isToolResultError(part, msg) {
  const meta = part?.meta;
  if (meta && typeof meta === 'object') {
    if (meta.isError === true || meta.is_error === true) return true;
    if (typeof meta.error === 'string' && meta.error.length > 0) return true;
    if (typeof meta.agy_status === 'string' && /err|fail|cancel/i.test(meta.agy_status)) return true;
  }
  const msgMeta = msg?.meta;
  if (msgMeta && typeof msgMeta === 'object' && (msgMeta.isError === true || msgMeta.is_error === true)) {
    return true;
  }
  return false;
}

/**
 * Parse detail spec: `'auto' | 'omit' | 'brief' | 'normal' | 'full'`, `'user:full,call:brief'`, or object.
 */
export function parseDetailSpec(input) {
  if (input === undefined || input === null || input === '') return 'auto';
  if (typeof input === 'object' && !Array.isArray(input)) {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (!TRANSCRIPT_KINDS.includes(k)) throw new Error(`Unknown detail kind "${k}". Expected: ${TRANSCRIPT_KINDS.join(', ')}`);
      if (!TRANSCRIPT_LEVELS.includes(v)) throw new Error(`Unknown detail level "${v}" for ${k}. Expected: ${TRANSCRIPT_LEVELS.join(', ')}`);
      out[k] = v;
    }
    return out;
  }
  const text = String(input).trim();
  if (TRANSCRIPT_LEVELS.includes(text)) return text;
  const out = {};
  for (const pair of text.split(',')) {
    const [name, value] = pair.split(':').map((s) => s.trim());
    if (!TRANSCRIPT_KINDS.includes(name) || !TRANSCRIPT_LEVELS.includes(value)) {
      throw new Error(`Invalid detail "${text}". Use brief|normal|full|auto or kind:level pairs (e.g. user:full,call:brief).`);
    }
    out[name] = value;
  }
  return out;
}

/**
 * Parse a turn selector: `3`, `-1`, `[3, 5]`, `'3,5'`, `'3-5'`, `'-3,-1'`, `'3..5'`.
 */
export function parseTurnsSpec(input) {
  if (input === undefined || input === null || input === '') return undefined;
  if (typeof input === 'number') {
    if (!Number.isInteger(input)) throw new Error(`Invalid turn number: ${input}`);
    return [input, input];
  }
  if (Array.isArray(input)) {
    if (input.length !== 2 || !input.every(Number.isInteger)) {
      throw new Error(`Invalid turns range: ${JSON.stringify(input)}`);
    }
    return [input[0], input[1]];
  }
  const text = String(input).trim();
  const m = /^(-?\d+)(?:(?:,|\.\.|-(?=-?\d))(-?\d+))?$/.exec(text);
  if (!m) {
    throw new Error(`Invalid turns "${input}". Expected a turn number or range like 3, 3-5, 3,5, or -3,-1.`);
  }
  const from = Number(m[1]);
  const to = m[2] === undefined ? from : Number(m[2]);
  return [from, to];
}

function resolveTurnRange(turns, pick) {
  if (!pick || turns.length === 0) return turns;
  const maxSeq = turns[turns.length - 1].number;
  const resolveBound = (n) => (n < 0 ? maxSeq + 1 + n : n);
  const first = resolveBound(pick[0]);
  const last = resolveBound(pick[1]);
  return turns.filter((t) => t.number >= first && t.number <= last);
}

/**
 * Convert `readConversation().turns` into paired transcript turns.
 */
export function buildTranscriptTurns(dbTurns, { includeSystem = false } = {}) {
  const turns = [];
  const callsById = new Map();

  for (const turn of dbTurns) {
    const items = [];
    const at = Number(turn.ts || 0);
    for (const msg of turn.messages || []) {
      if (msg.role === 'system') {
        if (!includeSystem) continue;
        const text = (msg.parts || []).filter((p) => p.type === 'text' && p.text).map((p) => p.text.trim()).join('\n');
        if (text) items.push({ kind: 'note', at, text: `[system] ${text}` });
        continue;
      }
      if (msg.role === 'user') {
        const text = (msg.parts || [])
          .map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[image]' : ''))
          .filter(Boolean)
          .join('\n')
          .trim();
        if (text) items.push({ kind: 'user', at, text });
        continue;
      }
      if (msg.role === 'tool') {
        const text = (msg.parts || [])
          .filter((p) => p.type === 'tool_result' || p.type === 'text')
          .map((p) => p.text || '')
          .join('\n')
          .trim();
        const isError = (msg.parts || []).some((p) => isToolResultError(p, msg));
        const callId = msg.tool_call_id ? String(msg.tool_call_id) : undefined;
        const result = { at, text, isError };
        const matched = callId ? callsById.get(callId) : undefined;
        if (matched && !matched.result) {
          matched.result = result;
        } else {
          items.push({ kind: 'call', at, tool: msg.name || 'tool', args: undefined, result });
        }
        continue;
      }
      // assistant (or custom/other)
      const thinking = [];
      const replies = [];
      const calls = [];
      const orphanResults = [];
      for (const part of msg.parts || []) {
        if (part.type === 'reasoning' && part.text && part.text.trim()) thinking.push(part.text.trim());
        else if (part.type === 'text' && part.text && part.text.trim()) replies.push(part.text.trim());
        else if (part.type === 'image') replies.push('[image]');
        else if (part.type === 'tool_call') {
          calls.push({
            tool: part.meta?.name ? String(part.meta.name) : 'tool',
            callId: part.meta?.id ? String(part.meta.id) : undefined,
            args: part.text ?? '{}',
          });
        } else if (part.type === 'tool_result') {
          orphanResults.push({
            text: part.text || '',
            isError: isToolResultError(part, msg),
            callId: part.meta?.id ? String(part.meta.id) : undefined,
            tool: part.meta?.name ? String(part.meta.name) : undefined,
          });
        }
      }
      if (thinking.length > 0) items.push({ kind: 'thinking', at, text: thinking.join('\n\n') });
      if (replies.length > 0) items.push({ kind: 'assistant', at, text: replies.join('\n') });
      for (const c of calls) {
        const item = { kind: 'call', at, tool: c.tool, args: c.args, result: undefined };
        if (c.callId) callsById.set(c.callId, item);
        items.push(item);
      }
      for (const r of orphanResults) {
        const result = { at, text: r.text, isError: r.isError };
        const matched = r.callId ? callsById.get(r.callId) : undefined;
        if (matched && !matched.result) matched.result = result;
        else items.push({ kind: 'call', at, tool: r.tool || 'tool', args: undefined, result });
      }
    }
    if (items.length > 0 || turn.status !== 'ok') {
      if (items.length === 0 && turn.status !== 'ok') {
        items.push({ kind: 'note', at, text: `[turn ${turn.status}${turn.error_kind ? `: ${turn.error_kind}` : ''}]` });
      }
      turns.push({ number: Number(turn.seq), ts: at, model: turn.model ?? null, items });
    }
  }
  return turns;
}

function ladderOf(request) {
  const pinned = {};
  for (const kind of TRANSCRIPT_KINDS) {
    const level = typeof request === 'string' ? request : request[kind];
    if (level !== undefined && level !== 'auto') pinned[kind] = level;
  }
  const ladder = [];
  for (const rung of AUTO_LADDER) {
    const detail = { ...rung, ...pinned };
    const prev = ladder[ladder.length - 1];
    if (!prev || TRANSCRIPT_KINDS.some((k) => prev[k] !== detail[k])) {
      ladder.push(detail);
    }
  }
  return ladder;
}

function itemRecords(item) {
  return item.kind === 'call' ? Number(item.args !== undefined) + Number(item.result !== undefined) : 1;
}

function recordsOf(calls) {
  let n = 0;
  for (const c of calls) n += itemRecords(c);
  return n;
}

function outcomeOf(calls) {
  let chars = 0;
  let failed = 0;
  let returned = 0;
  for (const call of calls) {
    if (!call.result) continue;
    returned += 1;
    chars += call.result.text.length;
    if (call.result.isError) failed += 1;
  }
  if (returned === 0) return '…';
  if (calls.length === 1) return `${failed > 0 ? '✗' : '✓'}${formatNumber(chars)}`;
  return failed > 0 ? `✓${formatNumber(chars)} (${failed} failed)` : `✓${formatNumber(chars)}`;
}

function argsOf(item) {
  if (typeof item.args === 'string') item.args = parseCallArgs(item.args);
  return item.args ?? {};
}

function callLine(item, level) {
  const outcome = outcomeOf([item]);
  if (item.args === undefined || level === 'omit' || level === 'brief') return `${item.tool} ${outcome}`;
  if (level === 'normal') return `${item.tool}: ${formatToolPrimaryArg(item.tool, argsOf(item))} · ${outcome}`;
  return `${item.tool} ${outcome}: ${typeof item.args === 'string' ? item.args : JSON.stringify(item.args)}`;
}

function pathTree(paths) {
  const root = { leaf: false, children: new Map() };
  for (const p of paths) {
    let node = root;
    for (const seg of p.split('/')) {
      let child = node.children.get(seg);
      if (!child) {
        child = { leaf: false, children: new Map() };
        node.children.set(seg, child);
      }
      node = child;
    }
    node.leaf = true;
  }
  const branchesOf = (node) => {
    const branches = node.leaf ? ['.'] : [];
    for (const [seg, child] of node.children) {
      if (child.children.size === 0) {
        branches.push(seg);
        continue;
      }
      const below = branchesOf(child);
      branches.push(below.length === 1 ? `${seg}/${below[0]}` : `${seg}/{${below.join(', ')}}`);
    }
    return branches;
  };
  return branchesOf(root).join(', ');
}

function lookupTargets(tool, calls) {
  const lookup = LOOKUPS.get(tool);
  if (!lookup) return '';
  const targets = new Set();
  for (const item of calls) {
    if (item.args === undefined) continue;
    const args = argsOf(item);
    let val = '';
    for (const k of lookup.keys) {
      if (typeof args[k] === 'string' && args[k].trim()) {
        val = args[k];
        break;
      }
    }
    if (!val) val = formatToolPrimaryArg(tool, args);
    if (!lookup.paths) {
      targets.add(`\`${previewLine(val, LOOKUP_TERM_CHARS)}\``);
    } else {
      for (const piece of val.split(';')) {
        const file = piece.trim().replace(PATH_SELECTORS_RE, '');
        if (file) targets.add(file);
      }
    }
  }
  const text = lookup.paths ? pathTree(targets) : [...targets].join(', ');
  return oneLine(truncateMiddle(text, NORMAL_CHARS));
}

function* stretchesOf(run) {
  let lookups = [];
  for (const item of run) {
    if (LOOKUPS.has(item.tool)) {
      lookups.push(item);
      continue;
    }
    if (lookups.length > 0) {
      yield lookups;
      lookups = [];
    }
    yield [item];
  }
  if (lookups.length > 0) yield lookups;
}

function* runBlocks(run, level) {
  if (level === 'brief') {
    const groups = new Map();
    for (const call of run) {
      let arr = groups.get(call.tool);
      if (!arr) {
        arr = [];
        groups.set(call.tool, arr);
      }
      arr.push(call);
    }
    const tokens = [];
    for (const [tool, calls] of groups) {
      tokens.push(calls.length === 1 ? callLine(calls[0], 'brief') : `${tool} ×${calls.length} ${outcomeOf(calls)}`);
    }
    yield { text: `calls: ${tokens.join(', ')}`, records: recordsOf(run), prompt: undefined };
    return;
  }
  for (const stretch of stretchesOf(run)) {
    if (stretch.length === 1) {
      yield { text: `call ${callLine(stretch[0], 'normal')}`, records: recordsOf(stretch), prompt: undefined };
    } else {
      const groups = new Map();
      for (const call of stretch) {
        let arr = groups.get(call.tool);
        if (!arr) {
          arr = [];
          groups.set(call.tool, arr);
        }
        arr.push(call);
      }
      const lines = [];
      for (const [tool, calls] of groups) {
        const count = calls.length === 1 ? '' : ` ×${calls.length}`;
        const targets = lookupTargets(tool, calls);
        lines.push(`call ${tool}${count}${targets ? `: ${targets}` : ''} · ${outcomeOf(calls)}`);
      }
      yield { text: lines.join('\n'), records: recordsOf(stretch), prompt: undefined };
    }
  }
}

function indent(text) {
  return String(text).replaceAll('\n', '\n  ');
}

function cutText(text, level) {
  if (level === 'brief') return oneLine(truncateMiddle(text, BRIEF_CHARS));
  return indent(truncateMiddle(text, NORMAL_CHARS));
}

function textBody(item, level) {
  if (level === 'full') return indent(item.text);
  if (item.cleaned === undefined) item.cleaned = cleanMessageText(item.text, { placeholders: true });
  return cutText(item.cleaned, level);
}

function callBlock(item, detail) {
  let text = `call ${callLine(item, detail.call)}`;
  if (item.result && detail.result !== 'omit') {
    const out = item.result.text;
    text += `\nresult: ${detail.result === 'full' ? indent(out) : cutText(stripAnsi(out), detail.result)}`;
  }
  return { text, records: itemRecords(item), prompt: undefined };
}

function* blocksOf(turns, detail, clock) {
  const gather = detail.result === 'omit' && (detail.call === 'brief' || detail.call === 'normal');
  const hidden = detail.call === 'omit' && detail.result === 'omit';
  for (const turn of turns) {
    let run = [];
    let hasUser = false;
    for (const item of turn.items) {
      if (item.kind === 'call') {
        if (gather) run.push(item);
        else if (!hidden) yield callBlock(item, detail);
        continue;
      }
      const level = item.kind === 'assistant' || item.kind === 'thinking' ? detail[item.kind] : undefined;
      if (level === 'omit') continue;
      if (run.length > 0) {
        yield* runBlocks(run, detail.call);
        run = [];
      }
      if (item.kind === 'note') {
        yield { text: cutText(item.text, 'brief'), records: 1, prompt: undefined };
      } else if (item.kind === 'user') {
        hasUser = true;
        const head = `#${turn.number}${clock(item.at)}`;
        yield {
          text: detail.user === 'omit' ? head : `${head} · user: ${textBody(item, detail.user)}`,
          records: 1,
          prompt: turn.number,
        };
      } else if (level !== undefined) {
        yield { text: `${item.kind}: ${textBody(item, level)}`, records: 1, prompt: undefined };
      }
    }
    if (run.length > 0) {
      if (!hasUser && detail.user === 'omit') {
        yield { text: `#${turn.number}${clock(turn.ts)}`, records: 0, prompt: turn.number };
      }
      yield* runBlocks(run, detail.call);
    }
  }
}

function renderBlocks(turns, detail, clock, room) {
  const blocks = [];
  let size = 0;
  for (const block of blocksOf(turns, detail, clock)) {
    size += block.text.length + 1;
    if (size > room) return undefined;
    blocks.push(block);
  }
  return blocks;
}

function gapMarker(records, first, last) {
  const turns = first === undefined ? '' : first === last ? `, turn ${first}` : `, turns ${first}–${last}`;
  return `[… ${records} ${records === 1 ? 'record' : 'records'} dropped${turns}]`;
}

function dropToFit(blocks, room, markerChars) {
  const count = blocks.length;
  let size = 0;
  for (const b of blocks) size += b.text.length + 1;
  const dropped = new Uint8Array(count);
  let omitted = 0;
  if (size > room && count > 0) {
    const middle = (count - 1) / 2;
    const distance = (i) => Math.abs(i - middle) / count + (blocks[i].prompt === undefined ? 0 : PROMPT_KEEP_BIAS);
    const order = Array.from(blocks.keys()).sort((a, b) => distance(a) - distance(b));
    let gaps = 0;
    for (const index of order) {
      if (size + gaps * markerChars <= room) break;
      dropped[index] = 1;
      size -= blocks[index].text.length + 1;
      omitted += blocks[index].records;
      gaps += 1 - Number(dropped[index - 1] === 1) - Number(dropped[index + 1] === 1);
    }
  }
  const lines = [];
  for (let i = 0; i < count;) {
    if (dropped[i] === 0) {
      lines.push(blocks[i].text);
      i += 1;
      continue;
    }
    let records = 0;
    let first;
    let last;
    for (; i < count && dropped[i] === 1; i += 1) {
      records += blocks[i].records;
      const p = blocks[i].prompt;
      if (p !== undefined) {
        if (first === undefined) first = p;
        last = p;
      }
    }
    lines.push(gapMarker(records, first, last));
  }
  return { lines, omitted };
}

/**
 * Render a `readConversation()` result within a character budget using adaptive detail levels.
 */
export function renderTranscript(conversation, options = {}) {
  const s = conversation.session;
  const budget = options.budget === undefined ? Number.POSITIVE_INFINITY : Number(options.budget);
  if (!(budget >= 500 || budget === Number.POSITIVE_INFINITY)) {
    throw new Error(`Invalid transcript budget "${options.budget}". Expected a number >= 500.`);
  }
  const parsedDetail = parseDetailSpec(options.detail ?? 'auto');
  const explicitThinking = Boolean(
    options.includeThinking
    || options.thinking
    || options.full
    || parsedDetail === 'full'
    || (typeof parsedDetail === 'object' && parsedDetail.thinking !== undefined && parsedDetail.thinking !== 'omit' && parsedDetail.thinking !== 'auto'),
  );

  let effectiveDetail = parsedDetail;
  if (!explicitThinking) {
    effectiveDetail = typeof parsedDetail === 'string'
      ? (parsedDetail === 'auto'
        ? { thinking: 'omit' }
        : { user: parsedDetail, assistant: parsedDetail, thinking: 'omit', call: parsedDetail, result: parsedDetail })
      : { ...parsedDetail, thinking: 'omit' };
  }

  const allTurns = buildTranscriptTurns(conversation.turns || [], {
    includeSystem: Boolean(options.includeSystem || options.full),
  });
  let selected = resolveTurnRange(allTurns, parseTurnsSpec(options.turns));
  if (options.since !== undefined) selected = selected.filter((t) => t.ts >= options.since);
  if (options.until !== undefined) selected = selected.filter((t) => t.ts < options.until);

  const ladder = ladderOf(effectiveDetail);
  const totalTurns = Number(conversation.total_turns ?? allTurns.length);
  let records = 0;
  for (const t of selected) for (const item of t.items) records += itemRecords(item);

  const headingTitle = options.title || `${s.title || `Session ${s.id}`} (${s.id})`;
  if (selected.length === 0) {
    const text = allTurns.length === 0
      ? `${headingTitle}: no messages.`
      : `${headingTitle}: no turns matched in ${totalTurns} total.`;
    return {
      session: s,
      turns: totalTurns,
      shown_turns: 0,
      records: 0,
      omitted: 0,
      detail: ladder[0],
      text,
    };
  }

  const spanFirst = selected[0].ts;
  const spanLast = selected[selected.length - 1].ts;
  const timeZone = options.timeZone;
  const clock = (at) => (at > 0 ? ` · ${formatTimestamp(at, { timeZone, withYear: false })}` : '');

  const firstNum = selected[0].number;
  const lastNum = selected[selected.length - 1].number;
  const turnLabel = selected.length === allTurns.length
    ? `${totalTurns} ${totalTurns === 1 ? 'turn' : 'turns'}`
    : (firstNum === lastNum ? `turn ${firstNum} of ${totalTurns}` : `turns ${firstNum}–${lastNum} of ${totalTurns}`);
  const timeSpan = spanLast > 0
    ? `${formatTimestamp(spanFirst, { timeZone, withYear: true })} ~ ${formatTimestamp(spanLast, { timeZone, withYear: true })}`
    : null;
  const heading = [headingTitle, turnLabel, ...(timeSpan ? [timeSpan] : []), `${records} records`].join(' · ');

  const captionOf = (detail, omitted) => {
    const levels = TRANSCRIPT_KINDS.map((k) => `${k} ${detail[k]}`).join(', ');
    if (omitted === 0) return `Detail: ${levels}`;
    return `Detail: ${levels} · ${omitted} records dropped from the middle to fit ${budget} chars`;
  };

  const markerChars = gapMarker(records, totalTurns, totalTurns + 1).length + 1;
  let chosenDetail = ladder[0];
  let chosenOmitted = 0;
  let chosenLines = [];

  for (let i = 0; i < ladder.length; i += 1) {
    const detail = ladder[i];
    const isFinal = i === ladder.length - 1;
    const room = budget === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.max(100, budget - heading.length - captionOf(detail, records).length - 2);
    const blocks = renderBlocks(selected, detail, clock, isFinal ? Number.POSITIVE_INFINITY : room);
    if (!blocks) continue;
    const fitted = dropToFit(blocks, room, markerChars);
    chosenDetail = detail;
    chosenOmitted = fitted.omitted;
    chosenLines = fitted.lines;
    break;
  }

  return {
    session: s,
    turns: totalTurns,
    shown_turns: selected.length,
    records,
    omitted: chosenOmitted,
    detail: chosenDetail,
    text: [heading, captionOf(chosenDetail, chosenOmitted), ...chosenLines].join('\n'),
  };
}
