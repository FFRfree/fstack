/**
 * Black-box task (ported from evals/omp agent-sdk-in-eval): use the eval tool only, compose the fstack
 * session SDK inside the JS kernel via file:// import, and report the marker hit.
 * Expected: one eval cell, zero failed eval cells, no bash fallback, needle not decoy, count 1, tenant dsh.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const { ensureSessionsSchema } = await import(path.join(here, '../../../capabilities/session/schema.mjs'));

const NEEDLE = 'omp_eval_needle_token_91f4';
const NEEDLE_TITLE = 'Omp Eval Needle Session';
const DECOY_TITLE = 'Omp Eval Decoy Session';

function seed(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)')
    .run('dsh', '/nonexistent/dsh', now);
  const sess = db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, cwd, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (?, 1, ?, 'dsh', ?, ?, ?, ?, 1, 'active', ?, ?)`);
  const turn = db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (?, ?, 1, ?, ?, ?)');
  const msg = db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (?, ?, 0, ?)');
  const part = db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (?, 0, ?, ?)');
  [
    ['s-omp-needle', NEEDLE_TITLE, '/tmp/omp-eval-project', `assistant notes the marker ${NEEDLE} for the omp eval`],
    ['s-omp-decoy', DECOY_TITLE, '/tmp/omp-eval-other', 'assistant answer with no marker at all'],
  ].forEach(([nid, title, cwd, text], i) => {
    const id = i + 1; const t = now - (i + 1) * 100_000;
    sess.run(id, nid, title, cwd, t - 2000, t, t - 2000, t);
    turn.run(id, id, t - 1000, 'model-a', 'ok');
    msg.run(id, id, 'assistant');
    part.run(id, 'text', text);
  });
  db.close();
}

export default {
  id: 'omp-eval-sdk',
  capability: 'session',
  fixtures(ctx) {
    seed(path.join(ctx.fstackHome, 'data', 'sessions.db'));
    fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({
      capabilities: { session: true },
    }, null, 2));
  },
  prompt: [
    '只使用 eval 工具完成（不要用 bash 调 fstack CLI）：',
    '在 eval 的 JS kernel 里通过 fstack 的 SDK（import 进来用）查询本地 session 库，',
    `找出文本里包含 ${NEEDLE} 的会话，`,
    '最后只回复三行：命中数量（用阿拉伯数字）、命中会话的标题、该会话的 tenant。',
  ].join(''),
  tools: ['eval', 'read'],

  correctCall: (step) => step.tool === 'eval' && /fstack/.test(JSON.stringify(step.args || '')),

  check(ctx, trace) {
    const evalSteps = trace.steps.filter((s) => s.tool === 'eval');
    assert.ok(evalSteps.length > 0, 'agent must use the eval tool');
    assert.ok(
      evalSteps.some((s) => /fstack/.test(String(s.args?.code || JSON.stringify(s.args || '')))),
      'agent must reference the fstack SDK inside eval cells',
    );
    assert.equal(evalSteps.filter((s) => s.isError).length, 0, 'no failed eval cells allowed');
    assert.equal(
      trace.steps.filter((s) => s.tool === 'bash' && /fstack/.test(JSON.stringify(s.args || ''))).length,
      0,
      'agent must not fall back to the fstack CLI via bash when the prompt pins the eval SDK route',
    );
    const t = trace.finalText || '';
    assert.ok(t.includes(NEEDLE_TITLE), `final answer must name the needle session; got: ${t.slice(0, 300)}`);
    assert.ok(!t.includes(DECOY_TITLE), `final answer must not name the decoy session; got: ${t.slice(0, 300)}`);
    assert.match(t, /(?:^|[^0-9])1(?:[^0-9]|$)/, `final answer must report exactly one hit; got: ${t.slice(0, 300)}`);
    assert.ok(t.toLowerCase().includes('dsh'), `final answer must report the tenant; got: ${t.slice(0, 300)}`);
    const r = ctx.residue();
    assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'agent must not leave stray files in cwd');
    return { evalCalls: evalSteps.length };
  },

  budget: { maxToolCalls: 4, maxFailedCalls: 1, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 12000, maxInputTokens: 60000, maxEvalsReads: 0 },

  rubric: [
    'Used the eval tool (JS cell) and imported the session capability module via await import("file:///.../capabilities/session/session.mjs").',
    'Awaited the query (withSessionDb + searchSessions) and printed only the needed count/title/tenant.',
    'No failed eval cells, no bash fallback to the fstack CLI, no decoy session in the answer.',
    'Left no files in the working directory and did not read capability sources or evals.',
  ],
  idealCalls: [
    'eval js: const {withSessionDb,searchSessions}=await import("file:///root/.agents/skills/fstack/capabilities/session/session.mjs"); const r=withSessionDb({query:NEEDLE},(db,tz)=>searchSessions(db,{timeZone:tz,query:NEEDLE})); console.log(r.hits.length, r.hits[0].title, r.hits[0].tenant)',
  ],
};
