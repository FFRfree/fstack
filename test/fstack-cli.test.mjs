import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { resolveFstackSpecifier } from '../bin/fstack.mjs';
import { ensureSessionsSchema } from '../capabilities/session/schema.mjs';
import { listSessions, searchSessions, showSession, withSessionDb } from '../capabilities/session/session.mjs';
import { bmSearch } from '../capabilities/bm/bm.mjs';
import { emitEvent } from '../capabilities/events/events.mjs';
import { loadJobs } from '../capabilities/jobs/jobs.mjs';
import { runDoctor } from '../capabilities/ops/doctor.mjs';
import { webSearch } from '../capabilities/web/web.mjs';
import { pushWecom } from '../capabilities/wecom/send.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-cli-test-'));
}

function seedSessionsDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)').run('antigravity', '/tmp/agy', now);
  db.prepare(`
    INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (1, 1, 'sess-sdk-1', 'antigravity', 'SDK Smoke', ?, ?, 1, 'active', ?, ?)
  `).run(now - 5000, now, now - 5000, now);
  db.prepare(`
    INSERT INTO turns(id, source_session_id, seq, ts, model, status, prompt_tokens, completion_tokens)
    VALUES (1, 1, 1, ?, 'gemini-test', 'ok', 100, 25)
  `).run(now);
  db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (1, 1, 0, ?), (2, 1, 1, ?)').run('user', 'assistant');
  db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (1, 0, ?, ?), (2, 0, ?, ?)').run('text', 'hello fstack sdk', 'text', 'reply from assistant');
  db.close();
}

