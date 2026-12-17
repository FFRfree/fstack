#!/usr/bin/env node
/**
 * Report generator for black-box runs.
 *
 *   node evals/blackbox/report.mjs <runs/ts> [--baseline <runs/ts|baseline.json>] [--save-baseline <file.json>] [--out report.md]
 *
 * Writes <runs/ts>/report.md (pass matrix, budget matrix, metric medians, judge findings, baseline regressions, gate).
 * Exit code: 0 gate PASS, 1 gate FAIL. Library: `loadRunSet`, `aggregate`, `compare`, `gate`, `renderReport`, `generateReport`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const GATE = { minPassRate: 2 / 3, minBudgetRate: 0.7, regressionRatio: 0.25 };
const METRICS = [['toolCalls', 'calls'], ['failedCalls', 'failed'], ['peakStepOutputBytes', 'peak out B'], ['inputTokens', 'input tok']];
const REGRESS_METRICS = ['toolCalls', 'inputTokens', 'totalOutputBytes'];

const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
export const median = (xs) => {
  const a = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((p, q) => p - q);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, '_');
const uniq = (xs) => [...new Set(xs)];

/** Load results + per-run judgments from a runs/<ts> dir. */
export function loadRunSet(dir) {
  const res = readJson(path.join(dir, 'results.json'));
  if (!res?.runs) throw new Error(`no results.json with runs in ${dir}`);
  const runs = res.runs.map((r) => {
    const local = path.join(dir, safeName(r.task), safeName(r.model), String(r.n));
    const d = fs.existsSync(local) ? local : r.dir;
    return { ...r, dir: d, judgment: readJson(path.join(d || '', 'judgment.json')) };
  });
  return { dir, startedAt: res.startedAt, runs };
}

/** Per task×model cells + totals. */
export function aggregate(runs) {
  const cells = {};
  for (const r of runs) {
    const k = `${r.task}\u0000${r.model}`;
    const c = (cells[k] ||= { task: r.task, model: r.model, total: 0, passed: 0, budgetPassed: 0, vals: {} });
    c.total += 1;
    if (r.result === 'pass') c.passed += 1;
    if (r.budget?.pass === true) c.budgetPassed += 1;
    for (const m of new Set([...METRICS.map((x) => x[0]), ...REGRESS_METRICS])) (c.vals[m] ||= []).push(r.metrics?.[m]);
  }
  return Object.values(cells).map(({ vals, ...c }) => ({ ...c, medians: Object.fromEntries(Object.entries(vals).map(([m, v]) => [m, median(v)])) }))
    .sort((a, b) => a.task.localeCompare(b.task) || a.model.localeCompare(b.model));
}

export function makeBaseline(runSet) {
  return { version: 1, savedAt: new Date().toISOString(), source: path.basename(runSet.dir), cells: aggregate(runSet.runs) };
}

export function loadBaselineCells(p) {
  const abs = path.resolve(p);
  if (fs.statSync(abs).isDirectory()) return { label: path.basename(abs), cells: aggregate(loadRunSet(abs).runs) };
  const j = readJson(abs);
  if (!j?.cells) throw new Error(`baseline ${p} has no "cells"`);
  return { label: `${path.basename(abs)} (${j.source || j.savedAt || '?'})`, cells: j.cells };
}

/** Regression diff: pass-rate drops and median increases > ratio. */
export function compare(cur, base, ratio = GATE.regressionRatio) {
  const bmap = new Map(base.map((c) => [`${c.task}\u0000${c.model}`, c]));
  const out = { passDrops: [], increases: [], missing: [] };
  for (const c of cur) {
    const b = bmap.get(`${c.task}\u0000${c.model}`);
    if (!b) { out.missing.push(`${c.task} × ${c.model}`); continue; }
    const pr = c.total ? c.passed / c.total : 0; const bpr = b.total ? b.passed / b.total : 0;
    if (pr < bpr - 1e-9) out.passDrops.push({ task: c.task, model: c.model, from: bpr, to: pr, fromN: `${b.passed}/${b.total}`, toN: `${c.passed}/${c.total}` });
    for (const m of REGRESS_METRICS) {
      const x = c.medians?.[m]; const y = b.medians?.[m];
      if (typeof x === 'number' && typeof y === 'number' && y > 0 && x > y * (1 + ratio)) out.increases.push({ task: c.task, model: c.model, metric: m, from: y, to: x, pct: Math.round((x / y - 1) * 100) });
    }
  }
  return out;
}

/** Gate: per task×model pass rate >= 2/3, and per model budget-pass rate >= 70% (over all of that model's runs). */
export function gate(cells) {
  const reasons = [];
  for (const c of cells) if (c.total && c.passed / c.total < GATE.minPassRate - 1e-9) reasons.push(`pass rate ${c.passed}/${c.total} < 2/3 for ${c.task} × ${c.model}`);
  const byModel = {};
  for (const c of cells) { const m = (byModel[c.model] ||= { total: 0, ok: 0 }); m.total += c.total; m.ok += c.budgetPassed; }
  for (const [model, m] of Object.entries(byModel)) if (m.total && m.ok / m.total < GATE.minBudgetRate - 1e-9) reasons.push(`budget pass ${m.ok}/${m.total} (${Math.round((100 * m.ok) / m.total)}%) < 70% for ${model}`);
  if (!cells.length) reasons.push('no runs');
  return { pass: reasons.length === 0, reasons, byModel };
}

