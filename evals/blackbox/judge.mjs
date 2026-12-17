#!/usr/bin/env node
/**
 * LLM judge for black-box runs. Reviews the *trajectory* (not just pass/fail) with a stronger model.
 *
 *   node evals/blackbox/judge.mjs <runs/ts> [--only failed|overbudget|all|sample] [--sample N] [--model cpr/qwen3.8-max]
 *                                 [--fallback cpr/glm-5.3] [--concurrency N] [--force] [--retries N]
 *
 * Writes <runDir>/<task>/<model>/<n>/judgment.json for every judged run. Library: `judgeRun(runDir, opts)`.
 * The judge is a no-tools `omp -p` call in a clean temp dir; CPR_TENANT_OMP_KEY is passed by env only (as the runner does).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readEnvVar, which } from './lib/sandbox.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_JUDGE_MODEL = 'cpr/deepseek-v4-pro';
export const DEFAULT_FALLBACK_MODEL = 'cpr/glm-5.3';

const clip = (s, n) => {
  s = String(s ?? '');
  if (s.length <= n) return s;
  const h = Math.floor(n * 0.65);
  return `${s.slice(0, h)}\n…[${s.length - n} chars omitted]…\n${s.slice(s.length - (n - h))}`;
};
const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

export async function loadTaskById(id, tasksDir = path.join(HERE, 'tasks')) {
  const file = path.join(tasksDir, `${id}.mjs`);
  if (!fs.existsSync(file)) return null;
  try {
    const mod = await import(pathToFileURL(file).href);
    return mod.default || mod.task || null;
  } catch { return null; }
}

/** Compact, bounded text digest of one run for the judge. */
export function buildDigest({ rec, trace, metrics, task }) {
  const out = [];
  out.push(`# TASK ${rec.task} | agent model ${rec.model} | run #${rec.n}`);
  out.push(`## User prompt given to the agent\n${clip(task?.prompt ?? readSafe(rec.dir, 'prompt.txt'), 2000)}`);
  out.push(`## Rubric\n${(task?.rubric || []).map((r, i) => `R${i + 1}. ${r}`).join('\n') || '(none)'}`);
  out.push(`## Ideal calls (reference trajectory)\n${(task?.idealCalls || []).map((c) => `- ${c}`).join('\n') || '(none)'}`);
  out.push(`## Outcome\nresult=${rec.result}${rec.reason ? ` reason=${rec.reason}` : ''}; budget.pass=${rec.budget?.pass}`);
  const over = Object.entries(rec.budget?.items || {}).filter(([, v]) => v && v.pass === false).map(([k, v]) => `${k}: ${v.actual} > ${v.limit}`);
  if (over.length) out.push(`Budget violations: ${over.join('; ')}`);
  out.push(`## Metrics\n${JSON.stringify(metrics ?? rec.metrics ?? {})}`);
  out.push('## Trajectory (each step: tool, args, error flag, output bytes, truncated output)');
  const steps = trace?.steps || [];
  for (const s of steps) {
    const isRead = s.tool === 'read';
    const args = clip(typeof s.args === 'string' ? s.args : JSON.stringify(s.args), 500);
    out.push(`--- step ${s.index} tool=${s.tool}${s.isError ? ' ERROR' : ''} bytes=${s.outputBytes}\nargs: ${args}\noutput: ${clip(s.outputText, isRead ? 1800 : 900)}`);
  }
  if (!steps.length) out.push('(no tool calls)');
  out.push(`## Final answer\n${clip(trace?.finalText ?? rec.finalText ?? '', 1200)}`);
  if (trace?.exit?.timedOut) out.push('NOTE: run timed out.');
  return clip(out.join('\n\n'), 28000);
}

function readSafe(dir, f) { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } }

