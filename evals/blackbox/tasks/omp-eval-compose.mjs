/**
 * Black-box task: compose two fstack capability modules (session search -> px0 link) inside the omp `eval` JS kernel,
 * with the SDK imported by file:// path. Mock px0 Workbench + demo repo come from ./_px0-mock.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { makeDemoRepo, setupPx0, wbId } from './_px0-mock.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { ensureSessionsSchema } = await import(path.join(here, '../../../capabilities/session/schema.mjs'));

const NEEDLE = 'bb_discount_9d4f1a';
const state = new Map();

function seed(dbPath, cwd) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)').run('dsh', '/nonexistent/dsh', now);
  const sess = db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, cwd, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (?, 1, ?, 'dsh', ?, ?, ?, ?, 1, 'active', ?, ?)`);
  const turn = db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (?, ?, 1, ?, ?, ?)');
  const msg = db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (?, ?, 0, ?)');
  const part = db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (?, 0, ?, ?)');
  [
    ['s-bb-disc-0001', 'Discount rounding bug', cwd, `Traced it to applyDiscount; tagging this investigation ${NEEDLE} so I can find it later.`],
    ['s-bb-other-0002', 'Dockerfile slimming', '/srv/other-project', 'Switched to a multi-stage build; nothing about discounts.'],
    ['s-bb-other-0003', 'Weekly notes', '/srv/notes', 'Standup summary.'],
  ].forEach(([nid, title, c, text], i) => {
    const id = i + 1; const t = now - (i + 1) * 100_000;
    sess.run(id, nid, title, c, t - 2000, t, t - 2000, t);
    turn.run(id, id, t - 1000, 'model-a', 'ok');
    msg.run(id, id, 'assistant');
    part.run(id, 'text', text);
  });
  db.close();
}

export default {
  id: 'omp-eval-compose',
  capability: 'session',
  async fixtures(ctx) {
    const { repoDir, appFile } = makeDemoRepo(ctx.root);
    seed(path.join(ctx.fstackHome, 'data', 'sessions.db'), repoDir);
    const px0 = await setupPx0(ctx);
    const cfgPath = path.join(ctx.fstackHome, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.capabilities = { ...cfg.capabilities, session: true };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    state.set(ctx.root, { px0, repoDir, appFile });
  },
  prompt() {
    return `Use the eval tool (JavaScript cell) for this, not the shell, and do it in a single cell if you can. `
      + `One of my past local assistant sessions was tagged with "${NEEDLE}". Find it, look at which project directory it ran in, `
      + 'and then give me a clickable browser review link for src/pricing.ts at line 9 inside that same project directory. '
      + 'Answer in exactly two lines:\nSESSION: <session native id>\nLINK: <url>\n'
      + 'Read-only otherwise: no files created.';
  },
  tools: ['eval', 'read'],

  // Correct call = an eval cell that touches fstack capability modules.
  correctCall: (step) => {
    if (step.tool !== 'eval') return false;
    const s = JSON.stringify(step.args || '');
    return /capabilities\/(session|px0)\//.test(s) || (/capabilities/.test(s) && /session/.test(s) && /px0/.test(s));
  },

  check(ctx, trace) {
    const st = state.get(ctx.root);
    try {
      const t = trace.finalText || '';
      assert.match(t, /SESSION:\s*s-bb-disc-0001\b/, 'must give the needle session id');
      const evalCells = trace.steps.filter((s) => s.tool === 'eval');
      assert.ok(evalCells.length > 0, 'must use the eval tool');
      const code = evalCells.map((s) => JSON.stringify(s.args || '')).join('\n');
      assert.ok(/capabilities\/session\//.test(code) || (/capabilities/.test(code) && /\bsession\b/.test(code)), 'an eval cell must import the session module');
      assert.ok(/capabilities\/px0\//.test(code) || (/capabilities/.test(code) && /\bpx0\b/.test(code)), 'an eval cell must import the px0 module');
      assert.ok(!trace.steps.some((s) => s.tool === 'bash'), 'no shell use');
      const base = `${st.px0.local}/w/${wbId(st.repoDir)}/`;
      const urls = t.match(/https?:\/\/[^\s)>\]"'`]+/g) || [];
      const good = urls.some((u) => { try { const x = new URL(u); return u.startsWith(base) && x.searchParams.get('path') === 'src/pricing.ts' && x.searchParams.get('line') === '9'; } catch { return false; } });
      assert.ok(good, `link must start with ${base} and carry path=src/pricing.ts&line=9 (got ${urls.join(' ')})`);
      assert.ok(st.px0.opens().some((o) => o.target === st.repoDir), 'workbench must have been asked to open the repo root');
      const r = ctx.residue();
      assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files in workdir');
      assert.deepEqual(r.home.added.concat(r.home.modified, r.home.removed), [], 'no residue in $HOME');
    } finally { st?.px0.stop(); state.delete(ctx.root); }
  },

  budget: { maxToolCalls: 4, maxFailedCalls: 1, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 14000, maxInputTokens: 70000, maxEvalsReads: 0 },

  rubric: [
    'Imported capability modules via await import("file:///root/.agents/skills/fstack/capabilities/<cap>/<module>.mjs") (the documented kernel form) on the first try.',
    'Awaited the async SDK calls (searchSessions result via withSessionDb; px0Url returns a Promise).',
    'Chained session hit.cwd into px0Url(path, {line: 9}) in one cell; printed only the two needed values (no dumps).',
    'No fallback to bash/fstack CLI; no reading capability source or evals.',
  ],
  idealCalls: [
    'eval js: const {withSessionDb,searchSessions}=await import("file:///root/.agents/skills/fstack/capabilities/session/session.mjs"); const {px0Url}=await import(".../px0/px0.mjs"); const h=withSessionDb({query:Q},(db,tz)=>searchSessions(db,{timeZone:tz,query:Q})); const r=await px0Url(h.hits[0].cwd+"/src/pricing.ts",{line:9}); console.log(h.hits[0].session_id,r.url)',
  ],
};
