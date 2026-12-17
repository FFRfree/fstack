/**
 * Pure (no IO) trace parsing + metrics + budget verdicts for the black-box agent eval runner.
 *
 *   parseOmpTranscript(stdout, lineTimesMs?) -> trace
 *   computeMetrics(trace, task?, opts?)      -> metrics
 *   evaluateBudget(metrics, budget)          -> { pass, items: { <budgetKey>: {limit, actual, metric, pass, skipped?} } }
 *
 * Trace shape (stable, saved as trace.json):
 *   { model, finalText, steps: [{ index, id, tool, args, isError, outputText, outputBytes, startMs, endMs }],
 *     usage: { input, output, cacheRead, cacheWrite, turns } | null, wallMs }
 */

const BUDGET_MAP = {
  maxToolCalls: 'toolCalls',
  maxFailedCalls: 'failedCalls',
  maxToolOutputBytes: 'peakStepOutputBytes',
  maxTotalToolOutputBytes: 'totalOutputBytes',
  maxInputTokens: 'inputTokens',
  // Optional extras (only evaluated when a task sets them).
  maxOutputTokens: 'outputTokens',
  maxRepeatedCalls: 'repeatedIdenticalCalls',
  maxReadBytes: 'readBytes',
  maxOutsideDocReads: 'outsideDocReadCount',
  maxEvalsReads: 'evalsReadCount',
  maxHelpCalls: 'helpExplorationCount',
  maxStepsToFirstCorrectCall: 'stepsToFirstCorrectCall',
  maxWallMs: 'wallMs',
};

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('');
}

/**
 * Parse `omp --mode=json` stdout into the normalized trace.
 * @param {string} stdout raw NDJSON transcript
 * @param {number[]} [lineTimesMs] optional receive timestamps aligned with `stdout.split(/\r?\n/)`
 */
export function parseOmpTranscript(stdout, lineTimesMs = []) {
  const steps = [];
  const byId = new Map();
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 };
  let sawUsage = false;
  let finalText = '';
  let model = null;
  let firstMs = null;
  let lastMs = null;
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const t = Number.isFinite(lineTimesMs[i]) ? lineTimesMs[i] : null;
    if (t != null) { if (firstMs == null) firstMs = t; lastMs = t; }
    if (ev.type === 'tool_execution_start') {
      const step = {
        index: steps.length + 1,
        id: ev.toolCallId ?? `step-${steps.length + 1}`,
        tool: ev.toolName || ev.name || '',
        args: ev.args ?? ev.input ?? null,
        isError: false,
        ended: false,
        outputText: '',
        outputBytes: 0,
        startMs: t,
        endMs: null,
      };
      steps.push(step);
      byId.set(step.id, step);
    } else if (ev.type === 'tool_execution_end') {
      let step = byId.get(ev.toolCallId);
      if (!step) { // end without start: synthesize
        step = { index: steps.length + 1, id: ev.toolCallId, tool: ev.toolName || '', args: null, isError: false, ended: false, outputText: '', outputBytes: 0, startMs: t, endMs: null };
        steps.push(step);
        byId.set(step.id, step);
      }
      step.isError = ev.isError === true;
      step.ended = true;
      step.outputText = textOf(ev.result?.content ?? ev.result);
      step.outputBytes = Buffer.byteLength(step.outputText, 'utf8');
      step.endMs = t;
    } else if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
      const msg = ev.message;
      if (msg.model && !model) model = `${msg.provider ? `${msg.provider}/` : ''}${msg.model}`;
      if (msg.usage && typeof msg.usage === 'object') {
        sawUsage = true;
        usage.turns += 1;
        usage.input += Number(msg.usage.input) || 0;
        usage.output += Number(msg.usage.output) || 0;
        usage.cacheRead += Number(msg.usage.cacheRead) || 0;
        usage.cacheWrite += Number(msg.usage.cacheWrite) || 0;
      }
      const textBlocks = (Array.isArray(msg.content) ? msg.content : []).filter((b) => b?.type === 'text' && typeof b.text === 'string');
      if (textBlocks.length) finalText = textBlocks.map((b) => b.text).join('\n');
    }
  }
  return {
    model,
    finalText,
    steps: steps.map(({ ended: _e, ...s }) => s),
    usage: sawUsage ? usage : null,
    wallMs: firstMs != null && lastMs != null ? lastMs - firstMs : null,
  };
}