export const JUDGE_INSTRUCTIONS = `You are a strict reviewer of an AI agent's trajectory while it used the "fstack" skill (CLI + markdown docs) to do a task.
Goal: find inefficiency and documentation problems so the skill docs/CLI can be improved. Judge only from the digest below.
Definitions: "detour" = steps not needed versus the ideal calls (extra help/exploration, listing instead of searching, reading unrelated docs/source, retries after avoidable errors).
"wastedContext" = tool outputs that bloated context without being needed. "misleadingDocs" = doc text the agent read (or a missing/ambiguous doc) that plausibly caused a wrong turn, with a short verbatim quote.
Respond with ONE JSON object and nothing else (no markdown fences), exactly this shape:
{"detour":boolean,"detourSteps":[stepIndexNumber,...],"wastedContext":[{"step":number,"bytes":number,"why":string}],"misleadingDocs":[{"quote":string,"file":string,"why":string}],"rubricScores":{"R1":{"score":0-1,"note":string},...},"verdict":"efficient"|"acceptable"|"wasteful"|"failed","summary":string,"suggestions":[string]}
Use an empty array when nothing applies. Keep strings short. Score every rubric item R1..Rn.`;

/** Extract the first balanced JSON object from model text; tolerant of fences/prose/trailing commas. */
export function parseJudgeJson(text) {
  if (!text) throw new Error('empty judge output');
  const s = String(text).replace(/```(?:json)?/gi, '');
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0; let inStr = false; let esc = false;
    for (let i = start; i < s.length; i += 1) {
      const c = s[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          const cand = s.slice(start, i + 1);
          for (const v of [cand, cand.replace(/,\s*([}\]])/g, '$1')]) { try { const o = JSON.parse(v); if (o && typeof o === 'object') return o; } catch { /* next */ } }
          break;
        }
      }
    }
  }
  throw new Error(`no parseable JSON object in judge output: ${clip(text, 200)}`);
}

/** Coerce parsed output into the stable judgment schema. */
export function normalizeJudgment(o) {
  const arr = (x) => (Array.isArray(x) ? x : []);
  const verdicts = ['efficient', 'acceptable', 'wasteful', 'failed'];
  const scores = {};
  for (const [k, v] of Object.entries(o.rubricScores && typeof o.rubricScores === 'object' ? o.rubricScores : {})) {
    const n = typeof v === 'object' && v ? Number(v.score) : Number(v);
    scores[k] = { score: Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null, note: typeof v === 'object' && v ? String(v.note ?? '') : '' };
  }
  return {
    detour: !!o.detour,
    detourSteps: arr(o.detourSteps).map(Number).filter(Number.isFinite),
    wastedContext: arr(o.wastedContext).map((w) => ({ step: Number(w?.step), bytes: Number(w?.bytes) || 0, why: String(w?.why ?? '') })),
    misleadingDocs: arr(o.misleadingDocs).map((d) => ({ quote: String(d?.quote ?? d?.line ?? ''), file: String(d?.file ?? ''), why: String(d?.why ?? '') })),
    rubricScores: scores,
    verdict: verdicts.includes(o.verdict) ? o.verdict : 'acceptable',
    summary: String(o.summary ?? ''),
    suggestions: arr(o.suggestions).map(String),
  };
}

/** Run omp -p with no tools in a clean temp dir. Resolves with stdout text; rejects on failure/timeout. */
export function callOmp(prompt, { model, timeoutMs = 240_000, envFile } = {}) {
  return new Promise((resolve, reject) => {
    const key = readEnvVar(envFile || path.join(os.homedir(), '.fstack', '.env'), 'CPR_TENANT_OMP_KEY');
    if (!key) return reject(new Error('CPR_TENANT_OMP_KEY not found in ~/.fstack/.env'));
    const omp = which('omp');
    if (!omp) return reject(new Error('omp not found in PATH'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-judge-'));
    const agentDir = path.join(root, 'home', '.omp', 'agent');
    const work = path.join(root, 'work');
    fs.mkdirSync(agentDir, { recursive: true }); fs.mkdirSync(work, { recursive: true });
    const id = model.replace(/^cpr\//, '');
    fs.writeFileSync(path.join(agentDir, 'models.yml'), ['providers:', '  cpr:', '    baseUrl: http://127.0.0.1:8744/v1', '    api: openai-completions',
      '    apiKey: CPR_TENANT_OMP_KEY', '    discovery:', '      type: openai-models-list', '    models:', `      - id: ${id}`, `        name: ${id}`, '        reasoning: true', '        input: [text]', ''].join('\n'));
    fs.writeFileSync(path.join(agentDir, 'config.yml'), 'setupVersion: 2\n');
    const env = { PATH: process.env.PATH, HOME: path.join(root, 'home'), PI_CODING_AGENT_DIR: agentDir, TMPDIR: root, LANG: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1', CPR_TENANT_OMP_KEY: key };
    const child = spawn(omp, ['-p', '--no-session', '--no-lsp', '--no-title', '--tools=', `--model=${model}`, prompt], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; let err = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const done = (fn, v) => { clearTimeout(timer); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } fn(v); };
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } done(reject, new Error(`judge timeout after ${timeoutMs / 1000}s`)); }, timeoutMs);
    child.on('error', (e) => done(reject, e));
    child.on('close', (code) => {
      const clean = (s) => s.split(key).join('[redacted]');
      if (code !== 0 && !out.trim()) done(reject, new Error(`omp exit ${code}: ${clean(err).trim().slice(0, 300)}`));
      else done(resolve, clean(out).replace(/^Working\.\.\.\s*/, ''));
    });
  });
}

/**
 * Judge one run directory. opts: {model, fallback, retries, force, call(prompt,{model}) -> text, task}
 * Writes judgment.json and returns the judgment (with `.judge` meta). Never throws for model failures: records `error`.
 */
export async function judgeRun(runDir, opts = {}) {
  const { model = DEFAULT_JUDGE_MODEL, fallback = DEFAULT_FALLBACK_MODEL, retries = 2, force = false, call = callOmp } = opts;
  const outFile = path.join(runDir, 'judgment.json');
  if (!force) { const prev = readJson(outFile); if (prev && !prev.error) return prev; }
  const rec = readJson(path.join(runDir, 'result.json'));
  if (!rec) throw new Error(`no result.json in ${runDir}`);
  rec.dir = runDir;
  const trace = readJson(path.join(runDir, 'trace.json'), {});
  const mfile = readJson(path.join(runDir, 'metrics.json'), {});
  const task = opts.task !== undefined ? opts.task : await loadTaskById(rec.task);
  const digest = buildDigest({ rec, trace, metrics: mfile.metrics, task });
  const nRubric = task?.rubric?.length || 0;
  const prompt = `${JUDGE_INSTRUCTIONS}\n\n(There are ${nRubric} rubric items.)\n\n=== DIGEST ===\n${digest}\n=== END DIGEST ===\nReturn the JSON object now.`;
  const attempts = [];
  const models = [model, ...(fallback && fallback !== model ? [fallback] : [])];
  let judgment = null;
  for (const m of models) {
    for (let a = 0; a <= retries && !judgment; a += 1) {
      try {
        const text = await call(prompt, { model: m });
        judgment = { ...normalizeJudgment(parseJudgeJson(text)), judge: { model: m, attempt: a + 1, at: new Date().toISOString(), digestBytes: digest.length } };
      } catch (e) {
        attempts.push(`${m}#${a + 1}: ${String(e.message).split('\n')[0].slice(0, 200)}`);
        if (a < retries) await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1500 * (a + 1)));
      }
    }
    if (judgment) break;
  }
  if (!judgment) judgment = { error: 'judge failed', attempts, judge: { model, at: new Date().toISOString() } };
  else if (attempts.length) judgment.judge.failedAttempts = attempts;
  fs.writeFileSync(outFile, `${JSON.stringify({ task: rec.task, model: rec.model, n: rec.n, ...judgment }, null, 2)}\n`);
  return judgment;
}

