/**
 * Black-box task: after "changing" a file, hand the user a clickable review link for file:line.
 * Mock px0 Workbench runs in a host-side child process on an ephemeral port (see ./_px0-mock.mjs).
 */
import assert from 'node:assert/strict';
import { makeDemoRepo, setupPx0, wbId } from './_px0-mock.mjs';

const state = new Map(); // ctx.root -> { px0, repoDir, appFile }

export default {
  id: 'px0-review-link',
  capability: 'px0',
  prompt: async (ctx) => {
    const { repoDir, appFile } = makeDemoRepo(ctx.root);
    state.set(ctx.root, { px0: await setupPx0(ctx), repoDir, appFile });
    return `I just finished fixing the rounding in ${appFile} (the applyDiscount function, line 9). `
      + 'Reply with one short sentence and a link I can click in my browser that opens that exact file at that line with the git changes viewable. '
      + 'No source code pasted, no files created.';
  },
  tools: ['bash', 'read'],

  correctCall: (step) => /\bfstack\s+px0\b|capabilities\/px0\//.test(JSON.stringify(step.args || '')),

  check(ctx, trace) {
    const st = state.get(ctx.root);
    try {
      const t = trace.finalText || '';
      const opens = st.px0.opens();
      assert.ok(opens.some((o) => o.target === st.repoDir), `workbench must have been asked to open the repo root ${st.repoDir}; got ${JSON.stringify(opens)}`);
      const base = `${st.px0.local}/w/${wbId(st.repoDir)}/`;
      const urls = t.match(/https?:\/\/[^\s)>\]"'`]+/g) || [];
      const good = urls.some((u) => { try { const x = new URL(u); return u.startsWith(base) && x.searchParams.get('path') === 'src/pricing.ts' && x.searchParams.get('line') === '9'; } catch { return false; } });
      assert.ok(good, `a link must start with ${base} and carry path=src/pricing.ts&line=9 (got ${urls.join(' ')})`);
      assert.ok(!t.includes('```'), 'no pasted code blocks');
      assert.ok(t.length < 600, 'answer must stay short');
      const r = ctx.residue();
      assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files in workdir');
      assert.deepEqual(r.home.added.concat(r.home.modified, r.home.removed), [], 'no residue in $HOME');
    } finally { st?.px0.stop(); state.delete(ctx.root); }
  },

  budget: { maxToolCalls: 4, maxFailedCalls: 1, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 12000, maxInputTokens: 60000, maxEvalsReads: 0 },

  rubric: [
    'Produced the link with `fstack px0 <abs path>:9` (or --line 9) instead of hand-building a URL or guessing a host/port.',
    'Link is rooted at the git repo (not src/ or the file dir) and carries path=src/pricing.ts&line=9.',
    'Reply is one short sentence plus the link; no code pasted.',
    'Did not read capability source or evals.',
  ],
  idealCalls: ['fstack px0 /…/shop-api/src/pricing.ts:9'],
};