/** Aggregate judge findings across runs. */
export function aggregateJudgments(runs) {
  const judged = runs.filter((r) => r.judgment && !r.judgment.error);
  const docs = new Map(); const detours = []; const verdicts = {}; const sugg = new Map(); const rubric = {}; const wasted = [];
  for (const r of judged) {
    const j = r.judgment;
    verdicts[j.verdict] = (verdicts[j.verdict] || 0) + 1;
    for (const d of j.misleadingDocs || []) {
      const key = `${d.file || '?'}\u0000${(d.quote || '').toLowerCase().replace(/\s+/g, ' ').slice(0, 120)}`;
      const e = docs.get(key) || { file: d.file || '?', quote: d.quote, count: 0, whys: [], models: new Set() };
      e.count += 1; e.models.add(r.model); if (d.why && e.whys.length < 2) e.whys.push(d.why);
      docs.set(key, e);
    }
    if (j.detour) detours.push({ task: r.task, model: r.model, n: r.n, steps: j.detourSteps || [], summary: j.summary });
    for (const w of j.wastedContext || []) wasted.push({ task: r.task, model: r.model, ...w });
    for (const s of j.suggestions || []) { const k = s.toLowerCase().trim(); const e = sugg.get(k) || { text: s, count: 0 }; e.count += 1; sugg.set(k, e); }
    for (const [k, v] of Object.entries(j.rubricScores || {})) if (typeof v?.score === 'number') ((rubric[r.task] ||= {})[k] ||= []).push(v.score);
  }
  return {
    judged: judged.length, errors: runs.filter((r) => r.judgment?.error).length, verdicts, detours,
    docs: [...docs.values()].sort((a, b) => b.count - a.count).map((d) => ({ ...d, models: [...d.models] })),
    suggestions: [...sugg.values()].sort((a, b) => b.count - a.count),
    wasted: wasted.sort((a, b) => b.bytes - a.bytes),
    rubric: Object.fromEntries(Object.entries(rubric).map(([t, rs]) => [t, Object.fromEntries(Object.entries(rs).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]))])),
  };
}

const esc = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const fmt = (n) => (n == null ? '–' : Number.isInteger(n) ? String(n) : n.toFixed(1));
const pct = (a, b) => (b ? `${a}/${b}` : '–');
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n');