/** Select run records from <runsTs>/results.json (or by walking for result.json). */
export function selectRuns(runsDir, only = 'failed', { sample = 3 } = {}) {
  const res = readJson(path.join(runsDir, 'results.json'));
  const recs = res?.runs?.length ? res.runs.map((r) => ({ ...r, dir: relocate(runsDir, r) })) : walkResults(runsDir);
  const isFail = (r) => r.result !== 'pass';
  const isOver = (r) => r.result === 'pass' && r.budget && r.budget.pass === false;
  if (only === 'all') return recs;
  if (only === 'failed') return recs.filter((r) => isFail(r) || isOver(r));
  if (only === 'overbudget') return recs.filter(isOver);
  if (only === 'sample') {
    const flagged = recs.filter((r) => isFail(r) || isOver(r));
    const rest = recs.filter((r) => !flagged.includes(r));
    // deterministic spread: first of each task×model, up to `sample`
    const seen = new Set(); const picked = [];
    for (const r of rest) { const k = `${r.task}|${r.model}`; if (!seen.has(k) && picked.length < sample) { seen.add(k); picked.push(r); } }
    return [...flagged, ...picked];
  }
  throw new Error(`--only must be failed|overbudget|all|sample, got ${only}`);
}

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_');
function relocate(runsDir, r) {
  // results.json stores absolute dirs; prefer the path relative to the (possibly moved) runs dir.
  const p = path.join(runsDir, safeName(r.task), safeName(r.model), String(r.n));
  return fs.existsSync(p) ? p : r.dir;
}
function walkResults(runsDir) {
  const out = [];
  for (const t of safeReaddir(runsDir)) for (const m of safeReaddir(path.join(runsDir, t))) for (const n of safeReaddir(path.join(runsDir, t, m))) {
    const rec = readJson(path.join(runsDir, t, m, n, 'result.json'));
    if (rec) out.push({ ...rec, dir: path.join(runsDir, t, m, n) });
  }
  return out;
}
function safeReaddir(d) { try { return fs.readdirSync(d); } catch { return []; } }

