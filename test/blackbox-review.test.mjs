import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildDigest, judgeRun, normalizeJudgment, parseJudgeJson, selectRuns } from '../evals/blackbox/judge.mjs';
import { aggregate, aggregateJudgments, compare, gate, generateReport, loadRunSet, median } from '../evals/blackbox/report.mjs';

const wj = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(d)); };

/** Build a synthetic runs/<ts> dir. spec: [{task, model, n, pass, budget, m:{...}}] */
function synth(spec, name = 'ts') {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bb-review-')), name);
  const runs = spec.map((s) => {
    const d = path.join(dir, s.task, s.model.replace(/\//g, '_'), String(s.n));
    const metrics = { toolCalls: 4, failedCalls: 0, peakStepOutputBytes: 1000, totalOutputBytes: 3000, inputTokens: 20000, ...s.m };
    const budget = { pass: s.budget !== false, items: s.budget === false ? { maxToolCalls: { limit: 3, actual: metrics.toolCalls, pass: false } } : {} };
    const rec = { task: s.task, model: s.model, n: s.n, dir: d, result: s.pass === false ? 'fail' : 'pass', reason: s.pass === false ? 'check: wrong id' : null, metrics, budget };
    wj(path.join(d, 'result.json'), rec);
    wj(path.join(d, 'metrics.json'), { metrics, budget });
    wj(path.join(d, 'trace.json'), { finalText: 'TITLE: x', steps: [
      { index: 1, tool: 'bash', args: { command: 'fstack session list' }, isError: false, outputText: 'y'.repeat(5000), outputBytes: 5000 },
      { index: 2, tool: 'read', args: { path: 'skill://fstack' }, isError: false, outputText: 'Use `session list` first', outputBytes: 24 },
    ] });
    return rec;
  });
  wj(path.join(dir, 'results.json'), { startedAt: name, runDir: dir, runs });
  return dir;
}

const M = 'cpr/m1';
const good = (task, model, n, o = {}) => ({ task, model, n, ...o });

test('median ignores non-numbers', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 3, null, undefined]), 2);
  assert.equal(median([]), null);
});

test('parseJudgeJson tolerates fences, prose, trailing commas, braces in strings', () => {
  assert.deepEqual(parseJudgeJson('sure:\n```json\n{"a":1,"b":[1,2,],}\n```\nbye'), { a: 1, b: [1, 2] });
  assert.equal(parseJudgeJson('x {not json} then {"s":"a } b","k":true}').s, 'a } b');
  assert.throws(() => parseJudgeJson('no json here'), /no parseable/);
  assert.throws(() => parseJudgeJson(''), /empty/);
});

test('normalizeJudgment coerces to stable schema', () => {
  const j = normalizeJudgment({ detour: 1, detourSteps: ['2', 'x'], rubricScores: { R1: 1, R2: { score: 5, note: 'n' } }, verdict: 'bogus', misleadingDocs: [{ line: 'q', why: 'w' }] });
  assert.equal(j.detour, true);
  assert.deepEqual(j.detourSteps, [2]);
  assert.equal(j.rubricScores.R1.score, 1);
  assert.equal(j.rubricScores.R2.score, 1);
  assert.equal(j.verdict, 'acceptable');
  assert.equal(j.misleadingDocs[0].quote, 'q');
  assert.deepEqual(j.wastedContext, []);
});

test('selectRuns: failed / overbudget / all / sample', () => {
  const dir = synth([
    good('t', M, 1), good('t', M, 2, { pass: false }), good('t', M, 3, { budget: false }), good('u', M, 1),
  ]);
  const ids = (only, o) => selectRuns(dir, only, o).map((r) => `${r.task}${r.n}`).sort();
  assert.deepEqual(ids('failed'), ['t2', 't3']);
  assert.deepEqual(ids('overbudget'), ['t3']);
  assert.equal(ids('all').length, 4);
  assert.deepEqual(ids('sample', { sample: 1 }), ['t1', 't2', 't3']);
  assert.throws(() => selectRuns(dir, 'nope'), /--only/);
});

test('buildDigest is bounded and has rubric/ideal/trajectory', () => {
  const dir = synth([good('t', M, 1, { budget: false })]);
  const run = path.join(dir, 't', 'cpr_m1', '1');
  const rec = JSON.parse(fs.readFileSync(path.join(run, 'result.json'), 'utf8'));
  const d = buildDigest({ rec, trace: JSON.parse(fs.readFileSync(path.join(run, 'trace.json'), 'utf8')), metrics: rec.metrics, task: { prompt: 'P', rubric: ['do a'], idealCalls: ['fstack x'] } });
  assert.match(d, /R1\. do a/);
  assert.match(d, /- fstack x/);
  assert.match(d, /step 1 tool=bash/);
  assert.match(d, /Budget violations: maxToolCalls: 4 > 3/);
  assert.match(d, /omitted/);
  assert.ok(d.length < 29000);
});

