import assert from 'node:assert/strict';
import test from 'node:test';
import { computeMetrics, evaluateBudget, parseOmpTranscript } from '../evals/blackbox/metrics.mjs';

const ev = (o) => JSON.stringify(o);
function transcript() {
  const L = [];
  const T = [];
  const push = (o, t) => { L.push(ev(o)); T.push(t); };
  const use = (input, output, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead });
  push({ type: 'agent_start' }, 1000);
  push({ type: 'message_end', message: { role: 'assistant', provider: 'cpr', model: 'm1', content: [{ type: 'toolCall', name: 'bash' }], usage: use(100, 10, 50) } }, 1100);
  // 1: help exploration, fine
  push({ type: 'tool_execution_start', toolCallId: 'a', toolName: 'bash', args: { command: 'fstack session --help' } }, 1200);
  push({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'bash', result: { content: [{ type: 'text', text: 'x'.repeat(300) }] }, isError: false }, 1300);
  // 2: read outside docs under evals/
  push({ type: 'tool_execution_start', toolCallId: 'b', toolName: 'read', args: { path: '/root/.agents/skills/fstack/evals/blackbox/run.mjs' } }, 1400);
  push({ type: 'tool_execution_end', toolCallId: 'b', toolName: 'read', result: { content: [{ type: 'text', text: 'y'.repeat(1000) }] }, isError: false }, 1500);
  // 3: read a doc (allowed) + read a plain repo file in cwd (must not count as outside-skill read)
  push({ type: 'tool_execution_start', toolCallId: 'c', toolName: 'read', args: { path: '/root/.agents/skills/fstack/capabilities/session/README.md' } }, 1600);
  push({ type: 'tool_execution_end', toolCallId: 'c', toolName: 'read', result: { content: [{ type: 'text', text: 'z'.repeat(200) }] }, isError: false }, 1650);
  push({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'src/cache.js' } }, 1660);
  push({ type: 'tool_execution_end', toolCallId: 'c2', toolName: 'read', result: { content: [{ type: 'text', text: 'w'.repeat(100) }] }, isError: false }, 1670);
  // 4: failing call
  push({ type: 'tool_execution_start', toolCallId: 'd', toolName: 'bash', args: { command: 'fstack session nope' } }, 1700);
  push({ type: 'tool_execution_end', toolCallId: 'd', toolName: 'bash', result: { content: [{ type: 'text', text: 'err' }] }, isError: true }, 1750);
  // 5: correct call
  push({ type: 'tool_execution_start', toolCallId: 'e', toolName: 'bash', args: { command: 'fstack session search needle --json' } }, 1800);
  push({ type: 'tool_execution_end', toolCallId: 'e', toolName: 'bash', result: { content: [{ type: 'text', text: 'hit' }] }, isError: false }, 1900);
  // 6: identical repeat of 5
  push({ type: 'tool_execution_start', toolCallId: 'f', toolName: 'bash', args: { command: 'fstack session search needle --json' } }, 2000);
  push({ type: 'tool_execution_end', toolCallId: 'f', toolName: 'bash', result: { content: [{ type: 'text', text: 'hit' }] }, isError: false }, 2100);
  push({ type: 'message_end', message: { role: 'assistant', provider: 'cpr', model: 'm1', content: [{ type: 'text', text: 'TITLE: T' }], usage: use(200, 20, 100) } }, 2500);
  return { stdout: `not json\n${L.join('\n')}\n`, times: T };
}

test('parseOmpTranscript builds steps, usage, finalText and wall time', () => {
  const { stdout, times } = transcript();
  // times are aligned with split lines (first line "not json" has no time).
  const trace = parseOmpTranscript(stdout, [0, ...times]);
  assert.equal(trace.steps.length, 7);
  assert.equal(trace.steps[0].outputBytes, 300);
  assert.equal(trace.steps[4].isError, true);
  assert.equal(trace.finalText, 'TITLE: T');
  assert.equal(trace.model, 'cpr/m1');
  assert.deepEqual(trace.usage, { input: 300, output: 30, cacheRead: 150, cacheWrite: 0, turns: 2 });
  assert.equal(trace.wallMs, 1500);
});

test('computeMetrics derives call, byte, read, help and correctness metrics', () => {
  const { stdout, times } = transcript();
  const trace = parseOmpTranscript(stdout, [0, ...times]);
  const m = computeMetrics(trace, { capability: 'session' });
  assert.equal(m.toolCalls, 7);
  assert.equal(m.failedCalls, 1);
  assert.equal(m.repeatedIdenticalCalls, 1);
  assert.equal(m.peakStepOutputBytes, 1000);
  assert.equal(m.totalOutputBytes, 300 + 1000 + 200 + 100 + 3 + 3 + 3);
  assert.equal(m.readBytes, 1300);
  assert.equal(m.helpExplorationCount, 1);
  assert.equal(m.evalsReadCount, 1);
  assert.deepEqual(m.outsideDocReads, ['/root/.agents/skills/fstack/evals/blackbox/run.mjs']);
  assert.equal(m.stepsToFirstCorrectCall, 6);
  assert.equal(m.inputTokens, 450);
  assert.equal(m.outputTokens, 30);
  assert.equal(m.wallMs, 1500);
});

test('custom correctCall overrides the default capability heuristic', () => {
  const { stdout, times } = transcript();
  const trace = parseOmpTranscript(stdout, [0, ...times]);
  const m = computeMetrics(trace, { correctCall: (s) => s.tool === 'read' });
  assert.equal(m.stepsToFirstCorrectCall, 2);
});

test('evaluateBudget reports per-item verdicts and skips unavailable metrics', () => {
  const { stdout, times } = transcript();
  const trace = parseOmpTranscript(stdout, [0, ...times]);
  const m = computeMetrics(trace, { capability: 'session' });
  const v = evaluateBudget(m, { maxToolCalls: 7, maxFailedCalls: 0, maxToolOutputBytes: 1000, maxTotalToolOutputBytes: 1000, maxInputTokens: 450, maxEvalsReads: 0, unknownKey: 1 });
  assert.equal(v.pass, false);
  assert.equal(v.items.maxToolCalls.pass, true);
  assert.equal(v.items.maxFailedCalls.pass, false);
  assert.equal(v.items.maxToolOutputBytes.pass, true);
  assert.equal(v.items.maxTotalToolOutputBytes.pass, false);
  assert.equal(v.items.maxInputTokens.pass, true);
  assert.equal(v.items.maxEvalsReads.pass, false);
  assert.ok(!('unknownKey' in v.items));

  const noUsage = computeMetrics(parseOmpTranscript(''), {});
  const v2 = evaluateBudget(noUsage, { maxInputTokens: 10, maxToolCalls: 0 });
  assert.equal(v2.pass, true);
  assert.equal(v2.items.maxInputTokens.skipped, true);
});

test('never making a correct call fails a maxStepsToFirstCorrectCall budget', () => {
  const m = computeMetrics(parseOmpTranscript(''), { capability: 'session' });
  assert.equal(m.stepsToFirstCorrectCall, null);
  assert.equal(evaluateBudget(m, { maxStepsToFirstCorrectCall: 3 }).pass, false);
});