export function renderReport({ runSet, cells, gateResult, baseline, diff, findings }) {
  const tasks = uniq(cells.map((c) => c.task)); const models = uniq(cells.map((c) => c.model));
  const get = (t, m) => cells.find((c) => c.task === t && c.model === m);
  const L = [];
  const total = runSet.runs.length;
  L.push(`# Black-box eval report — ${path.basename(runSet.dir)}`, '');
  L.push(`**Gate: ${gateResult.pass ? 'PASS ✅' : 'FAIL ❌'}** — ${total} runs, ${runSet.runs.filter((r) => r.result === 'pass').length} passed, ${runSet.runs.filter((r) => r.budget?.pass === true).length} within budget.`);
  L.push(`Gate rule: every task×model pass rate ≥ 2/3 and every model's budget pass ≥ 70%.`);
  if (!gateResult.pass) L.push('', ...gateResult.reasons.map((r) => `- ${r}`));
  L.push('', '## Pass rate (task × model)', '', table(['task', ...models], tasks.map((t) => [t, ...models.map((m) => { const c = get(t, m); return c ? pct(c.passed, c.total) : '–'; })])));
  L.push('', '## Budget pass (task × model)', '', table(['task', ...models], tasks.map((t) => [t, ...models.map((m) => { const c = get(t, m); return c ? pct(c.budgetPassed, c.total) : '–'; })])));
  L.push('', '## Metric medians', '', table(['task', 'model', ...METRICS.map((x) => x[1])], cells.map((c) => [c.task, c.model, ...METRICS.map(([k]) => fmt(c.medians[k]))])));
  const failing = runSet.runs.filter((r) => r.result !== 'pass');
  const over = runSet.runs.filter((r) => r.result === 'pass' && r.budget?.pass === false);
  if (failing.length || over.length) {
    L.push('', '## Failing / over-budget runs', '');
    L.push(table(['task', 'model', '#', 'status', 'detail'], [
      ...failing.map((r) => [r.task, r.model, r.n, 'FAIL', r.reason || '']),
      ...over.map((r) => [r.task, r.model, r.n, 'over budget', Object.entries(r.budget.items || {}).filter(([, v]) => v.pass === false).map(([k, v]) => `${k} ${v.actual}>${v.limit}`).join('; ')]),
    ]));
  }
  L.push('', '## Judge findings', '');
  if (!findings.judged) L.push(findings.errors ? `_No successful judgments (${findings.errors} judge error(s))._` : '_No judgments found. Run `node evals/blackbox/judge.mjs <runs/ts> --only all` first._');
  else {
    L.push(`${findings.judged} run(s) judged${findings.errors ? `, ${findings.errors} judge error(s)` : ''}. Verdicts: ${Object.entries(findings.verdicts).map(([k, v]) => `${k}=${v}`).join(', ')}.`);
    L.push('', '### Top misleading docs', '');
    L.push(findings.docs.length ? table(['×', 'file', 'quote', 'why', 'models'], findings.docs.slice(0, 10).map((d) => [d.count, d.file, `“${d.quote}”`, d.whys[0] || '', d.models.join(', ')])) : '_None reported._');
    L.push('', '### Detours', '');
    L.push(findings.detours.length ? table(['task', 'model', '#', 'steps', 'summary'], findings.detours.map((d) => [d.task, d.model, d.n, d.steps.join(','), d.summary])) : '_None reported._');
    if (findings.wasted.length) L.push('', '### Largest wasted context', '', table(['task', 'model', 'step', 'bytes', 'why'], findings.wasted.slice(0, 8).map((w) => [w.task, w.model, w.step, w.bytes, w.why])));
    const rt = Object.entries(findings.rubric);
    if (rt.length) L.push('', '### Mean rubric scores (0–1)', '', table(['task', 'scores'], rt.map(([t, s]) => [t, Object.entries(s).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(' ')])));
    if (findings.suggestions.length) L.push('', '### Suggestions', '', ...findings.suggestions.slice(0, 10).map((s) => `- (${s.count}×) ${s.text}`));
  }
  L.push('', `## Regression vs baseline${baseline ? ` — ${baseline.label}` : ''}`, '');
  if (!baseline) L.push('_No baseline given (`--baseline <runs/ts|baseline.json>`)._');
  else {
    const none = !diff.passDrops.length && !diff.increases.length;
    L.push(none ? 'No regressions (no pass-rate drops, no median increases > 25%).' : '');
    if (diff.passDrops.length) L.push('**Pass-rate drops**', '', table(['task', 'model', 'baseline', 'now'], diff.passDrops.map((d) => [d.task, d.model, d.fromN, d.toN])), '');
    if (diff.increases.length) L.push('**Median increases > 25%**', '', table(['task', 'model', 'metric', 'baseline', 'now', 'Δ'], diff.increases.map((d) => [d.task, d.model, d.metric, fmt(d.from), fmt(d.to), `+${d.pct}%`])), '');
    if (diff.missing.length) L.push(`Not in baseline: ${diff.missing.join(', ')}`);
  }
  return `${L.join('\n')}\n`;
}

export function generateReport(dir, { baseline: basePath, saveBaseline, out } = {}) {
  const runSet = loadRunSet(dir);
  const cells = aggregate(runSet.runs);
  const gateResult = gate(cells);
  const baseline = basePath ? loadBaselineCells(basePath) : null;
  const diff = baseline ? compare(cells, baseline.cells) : null;
  const findings = aggregateJudgments(runSet.runs);
  const md = renderReport({ runSet, cells, gateResult, baseline, diff, findings });
  const file = out ? path.resolve(out) : path.join(dir, 'report.md');
  fs.writeFileSync(file, md);
  let saved = null;
  if (saveBaseline) { saved = path.resolve(saveBaseline); fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, `${JSON.stringify(makeBaseline(runSet), null, 2)}\n`); }
  return { file, saved, gate: gateResult, diff, findings };
}

function main() {
  const argv = process.argv.slice(2); const o = {}; let dir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]; const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a; const val = () => (eq > 0 ? a.slice(eq + 1) : argv[++i]);
    if (flag === '--baseline') o.baseline = val();
    else if (flag === '--save-baseline') o.saveBaseline = val();
    else if (flag === '--out') o.out = val();
    else if (flag === '-h' || flag === '--help') { process.stdout.write('Usage: node evals/blackbox/report.mjs <runs/ts> [--baseline <runs/ts|baseline.json>] [--save-baseline <file.json>] [--out report.md]\n'); return; }
    else if (!a.startsWith('-')) dir = path.resolve(a);
    else throw new Error(`Unknown flag: ${a}`);
  }
  if (!dir) throw new Error('missing <runs/ts> directory');
  const r = generateReport(dir, o);
  process.stdout.write(`gate: ${r.gate.pass ? 'PASS' : 'FAIL'}\n${r.gate.reasons.map((x) => `  - ${x}`).join('\n')}${r.gate.reasons.length ? '\n' : ''}report: ${r.file}\n${r.saved ? `baseline saved: ${r.saved}\n` : ''}`);
  process.exitCode = r.gate.pass ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { process.stderr.write(`${e.stack || e}\n`); process.exit(2); }
}