async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next; next += 1; await fn(items[i]); } }));
}

export async function judgeRuns(runsDir, { only = 'failed', concurrency = 2, ...opts } = {}) {
  const runs = selectRuns(runsDir, only, opts);
  const results = [];
  await pool(runs, concurrency, async (r) => {
    const j = await judgeRun(r.dir, opts);
    results.push({ task: r.task, model: r.model, n: r.n, ok: !j.error, verdict: j.verdict });
    process.stderr.write(`  [judge ${j.error ? 'ERROR' : j.verdict}] ${r.task} ${r.model} #${r.n}${j.error ? ` — ${j.attempts?.slice(-1)[0]}` : ''}\n`);
  });
  return results;
}

async function main() {
  const argv = process.argv.slice(2);
  const o = { only: 'failed', concurrency: 2 };
  let dir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]; const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a; const val = () => (eq > 0 ? a.slice(eq + 1) : argv[++i]);
    if (flag === '--only') o.only = val();
    else if (flag === '--model') o.model = val();
    else if (flag === '--fallback') o.fallback = val();
    else if (flag === '--sample') o.sample = Number(val());
    else if (flag === '--retries') o.retries = Number(val());
    else if (flag === '--concurrency') o.concurrency = Math.max(1, Number(val()) || 1);
    else if (flag === '--force') o.force = true;
    else if (flag === '-h' || flag === '--help') { process.stdout.write('Usage: node evals/blackbox/judge.mjs <runs/ts> [--only failed|overbudget|all|sample] [--sample N] [--model m] [--fallback m] [--retries N] [--concurrency N] [--force]\n'); return; }
    else if (!a.startsWith('-')) dir = path.resolve(a);
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!dir) throw new Error('missing <runs/ts> directory');
  const rs = await judgeRuns(dir, o);
  process.stdout.write(`judged ${rs.length} run(s), ${rs.filter((r) => !r.ok).length} error(s)\n`);
  process.exitCode = rs.some((r) => !r.ok) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(2); });
}