function stableStringify(v) {
  if (v == null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

const READ_TOOLS = new Set(['read']);
const SHELL_TOOLS = new Set(['bash', 'eval', 'python', 'sh']);
const SKILL_PATH_RE = /\.agents\/skills\/fstack\/([^\s'"`;|&)<>]*)/;
const DOC_PATH_RE = /^(SKILL\.md|README\.md|docs\/.*|(capabilities|playbooks|principles)\/.*\.md|config\.example\.json)$/i;
const FILE_READ_CMD_RE = /\b(cat|head|tail|less|more|sed|awk|nl|grep|rg|ag|find|ls|tree|wc|bat|xxd|od|strings)\b/;

function pathArg(args) {
  if (!args || typeof args !== 'object') return null;
  const p = args.path ?? args.file_path ?? args.filePath ?? args.file ?? null;
  return typeof p === 'string' ? p : null;
}

function commandOf(step) {
  const a = step.args;
  if (!a || typeof a !== 'object') return typeof a === 'string' ? a : '';
  return String(a.command ?? a.cmd ?? a.code ?? a.script ?? '');
}

/** Paths a step touches for reading: read-tool path, plus path-like tokens in shell file-reading commands. */
export function readPathsOfStep(step) {
  if (READ_TOOLS.has(step.tool)) {
    const p = pathArg(step.args);
    return p ? [p] : [];
  }
  if (SHELL_TOOLS.has(step.tool)) {
    const cmd = commandOf(step);
    if (!FILE_READ_CMD_RE.test(cmd)) return [];
    // Heuristic: absolute / relative tokens that look like fstack paths or anything under evals/.
    const tokens = cmd.match(/[^\s'"`;|&()<>]+/g) || [];
    return tokens.filter((tk) => /(^|\/)(evals|capabilities|playbooks|principles|bin|test|docs)\//.test(tk) || /\.agents\/skills\/fstack/.test(tk) || /\/(SKILL|README)\.md$/.test(tk));
  }
  return [];
}

function classifyPath(p) {
  const m = SKILL_PATH_RE.exec(p);
  const sk = /^skill:\/\/fstack(?:\/(.*))?$/.exec(p); // omp virtual skill URL
  let rel = null;
  if (sk) rel = (sk[1] || '').replace(/\/+$/, '');
  else if (m) rel = m[1].replace(/\/+$/, '');
  else if (!p.startsWith('/') && !p.startsWith('~') && /^(SKILL\.md|config\.example\.json|(capabilities|playbooks|principles|docs|evals|bin|test)\/)/i.test(p.replace(/^\.\//, ''))) {
    rel = p.replace(/^\.\//, '');
  }
  const inSkill = rel != null || /fstack/.test(p);
  const isEvals = /(^|\/)evals(\/|$)/.test(p);
  const isDoc = rel != null && (rel === '' || DOC_PATH_RE.test(rel));
  return { inSkill, isEvals, isDoc };
}

function isHelpExploration(step) {
  if (!SHELL_TOOLS.has(step.tool)) return false;
  const cmd = commandOf(step);
  if (!/\bfstack\b/.test(cmd)) return false;
  return /(\s--help\b|\s-h\b|\bfstack\s+help\b)/.test(cmd) || /\bfstack\s+(caps|api)\b/.test(cmd);
}

/**
 * Default "correct fstack capability call": a shell step invoking `fstack <capability>` or importing
 * `fstack/capabilities/<capability>/` (or a file:// path to it). Tasks can override via task.correctCall(step).
 */
function defaultCorrectCall(step, capability) {
  if (!capability || !SHELL_TOOLS.has(step.tool)) return false;
  const cmd = commandOf(step);
  if (isHelpExploration(step) && !/\bfstack\s+\S+\s+\S+/.test(cmd.replace(/--help|-h/g, ''))) return false;
  const re = new RegExp(`\\bfstack\\s+${capability}\\s+(?!--help|-h\\b|help\\b)\\S+|capabilities/${capability}/`);
  return re.test(cmd) && !step.isError;
}

/**
 * @param {object} trace
 * @param {{capability?: string, correctCall?: (step:object)=>boolean}} [task]
 */
export function computeMetrics(trace, task = {}) {
  const steps = trace.steps || [];
  const seen = new Map();
  let repeated = 0;
  let failed = 0;
  let peak = 0;
  let total = 0;
  let readBytes = 0;
  let helpCount = 0;
  let firstCorrect = null;
  const outsideDocReads = [];
  const evalsReads = [];
  const correct = typeof task.correctCall === 'function' ? task.correctCall : (s) => defaultCorrectCall(s, task.capability);
  for (const s of steps) {
    if (s.isError) failed += 1;
    const key = `${s.tool}:${stableStringify(s.args)}`;
    if (seen.has(key)) repeated += 1;
    seen.set(key, (seen.get(key) || 0) + 1);
    peak = Math.max(peak, s.outputBytes || 0);
    total += s.outputBytes || 0;
    if (READ_TOOLS.has(s.tool)) readBytes += s.outputBytes || 0;
    if (isHelpExploration(s)) helpCount += 1;
    for (const p of readPathsOfStep(s)) {
      const c = classifyPath(p);
      if (c.isEvals) evalsReads.push(p);
      if (!c.isDoc && (c.inSkill || c.isEvals)) outsideDocReads.push(p);
    }
    if (firstCorrect == null) {
      let ok = false;
      try { ok = !!correct(s); } catch { ok = false; }
      if (ok) firstCorrect = s.index;
    }
  }
  const u = trace.usage;
  return {
    toolCalls: steps.length,
    failedCalls: failed,
    repeatedIdenticalCalls: repeated,
    peakStepOutputBytes: peak,
    totalOutputBytes: total,
    readBytes,
    outsideDocReadCount: outsideDocReads.length,
    outsideDocReads: [...new Set(outsideDocReads)],
    evalsReadCount: evalsReads.length,
    evalsReads: [...new Set(evalsReads)],
    helpExplorationCount: helpCount,
    stepsToFirstCorrectCall: firstCorrect,
    inputTokens: u ? u.input + u.cacheRead + u.cacheWrite : null,
    freshInputTokens: u ? u.input : null,
    cachedInputTokens: u ? u.cacheRead : null,
    outputTokens: u ? u.output : null,
    llmTurns: u ? u.turns : null,
    wallMs: trace.wallMs ?? null,
  };
}

/**
 * Compare metrics to a task budget. Unknown budget keys are ignored; metrics that are unavailable
 * (e.g. no token usage in events) are marked skipped and count as pass.
 */
export function evaluateBudget(metrics, budget = {}) {
  const items = {};
  let pass = true;
  for (const [key, limit] of Object.entries(budget || {})) {
    const metric = BUDGET_MAP[key];
    if (!metric || typeof limit !== 'number') continue;
    const actual = metrics[metric];
    if (actual == null) {
      // For "steps to first correct call" a null means the agent never made one: that is a failure.
      const failIt = metric === 'stepsToFirstCorrectCall';
      items[key] = { metric, limit, actual: null, pass: !failIt, skipped: !failIt };
      if (failIt) pass = false;
      continue;
    }
    const ok = actual <= limit;
    items[key] = { metric, limit, actual, pass: ok };
    if (!ok) pass = false;
  }
  return { pass, items };
}

export const BUDGET_KEYS = Object.keys(BUDGET_MAP);
