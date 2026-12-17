#!/usr/bin/env node
/**
 * Generic black-box agent eval runner.
 *
 *   node evals/blackbox/run.mjs [--task id,..] [--models a,b,c] [--repeat N] [--concurrency N] [--timeout-s N]
 *                               [--json] [--keep-sandbox] [--out dir] [--list]
 *
 * For every task x model x repeat: build a fresh sandbox, seed fixtures, run `omp -p ... --mode=json`, save the raw
 * transcript + parsed trace + metrics, run task.check(), evaluate budgets. See README.md.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeMetrics, evaluateBudget, parseOmpTranscript } from './metrics.mjs';
import { createSandbox, which } from './lib/sandbox.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
export const DEFAULT_MODELS = ['cpr/glm-5.3-flash', 'cpr/deepseek-v4.1-flash', 'cpr/mimo-v2.6-flash'];
const TASKS_DIR = path.join(HERE, 'tasks');

export function parseArgs(argv) {
  const o = { tasks: null, models: DEFAULT_MODELS, repeat: 1, concurrency: 3, timeoutS: 420, json: false, keep: false, out: null, list: false };
  const val = (i, a) => (a.includes('=') ? [a.slice(a.indexOf('=') + 1), i] : [argv[i + 1], i + 1]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const flag = a.split('=')[0];
    let v;
    switch (flag) {
      case '--task': case '--tasks': [v, i] = val(i, a); o.tasks = v.split(',').filter(Boolean); break;
      case '--models': case '--model': [v, i] = val(i, a); o.models = v.split(',').filter(Boolean); break;
      case '--repeat': [v, i] = val(i, a); o.repeat = Math.max(1, Number(v) || 1); break;
      case '--concurrency': [v, i] = val(i, a); o.concurrency = Math.max(1, Number(v) || 1); break;
      case '--timeout-s': [v, i] = val(i, a); o.timeoutS = Math.max(10, Number(v) || 420); break;
      case '--out': [v, i] = val(i, a); o.out = path.resolve(v); break;
      case '--json': o.json = true; break;
      case '--keep-sandbox': o.keep = true; break;
      case '--list': o.list = true; break;
      case '-h': case '--help':
        process.stdout.write('Usage: node evals/blackbox/run.mjs [--task id,..] [--models a,b,c] [--repeat N] [--concurrency N] [--timeout-s N] [--json] [--keep-sandbox] [--out dir] [--list]\n');
        process.exit(0);
        break;
      default: throw new Error(`Unknown flag: ${a}`);
    }
  }
  return o;
}

export async function loadTasks(ids = null, dir = TASKS_DIR) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.startsWith('_')).sort() : [];
  const tasks = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    const t = mod.default || mod.task;
    if (!t?.id) throw new Error(`task file ${f} must export default {id, ...}`);
    tasks.push(t);
  }
  if (!ids) return tasks;
  const missing = ids.filter((id) => !tasks.some((t) => t.id === id));
  if (missing.length) throw new Error(`Unknown task(s): ${missing.join(', ')} (available: ${tasks.map((t) => t.id).join(', ')})`);
  return ids.map((id) => tasks.find((t) => t.id === id));
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_');

function runProcess(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = ''; let stderr = ''; let pending = ''; let timedOut = false;
    const lineTimes = []; // aligned with stdout.split(/\r?\n/)
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      pending += chunk;
      const parts = pending.split(/\r?\n/);
      pending = parts.pop();
      const now = Date.now();
      for (let i = 0; i < parts.length; i += 1) lineTimes.push(now);
    });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, timeoutMs);
    const startedAt = Date.now();
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (pending) lineTimes.push(Date.now());
      resolve({ code, signal, stdout, stderr, lineTimes, timedOut, wallMs: Date.now() - startedAt });
    });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, signal: null, stdout, stderr: `${stderr}\n${err.message}`, lineTimes, timedOut, wallMs: Date.now() - startedAt }); });
  });
}

function writeJson(file, data) { fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`); }

/** Run a single task x model x repeat. Never throws: failures are recorded in the returned record. */
export async function runOne({ task, model, n, runDir, keep = false, timeoutS = 420, models = [model] }) {
  const dir = path.join(runDir, safe(task.id), safe(model), String(n));
  fs.mkdirSync(dir, { recursive: true });
  const rec = { task: task.id, model, n, dir, result: 'fail', reason: null, error: null, metrics: null, budget: null, isolation: null };
  let sb;
  try {
    sb = createSandbox({ repoRoot: REPO_ROOT, models, model, keep });
    if (!sb.hasCprKey) throw new Error('CPR_TENANT_OMP_KEY not found in ~/.fstack/.env');
    await task.fixtures?.(sb);
    sb.snapshotAll();
    const prompt = typeof task.prompt === 'function' ? await task.prompt(sb) : task.prompt;
    const ompArgs = ['-p', '--no-session', '--no-lsp', '--no-title', '--skills=fstack', `--tools=${(task.tools || []).join(',')}`, '--mode=json', `--model=${model}`, prompt];
    const wrapped = sb.wrap(path.join(sb.binDir, 'omp'), ompArgs);
    rec.isolation = sb.isolation;
    fs.writeFileSync(path.join(dir, 'prompt.txt'), `${prompt}\n`);
    writeJson(path.join(dir, 'sandbox.json'), { isolation: sb.isolation, argv: ['omp', ...ompArgs], root: keep ? sb.root : '(deleted)', envKeys: Object.keys(sb.env) });
    const res = await runProcess(wrapped.cmd, wrapped.args, { cwd: sb.workDir, env: sb.env, timeoutMs: timeoutS * 1000 });
    fs.writeFileSync(path.join(dir, 'stdout.jsonl'), res.stdout);
    fs.writeFileSync(path.join(dir, 'stderr.txt'), res.stderr.replaceAll(sb.env.CPR_TENANT_OMP_KEY || '\u0000never', '[redacted]'));
    const trace = parseOmpTranscript(res.stdout, res.lineTimes);
    trace.wallMs = res.wallMs;
    trace.exit = { code: res.code, signal: res.signal, timedOut: res.timedOut };
    writeJson(path.join(dir, 'trace.json'), trace);
    rec.metrics = computeMetrics(trace, task);
    rec.budget = evaluateBudget(rec.metrics, task.budget);
    writeJson(path.join(dir, 'metrics.json'), { metrics: rec.metrics, budget: rec.budget });
    rec.exit = trace.exit;
    rec.finalText = trace.finalText;
    if (res.timedOut) rec.reason = `timeout after ${timeoutS}s`;
    else if (res.code !== 0 && !trace.finalText) rec.reason = `omp exit ${res.code}: ${res.stderr.trim().slice(0, 300)}`;
    else {
      rec.residue = sb.residue();
      try {
        const verdict = await task.check({ ...sb, trace, residue: () => rec.residue, finalText: trace.finalText }, trace);
        if (verdict === false) rec.reason = 'check returned false';
        else if (verdict && typeof verdict === 'object' && verdict.pass === false) rec.reason = verdict.reason || 'check failed';
        else rec.result = 'pass';
      } catch (e) { rec.reason = `check: ${e.message.split('\n')[0]}`; }
      writeJson(path.join(dir, 'residue.json'), rec.residue);
    }
  } catch (e) {
    rec.error = e.stack || String(e);
    rec.reason = rec.reason || `runner error: ${e.message}`;
  } finally {
    try { sb?.close(); } catch { /* ignore */ }
  }
  writeJson(path.join(dir, 'result.json'), rec);
  return rec;
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next; next += 1; results[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function formatMatrix(results, tasks, models) {
  const pct = (a, b) => (b ? `${a}/${b}` : '-');
  const rows = [['task \\ model', ...models]];
  for (const t of tasks) {
    rows.push([t.id, ...models.map((m) => {
      const rs = results.filter((r) => r.task === t.id && r.model === m);
      const ok = rs.filter((r) => r.result === 'pass').length;
      const bud = rs.filter((r) => r.result === 'pass' && r.budget?.pass).length;
      return `${pct(ok, rs.length)} (budget ${pct(bud, rs.length)})`;
    })]);
  }
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows.map((r) => r.map((cell, c) => cell.padEnd(widths[c])).join(' | ')).join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const tasks = await loadTasks(opts.tasks);
  if (opts.list) { for (const t of tasks) process.stdout.write(`${t.id}\n`); return; }
  if (!tasks.length) throw new Error('no tasks found in evals/blackbox/tasks/');
  if (!which('omp')) throw new Error('omp binary not found in PATH');
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const runDir = opts.out || path.join(HERE, 'runs', ts);
  fs.mkdirSync(runDir, { recursive: true });
  const jobs = [];
  for (const task of tasks) for (const model of opts.models) for (let n = 1; n <= opts.repeat; n += 1) jobs.push({ task, model, n });
  const log = (s) => process.stderr.write(`${s}\n`);
  log(`blackbox: ${jobs.length} run(s) -> ${runDir}`);
  const results = await pool(jobs, opts.concurrency, async (j) => {
    const rec = await runOne({ ...j, runDir, keep: opts.keep, timeoutS: opts.timeoutS, models: opts.models });
    log(`  [${rec.result.toUpperCase()}${rec.result === 'pass' && !rec.budget?.pass ? '/over-budget' : ''}] ${j.task.id} ${j.model} #${j.n}${rec.reason ? ` — ${rec.reason}` : ''}`);
    return rec;
  });
  const summary = {
    startedAt: ts, runDir, models: opts.models, tasks: tasks.map((t) => t.id), repeat: opts.repeat,
    total: results.length, passed: results.filter((r) => r.result === 'pass').length,
    withinBudget: results.filter((r) => r.result === 'pass' && r.budget?.pass).length,
    runs: results.map(({ finalText, ...r }) => ({ ...r, finalText: finalText?.slice(0, 500) })),
  };
  writeJson(path.join(runDir, 'results.json'), summary);
  const matrix = formatMatrix(results, tasks, opts.models);
  if (opts.json) { process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`); log(matrix); }
  else process.stdout.write(`\n${matrix}\n\nresults: ${path.join(runDir, 'results.json')}\n`);
  process.exitCode = summary.passed === summary.total ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write(`${e.stack || e}\n`); process.exit(2); });
}