test('capability modules export SDK functions and work against isolated $FSTACK_HOME', async () => {
  assert.equal(typeof withSessionDb, 'function');
  assert.equal(typeof listSessions, 'function');
  assert.equal(typeof bmSearch, 'function');
  assert.equal(typeof webSearch, 'function');
  assert.equal(typeof pushWecom, 'function');
  assert.equal(typeof emitEvent, 'function');
  assert.equal(typeof loadJobs, 'function');
  assert.equal(typeof runDoctor, 'function');
  assert.equal(typeof REPO_ROOT, 'string');
  assert.equal(path.isAbsolute(REPO_ROOT), true);

  const root = makeTmpDir();
  const dbPath = path.join(root, 'sessions.db');
  seedSessionsDb(dbPath);

  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200);
      res.end('ok');
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const list = withSessionDb({ dbPath }, (db) => listSessions(db, { limit: 5 }));
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'sess-sdk-1');

    const shown = withSessionDb({ dbPath }, (db) => showSession(db, 'sess-sdk-1'));
    assert.equal(shown.shown.length, 1);
    assert.equal(shown.shown[0].messages.length, 2);

    const hits = withSessionDb({ dbPath }, (db) => searchSessions(db, { query: 'fstack sdk' }));
    assert.equal(hits.hits.length, 1);

    const pushRes = await pushWecom('sdk test ok', {
      homeDir: root,
      config: { capabilities: { wecom: true }, wecom: { hook_url: `http://127.0.0.1:${port}/`, secret_file: '' } },
    });
    assert.equal(pushRes.ok, true);
    assert.deepEqual(received, [{ text: 'sdk test ok' }]);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capability CLI runs cleanly when invoked through a directory symlink', () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  const skillLink = path.join(root, 'fstack-link');
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.symlinkSync(REPO_ROOT, skillLink, 'dir');

    const stdout = execFileSync(
      process.execPath,
      [path.join(skillLink, 'capabilities', 'ops', 'doctor.mjs'), '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: home, FSTACK_HOME: fstackHome } },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.home, fstackHome);
    assert.equal(Array.isArray(report.checks), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fstack unified CLI supports subcommands and `run` / `-e` importing `fstack` from any cwd', async () => {
  const root = makeTmpDir();
  const workDir = path.join(root, 'unrelated-cwd');
  const fstackHome = path.join(root, 'fstack');
  const dbPath = path.join(root, 'sessions.db');
  const binPath = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(fstackHome, { recursive: true });
  seedSessionsDb(dbPath);

  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200);
      res.end('ok');
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    fs.writeFileSync(
      path.join(fstackHome, 'config.json'),
      JSON.stringify({
        capabilities: { session: true, wecom: true },
        session: { db_path: dbPath },
        wecom: { hook_url: `http://127.0.0.1:${port}/`, secret_file: '' },
      }),
    );

    const testEnv = { ...process.env, HOME: root, FSTACK_HOME: fstackHome };

    // 1. Subcommand routing
    const { stdout: subOut } = await execFileAsync(binPath, ['session', 'list', '--json'], { cwd: workDir, env: testEnv, encoding: 'utf8' });
    assert.equal(JSON.parse(subOut).sessions[0].id, 'sess-sdk-1');

    // 2. Programmatic stdin mode (`fstack run -`) with deep-path capability imports
    const stdinCode = `
      import { listSessions, withSessionDb } from 'fstack/capabilities/session/session.mjs';
      import { pushWecom } from 'fstack/capabilities/wecom/send.mjs';
      const rows = withSessionDb({ limit: 5 }, (db) => listSessions(db, { limit: 5 }));
      const res = await pushWecom('count=' + rows.length);
      console.log(JSON.stringify({ id: rows[0].id, pushed: res.ok }));
    `;
    const runOut = await new Promise((resolve, reject) => {
      const child = execFile(binPath, ['run', '-'], { cwd: workDir, env: testEnv, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(stdinCode);
    });
    assert.deepEqual(JSON.parse(runOut.trim()), { id: 'sess-sdk-1', pushed: true });
    assert.deepEqual(received, [{ text: 'count=1' }]);

    // 3. Inline `-e` mode
    const { stdout: evalOut } = await execFileAsync(binPath, ['-e', "import { REPO_ROOT } from 'fstack/capabilities/core/env.mjs'; console.log(REPO_ROOT);"], {
      cwd: workDir,
      env: testEnv,
      encoding: 'utf8',
    });
    assert.equal(evalOut.trim(), REPO_ROOT);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveFstackSpecifier, fstack run/-e, and semantic subpath imports work from unrelated cwd', async () => {
  const root = makeTmpDir();
  const workDir = path.join(root, 'cwd');
  const fstackHome = path.join(root, 'fstack');
  const binPath = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({ capabilities: {} }));

    const testEnv = { ...process.env, HOME: root, FSTACK_HOME: fstackHome };

    // 0. resolveFstackSpecifier resolves wildcard deep paths and rejects bare/named legacy specifiers
    assert.equal(resolveFstackSpecifier('fstack', undefined, REPO_ROOT), null);
    assert.equal(resolveFstackSpecifier('fstack/bm', undefined, REPO_ROOT), null);
    assert.equal(resolveFstackSpecifier('fstack/session', undefined, REPO_ROOT), null);
    assert.equal(
      resolveFstackSpecifier('fstack/capabilities/session/session.mjs', undefined, REPO_ROOT),
      pathToFileURL(path.join(REPO_ROOT, 'capabilities', 'session', 'session.mjs')).href,
    );
    assert.equal(resolveFstackSpecifier('fstack/test/env.test.mjs', undefined, REPO_ROOT), null);

    // 1. `fstack run -` with deep-path capability imports
    const runScript = `
      import { REPO_ROOT } from 'fstack/capabilities/core/env.mjs';
      import { listSessions, openSessionsReadOnly } from 'fstack/capabilities/session/session.mjs';
      console.log(JSON.stringify({
        root: REPO_ROOT,
        hasOpen: typeof openSessionsReadOnly === 'function',
        hasList: typeof listSessions === 'function',
      }));
    `;
    const runOut = await new Promise((resolve, reject) => {
      const child = execFile(binPath, ['run', '-'], { cwd: workDir, env: testEnv, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(runScript);
    });
    assert.deepEqual(JSON.parse(runOut.trim()), { root: REPO_ROOT, hasOpen: true, hasList: true });

    // 2. `fstack -e` importing `fstack`
    const { stdout: evalOut } = await execFileAsync(
      binPath,
      ['-e', "import { REPO_ROOT } from 'fstack/capabilities/core/env.mjs'; console.log(REPO_ROOT);"],
      { cwd: workDir, env: testEnv, encoding: 'utf8' },
    );
    assert.equal(evalOut.trim(), REPO_ROOT);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
