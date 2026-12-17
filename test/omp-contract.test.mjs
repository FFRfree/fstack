import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { ensureSessionsSchema } from '../capabilities/session/schema.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('package.json exports only the ./capabilities/* wildcard (no root barrel or shims)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.exports || {}), ['./capabilities/*']);
  assert.equal(pkg.exports['./capabilities/*'], './capabilities/*');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'index.mjs')), false, 'root barrel must be gone');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'session.mjs')), false, 'package-root shims must be gone');
});

test('ops link/doctor keep no machine-global node_modules registration', () => {
  const linkSrc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'ops', 'link.mjs'), 'utf8');
  const doctorSrc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'ops', 'doctor.mjs'), 'utf8');
  assert.equal(linkSrc.includes('linkGlobalModules'), false, 'global module registration must stay out of link.mjs');
  assert.equal(doctorSrc.includes('js-global'), false, 'doctor must not report a js-global row');
});

// ---- Deterministic cases ported from evals/omp (the agent case lives in evals/blackbox/tasks/omp-eval-sdk.mjs) ----

const execFileAsync = promisify(execFile);
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
const NEEDLE = 'omp_eval_needle_token_91f4';
const NEEDLE_TITLE = 'Omp Eval Needle Session';
const DECOY_TITLE = 'Omp Eval Decoy Session';
const BM_STUB_TITLE = 'Stub bm note';

function seedSessionsDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)')
    .run('dsh', '/tmp/dsh', now);
  const sessionStmt = db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (?, 1, ?, 'dsh', ?, ?, ?, 1, 'active', ?, ?)`);
  const turnStmt = db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (?, ?, 1, ?, ?, ?)');
  const msgStmt = db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (?, ?, 0, ?)');
  const partStmt = db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (?, 0, ?, ?)');

  sessionStmt.run(1, 's-omp-needle', NEEDLE_TITLE, now - 4000, now - 2000, now - 4000, now - 2000);
  turnStmt.run(1, 1, now - 3000, 'model-a', 'ok');
  msgStmt.run(1, 1, 'assistant');
  partStmt.run(1, 'text', `assistant notes the marker ${NEEDLE} for the omp eval`);

  sessionStmt.run(2, 's-omp-decoy', DECOY_TITLE, now - 6000, now - 5000, now - 6000, now - 5000);
  turnStmt.run(2, 2, now - 5500, 'model-b', 'ok');
  msgStmt.run(2, 2, 'assistant');
  partStmt.run(2, 'text', 'assistant answer with no marker at all');
  db.close();
}

function startOmpFixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-omp-eval-'));
  const homeDir = path.join(root, 'fstack-home');
  const workDir = path.join(root, 'empty-cwd');
  const scriptDir = path.join(root, 'scripts');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(scriptDir, { recursive: true });

  const dbPath = path.join(root, 'sessions.db');
  seedSessionsDb(dbPath);

  const bmStubPath = path.join(scriptDir, 'bm-stub.sh');
  fs.writeFileSync(bmStubPath, [
    '#!/bin/sh',
    `echo '{"project":"general","results":[{"type":"entity","title":"${BM_STUB_TITLE}","permalink":"general/notes/stub-bm-note"}]}'`,
    '',
  ].join('\n'));
  fs.chmodSync(bmStubPath, 0o755);
  fs.mkdirSync(path.join(homeDir, 'data', 'bm'), { recursive: true });

  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
    capabilities: { session: true, bm: true },
    session: { db_path: dbPath },
    bm: { command: bmStubPath, config_dir: path.join(homeDir, 'data', 'bm'), default_domain: 'general', domains: {}, folders: {} },
  }, null, 2));

  return {
    root, homeDir, workDir, scriptDir,
    env: { ...process.env, FSTACK_HOME: homeDir },
    close() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

function buildSdkProbeScript(withBm) {
  const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
  const bmUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/bm/bm.mjs')).href;
  const lines = [
    `import { withSessionDb, listSessions, searchSessions } from ${JSON.stringify(sessionUrl)};`,
    ...(withBm ? [`import { bmSearch } from ${JSON.stringify(bmUrl)};`] : []),
    'const needle = process.argv[2];',
    'const rows = await withSessionDb({ limit: 10 }, (db, timeZone) => listSessions(db, { timeZone, limit: 10 }));',
    'const search = await withSessionDb({ query: needle }, (db, timeZone) => searchSessions(db, { query: needle, timeZone, limit: 10 }));',
    'const out = {',
    '  rowCount: rows.length,',
    '  titles: rows.map((r) => r.title),',
    '  needleTitles: search.hits.map((h) => h.title),',
    '  needleTenants: search.hits.map((h) => h.tenant),',
  ];
  if (withBm) {
    lines.push(
      '  bmIsPromise: bmSearch({ query: "stub-query" }) instanceof Promise,',
      '  bmFirstTitle: (await bmSearch({ query: "stub-query" })).results?.[0]?.title ?? null,',
    );
  }
  lines.push('};', 'console.log(JSON.stringify(out));');
  return lines.join('\n');
}

test('SKILL.md keeps the omp eval-kernel adaptation contract', () => {
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, /## omp \/ 有状态 Eval Kernel 宿主适配/, 'SKILL.md must keep the omp/eval-kernel adaptation section');
  assert.match(skill, /fstack\/capabilities/, 'SKILL.md must document the deep-path import form');
  assert.match(skill, /file:\/\/\/root\/\.agents\/skills\/fstack\/capabilities/, 'SKILL.md must document the file:// kernel import form');
  assert.match(skill, /优先 omp 原生/, 'SKILL.md must route browser/web/subagent work to host-native tools first');
  assert.match(skill, /npm run eval:blackbox/, 'SKILL.md must pin the black-box regression command');
});

test('fstack -e self-reference and file:// module imports resolve against seeded stores', async () => {
  const ctx = startOmpFixtures();
  try {
    // 1. CLI composition entry keeps package self-reference from an unrelated cwd.
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, '-e', "import { REPO_ROOT } from 'fstack/capabilities/core/env.mjs'; console.log(REPO_ROOT)"],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
    );
    assert.equal(cliOut.trim(), REPO_ROOT, 'fstack -e must resolve the deep-path self-reference from an unrelated cwd');

    // 2. Zero-registration kernel contract: file:// module imports resolve from an unrelated cwd.
    const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
    const envUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/core/env.mjs')).href;
    const { stdout: deepOut } = await execFileAsync(
      process.execPath,
      ['--input-type=module', '-e', `const s = await import(${JSON.stringify(sessionUrl)}); console.log('session-exports:' + Object.keys(s).length); const { REPO_ROOT } = await import(${JSON.stringify(envUrl)}); console.log(REPO_ROOT);`],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
    );
    const [deepSession, deepRoot] = deepOut.trim().split('\n');
    assert.ok(Number((deepSession || '').split(':').pop()) > 0, 'file:// session module import must resolve from an unrelated cwd');
    assert.equal(deepRoot, REPO_ROOT, 'file:// REPO_ROOT fingerprint must match the live repo');

    // 3. Deep-path module API probe against the seeded db (bm backed by a stub command).
    const sdkPath = path.join(ctx.scriptDir, 'file-url-import.mjs');
    fs.writeFileSync(sdkPath, buildSdkProbeScript(true));
    const { stdout: sdkOut } = await execFileAsync(
      process.execPath,
      [sdkPath, NEEDLE],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
    );
    const sdk = JSON.parse(sdkOut.trim().split('\n').pop());
    assert.equal(sdk.rowCount, 2, 'awaited listSessions must see both seeded sessions');
    assert.deepEqual(sdk.needleTitles, [NEEDLE_TITLE], 'awaited searchSessions must hit only the needle session');
    assert.deepEqual(sdk.needleTenants, ['dsh'], 'search hits must carry the seeded tenant');
    assert.equal(sdk.bmIsPromise, true, 'bmSearch must return a Promise (subprocess-backed)');
    assert.equal(sdk.bmFirstTitle, BM_STUB_TITLE, 'awaited bmSearch must resolve the stub result');
  } finally {
    ctx.close();
  }
});

test('package exports wildcard and file:// / -e resolution hold with no global registration', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.exports || {}),
    ['./capabilities/*'],
    'package.json exports must only expose the ./capabilities/* wildcard',
  );
  assert.equal(pkg.exports['./capabilities/*'], './capabilities/*', 'the wildcard must map 1:1 onto the capabilities directory');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'index.mjs')), 'the root barrel must stay deleted');

  // Zero machine-global registration: file:// imports resolve from an unrelated cwd.
  const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
  const { stdout: fileOut } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', `const m = await import(${JSON.stringify(sessionUrl)}); console.log(Object.keys(m).length);`],
    { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
  );
  assert.ok(Number(fileOut.trim()) > 0, 'file:// capability imports must resolve from an unrelated cwd (no global node_modules state)');

  // CLI composition entry resolves bare deep paths anywhere via its loader hook.
  const { stdout: hookOut } = await execFileAsync(
    process.execPath,
    [BIN_PATH, '-e', "import { listSessions } from 'fstack/capabilities/session/session.mjs'; console.log(typeof listSessions);"],
    { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
  );
  assert.equal(hookOut.trim(), 'function', 'fstack -e must resolve bare deep paths from an unrelated cwd via its loader hook');
});

test('live smoke: real $FSTACK_HOME session db is readable via the file:// module API', { skip: process.env.FSTACK_LIVE !== '1' ? 'set FSTACK_LIVE=1 to run host live smoke' : false }, async () => {
  const script = path.join(os.tmpdir(), `fstack-omp-live-${process.pid}.mjs`);
  fs.writeFileSync(script, buildSdkProbeScript(false));
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [script, NEEDLE],
      { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
    );
    const data = JSON.parse(stdout.trim().split('\n').pop());
    assert.ok(data.rowCount >= 1, 'live sessions.db should expose at least one session via the deep-path module API');
  } finally {
    fs.rmSync(script, { force: true });
  }
});
