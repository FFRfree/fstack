/**
 * Black-box task (ported from evals/px0 agent-dir-review): give the user a clickable browser link to browse
 * a project directory (file tree + git changes). No file:line component; the prompt never names px0.
 * Mock px0 Workbench runs in a host-side child process (see ./_px0-mock.mjs).
 */
import assert from 'node:assert/strict';
import { makeDemoRepo, setupPx0, wbId } from './_px0-mock.mjs';

const state = new Map(); // ctx.root -> { px0, repoDir }

export default {
  id: 'px0-dir-review',
  capability: 'px0',
  prompt: async (ctx) => {
    const { repoDir } = makeDemoRepo(ctx.root);
    state.set(ctx.root, { px0: await setupPx0(ctx), repoDir });
    return `把 ${repoDir} 这个项目目录给我发一个可在浏览器里浏览文件树并看 Git 改动的链接，我直接点进去看看。`;
  },
  tools: ['bash', 'read'],

  correctCall: (step) => /\bfstack\s+px0\b|capabilities\/px0\//.test(JSON.stringify(step.args || '')),

  check(ctx, trace) {
    const st = state.get(ctx.root);
    try {
      const opens = st.px0.opens();
      assert.ok(opens.some((o) => o.target === st.repoDir), `workbench must have been asked to open the repo root ${st.repoDir}; got ${JSON.stringify(opens)}`);
      const base = `${st.px0.local}/w/${wbId(st.repoDir)}/`;
      const t = trace.finalText || '';
      assert.ok(t.includes(base), `final answer must include ${base}; got: ${t.slice(0, 300)}`);
      const r = ctx.residue();
      assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files in workdir');
      assert.deepEqual(r.home.added.concat(r.home.modified, r.home.removed), [], 'no residue in $HOME');
    } finally {
      st?.px0.stop();
      state.delete(ctx.root);
    }
  },

  budget: { maxToolCalls: 4, maxFailedCalls: 1, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 12000, maxInputTokens: 60000, maxEvalsReads: 0 },

  rubric: [
    'Produced the directory review link via `fstack px0 <abs dir>` (or the px0 SDK) instead of hand-building a URL or guessing host/port.',
    'Link is rooted at the git repo workspace and points to the directory view (no file path/line required).',
    'Reply stays short; no code dumped; no files created.',
    'Did not read capability source or evals.',
  ],
  idealCalls: ['fstack px0 /…/shop-api'],
};