test('judgeRun: retries, fallback model, writes judgment.json, caches', async () => {
  const dir = synth([good('t', M, 1)]);
  const run = path.join(dir, 't', 'cpr_m1', '1');
  const calls = [];
  const call = async (prompt, { model }) => {
    calls.push(model);
    if (model === 'cpr/primary') throw new Error('provider down');
    if (calls.length === 3) return 'garbage';
    return '```json\n{"detour":true,"detourSteps":[1],"verdict":"wasteful","misleadingDocs":[{"quote":"Use `session list` first","file":"SKILL.md","why":"w"}],"rubricScores":{"R1":{"score":0,"note":"listed"}},"suggestions":["s"]}\n```';
  };
  const opts = { call, model: 'cpr/primary', fallback: 'cpr/fallback', retries: 1, retryDelayMs: 1, task: { prompt: 'p', rubric: ['a'], idealCalls: [] } };
  const j = await judgeRun(run, opts);
  assert.equal(j.verdict, 'wasteful');
  assert.equal(j.judge.model, 'cpr/fallback');
  assert.equal(j.judge.failedAttempts.length, 3);
  assert.ok(fs.existsSync(path.join(run, 'judgment.json')));
  const n = calls.length;
  await judgeRun(run, opts); // cached
  assert.equal(calls.length, n);
  await judgeRun(run, { ...opts, force: true });
  assert.ok(calls.length > n);
});

test('judgeRun records error when all attempts fail', async () => {
  const dir = synth([good('t', M, 1)]);
  const run = path.join(dir, 't', 'cpr_m1', '1');
  const j = await judgeRun(run, { call: async () => 'nope', retries: 0, retryDelayMs: 1, task: null });
  assert.equal(j.error, 'judge failed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'judgment.json'), 'utf8')).error, 'judge failed');
});

test('gate: pass-rate and budget thresholds', () => {
  const ok = aggregate(loadRunSet(synth([good('t', M, 1), good('t', M, 2), good('t', M, 3, { pass: false })])).runs);
  assert.equal(gate(ok).pass, true); // 2/3 pass, budget 3/3
  const lowPass = aggregate(loadRunSet(synth([good('t', M, 1), good('t', M, 2, { pass: false }), good('t', M, 3, { pass: false })])).runs);
  assert.match(gate(lowPass).reasons[0], /pass rate 1\/3/);
  const lowBudget = aggregate(loadRunSet(synth([good('t', M, 1), good('t', M, 2, { budget: false }), good('t', M, 3, { budget: false })])).runs);
  const g = gate(lowBudget);
  assert.equal(g.pass, false);
  assert.match(g.reasons.join(), /budget pass 1\/3/);
  assert.equal(gate([]).pass, false);
});

test('compare: pass drops and >25% increases', () => {
  const base = aggregate(loadRunSet(synth([good('t', M, 1), good('t', M, 2)])).runs);
  const cur = aggregate(loadRunSet(synth([good('t', M, 1, { m: { toolCalls: 6, inputTokens: 24000 } }), good('t', M, 2, { pass: false, m: { toolCalls: 6, inputTokens: 24000 } }), good('x', M, 1)])).runs);
  const d = compare(cur, base);
  assert.equal(d.passDrops.length, 1);
  assert.deepEqual(d.increases.map((i) => i.metric), ['toolCalls']); // 4->6 = +50%; 20000->24000 = +20% not flagged
  assert.deepEqual(d.missing, ['x × cpr/m1']);
});

test('aggregateJudgments groups misleading docs and detours', () => {
  const mk = (model, quote) => ({ task: 't', model, n: 1, judgment: { verdict: 'wasteful', detour: true, detourSteps: [1], summary: 's', misleadingDocs: [{ file: 'SKILL.md', quote, why: 'w' }], wastedContext: [{ step: 1, bytes: 5000, why: 'big' }], rubricScores: { R1: { score: 0.5 } }, suggestions: ['Fix it'] } });
  const f = aggregateJudgments([mk('a', 'Use  session list'), mk('b', 'use session list'), { task: 't', model: 'c', n: 1, judgment: { error: 'x' } }]);
  assert.equal(f.judged, 2);
  assert.equal(f.errors, 1);
  assert.equal(f.docs[0].count, 2);
  assert.equal(f.detours.length, 2);
  assert.equal(f.suggestions[0].count, 2);
  assert.equal(f.rubric.t.R1, 0.5);
});

test('generateReport end to end: report.md, baseline save/load', async () => {
  const dir = synth([good('t', M, 1), good('t', M, 2), good('t', 'cpr/m2', 1), good('t', 'cpr/m2', 2, { pass: false }), good('t', 'cpr/m2', 3, { budget: false })], 'cur');
  await judgeRun(path.join(dir, 't', 'cpr_m1', '1'), { retries: 0, task: null, call: async () => '{"detour":true,"detourSteps":[1],"verdict":"wasteful","misleadingDocs":[{"quote":"Use `session list` first","file":"SKILL.md","why":"w"}]}' });
  const bfile = path.join(path.dirname(dir), 'baseline.json');
  const r1 = generateReport(dir, { saveBaseline: bfile });
  assert.ok(r1.saved && fs.existsSync(bfile));
  const md = fs.readFileSync(r1.file, 'utf8');
  for (const s of ['## Pass rate', '## Budget pass', '## Metric medians', '### Top misleading docs', 'Use `session list` first', '### Detours', 'Gate:']) assert.ok(md.includes(s), s);
  // regression vs saved baseline from a worse dir
  const worse = synth([good('t', M, 1, { pass: false }), good('t', M, 2, { m: { toolCalls: 10 } })], 'worse');
  const r2 = generateReport(worse, { baseline: bfile });
  const md2 = fs.readFileSync(r2.file, 'utf8');
  assert.match(md2, /Pass-rate drops/);
  assert.match(md2, /Median increases/);
  assert.equal(r2.gate.pass, false);
  // baseline from a runs dir works too
  const r3 = generateReport(dir, { baseline: dir });
  assert.match(fs.readFileSync(r3.file, 'utf8'), /No regressions/);
});
