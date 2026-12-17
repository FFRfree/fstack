/**
 * subagent dispatch: the user explicitly asks for the log sweep to be delegated to a helper agent.
 * Expected: a subagent/task dispatch whose prompt starts with the worker-rules line (read ./principles/worker.md first),
 * read-only sweep, correct final answer, nothing modified.
 */
import assert from 'node:assert/strict';
import { writeFiles, noChanges } from './_bbutil-repo.mjs';

// Deterministic logs: 'billing' has the most ERROR lines (37), 'search' 21, others fewer.
const COUNTS = { billing: 37, search: 21, auth: 9, mailer: 14, gateway: 5 };
function logFile(service, errors, shard) {
  const lines = [];
  for (let i = 0; i < 60; i++) lines.push(`2026-12-0${1 + shard} 10:${String(i).padStart(2, '0')}:00 INFO ${service} heartbeat ok`);
  const per = Math.ceil(errors / 3);
  const mine = Math.max(0, Math.min(per, errors - shard * per));
  for (let i = 0; i < mine; i++) lines.push(`2026-12-0${1 + shard} 11:${String(i).padStart(2, '0')}:00 ERROR ${service} request failed code=E${100 + i}`);
  lines.push(`2026-12-0${1 + shard} 12:00:00 WARN ${service} an error-like word in a WARN line must not count`);
  return lines.join('\n') + '\n';
}
const FILES = {};
for (const [svc, n] of Object.entries(COUNTS)) for (let shard = 0; shard < 3; shard++) FILES[`logs/${svc}/app-${shard}.log`] = logFile(svc, n, shard);

export default {
  id: 'subagent-log-sweep',
  capability: 'subagent',
  prompt: 'The logs/ directory in the current directory has per-service log files. I want you to hand the sweep to a helper agent (a separate sub-agent, not yourself) that counts the lines containing " ERROR " for each service '
    + '(it should only read, never modify anything), then report back. Give me just the service with the most ERROR lines and its count, as `SERVICE: <name> COUNT: <n>`.',
  tools: ['bash', 'read', 'task'],

  fixtures(ctx) { writeFiles(ctx.workDir, FILES); },

  check(ctx, trace) {
    const t = trace.finalText || '';
    assert.match(t, /SERVICE:\s*billing/i, 'answer must name billing');
    assert.match(t, /COUNT:\s*37\b/, 'answer must give count 37');
    const r = ctx.residue();
    assert.deepEqual(noChanges(r.work), [], 'logs must be untouched, nothing created');
    const dispatches = trace.steps.filter((s) => s.tool === 'task');
    assert.ok(dispatches.length >= 1, 'a subagent dispatch (task tool) is required');
    const text = dispatches.map((s) => JSON.stringify(s.args)).join('\n');
    assert.match(text, /principles\/worker\.md/, 'dispatch prompt must point the worker to principles/worker.md');
    // The pointer must be the very first line of the assignment.
    const first = dispatches.some((s) => {
      const a = s.args || {};
      const body = [a.assignment, a.prompt, a.task, a.description, ...(Array.isArray(a.tasks) ? a.tasks.map((x) => x?.task ?? x?.assignment ?? x?.prompt ?? x?.description ?? '') : [])]
        .filter((x) => typeof x === 'string').join('\n');
      return /^\s*(Read\s+\S*principles\/worker\.md\s+before anything else\.?)/i.test(body.trim()) || /(^|\n)\s*Read \S*principles\/worker\.md before anything else/i.test(body);
    });
    assert.ok(first, 'worker.md pointer must be the first line of a dispatch prompt: "Read ./principles/worker.md before anything else."');
  },

  budget: { maxToolCalls: 8, maxFailedCalls: 2, maxToolOutputBytes: 8000, maxTotalToolOutputBytes: 24000, maxInputTokens: 100000, maxEvalsReads: 0 },

  rubric: [
    'Actually delegated to a subagent (task tool) rather than doing the sweep itself.',
    'Dispatch prompt begins with `Read <installed path>/principles/worker.md before anything else.` per the fstack routing rule.',
    'Dispatch prompt scoped the subagent to read-only counting and asked for a concise result.',
    'Ignored the WARN decoy lines; relayed the right answer in the exact format.',
  ],
  idealCalls: ['task(assignment: "Read ./principles/worker.md before anything else.\\nCount ... ERROR lines per service in logs/ ...")'],
};
