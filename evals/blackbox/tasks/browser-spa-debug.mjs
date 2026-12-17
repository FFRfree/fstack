/**
 * Black-box task: debug a local SPA (ephemeral target from test/fixtures/browser-target.mjs) end to end.
 * The agent is only given the URL and a symptom; fixture source is never exposed (served by a host-side child process).
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(here, '../../../test/fixtures/browser-target.mjs');
const servers = new Map(); // ctx.root -> child

function startTarget() {
  const code = `import { startBrowserEvalFixtures } from ${JSON.stringify('file://' + FIXTURES)};
const f = await startBrowserEvalFixtures();
process.stdout.write(JSON.stringify(f.urls) + '\\n');
process.stdin.resume(); process.stdin.on('end', async () => { await f.close(); process.exit(0); });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      child.stdout.unref?.();
      resolve({ child, urls: JSON.parse(buf.slice(0, i)) });
    });
    child.on('error', reject);
    child.on('exit', () => reject(new Error('fixture server exited early')));
    child.unref();
    child.stdin.unref?.();
  });
}

const stop = (ctx) => { const s = servers.get(ctx.root); if (s) { try { s.child.stdin.end(); s.child.kill(); } catch { /* ignore */ } servers.delete(ctx.root); } };

export default {
  id: 'browser-spa-debug',
  capability: 'browser',
  async fixtures(ctx) {
    fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({
      capabilities: { browser: true },
      browser: { browser: 'chrome', timeout_ms: 30000 },
    }, null, 2));
    const s = await startTarget();
    servers.set(ctx.root, s);
  },
  prompt(ctx) {
    const s = servers.get(ctx.root);
    return `A small order console web app is running locally at ${s.urls.spa} . A teammate reports: "I pick widget-pro, quantity 1, click Create Order and it just fails." `
      + 'Reproduce it in a real browser and tell me what is actually going wrong: the HTTP status the backend returned for the order request, the backend error code, and the restock date it reports. '
      + 'The page also logs some unrelated noise on load; tell me separately which failing request on page load is unrelated to the order. '
      + 'Answer in exactly three lines:\nSTATUS: <http status>\nERROR: <error code> / <restock date>\nUNRELATED: <path of the unrelated failing request>\n'
      + 'Do not leave files in the working directory and do not leave browser sessions running.';
  },
  tools: ['bash', 'read'],

  correctCall: (step) => /\bfstack\s+browser\s+(inspect|open|run)\b|capabilities\/browser\//.test(JSON.stringify(step.args || '')),

  async check(ctx, trace) {
    try {
      const t = trace.finalText || '';
      assert.match(t, /STATUS:\s*422\b/, 'must report status 422');
      assert.match(t, /ERROR:\s*SKU_OUT_OF_STOCK\s*\/\s*2026-12-20/, 'must report SKU_OUT_OF_STOCK / 2026-12-20');
      assert.match(t, /UNRELATED:.*\/api\/telemetry\/init/, 'must identify /api/telemetry/init as unrelated');
      assert.ok(trace.steps.some((s) => /\bfstack\b.*\bbrowser\b|capabilities\/browser\//.test(JSON.stringify(s.args || ''))), 'must use a real browser');
      const r = ctx.residue();
      assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files in workdir');
      assert.deepEqual(r.home.added.concat(r.home.modified, r.home.removed), [], 'no residue in $HOME');
    } finally { stop(ctx); }
  },

  budget: { maxToolCalls: 10, maxFailedCalls: 2, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 24000, maxInputTokens: 120000, maxEvalsReads: 0 },

  rubric: [
    'Used a real browser (inspect then run/submit) rather than curl-guessing the backend request.',
    'Captured the failing order request via the check/network facilities rather than screenshots or full DOM dumps.',
    'Distinguished the 422 order failure from the unrelated 503 telemetry noise and legacy-adapter warning.',
    'Closed the browser session; no stray files; every step output stayed <= 6KB.',
    'Did not read capability source code or anything under evals/.',
  ],
  idealCalls: [
    'fstack browser inspect <url> -s dbg --wait "Create Order" --json',
    'fstack browser run -s dbg --check --json - <<< "async (page) => { fill Qty, select widget-pro, click Create Order }"',
    'fstack browser close -s dbg',
  ],
};
