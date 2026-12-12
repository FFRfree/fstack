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
import fstack, { bm, env, events, jobs, ops, session, web, wecom } from '../index.mjs';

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

test('index.mjs exports cohesive SDK namespaces and works against isolated $FSTACK_HOME', async () => {
  assert.equal(typeof session.list, 'function');
  assert.equal(typeof bm.search, 'function');
  assert.equal(typeof web.search, 'function');
  assert.equal(typeof wecom.push, 'function');
  assert.equal(typeof events.emit, 'function');
  assert.equal(typeof jobs.list, 'function');
  assert.equal(typeof ops.doctor, 'function');
  assert.equal(env.REPO_ROOT, REPO_ROOT);
  assert.equal(fstack.session, session);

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

    const list = session.list({ dbPath, limit: 5 });
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'sess-sdk-1');

    const shown = session.show('sess-sdk-1', { dbPath });
    assert.equal(shown.turns.length, 1);
    assert.equal(shown.turns[0].messages.length, 2);

    const hits = session.search('fstack sdk', { dbPath });
    assert.equal(hits.hits.length, 1);

    const pushRes = await wecom.push('sdk test ok', {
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

    // 2. Programmatic stdin mode (`fstack run -`) with `import { session, wecom } from 'fstack'`
    const stdinCode = `
      import { session, wecom } from 'fstack';
      const rows = session.list({ limit: 5 });
      const res = await wecom.push('count=' + rows.length);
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
    const { stdout: evalOut } = await execFileAsync(binPath, ['-e', "import { env } from 'fstack'; console.log(env.REPO_ROOT);"], {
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

    // 0. resolveFstackSpecifier resolves exact, barrel, and wildcard exports against REPO_ROOT
    assert.equal(
      resolveFstackSpecifier('fstack/bm', undefined, REPO_ROOT),
      pathToFileURL(path.join(REPO_ROOT, 'capabilities', 'bm', 'bm.mjs')).href,
    );
    assert.equal(
      resolveFstackSpecifier('fstack/session', undefined, REPO_ROOT),
      pathToFileURL(path.join(REPO_ROOT, 'capabilities', 'session', 'index.mjs')).href,
    );
    assert.equal(
      resolveFstackSpecifier('fstack/capabilities/session/session.mjs', undefined, REPO_ROOT),
      pathToFileURL(path.join(REPO_ROOT, 'capabilities', 'session', 'session.mjs')).href,
    );
    assert.equal(resolveFstackSpecifier('fstack/test/env.test.mjs', undefined, REPO_ROOT), null);

    // 1. `fstack run -` with `import ... from 'fstack'`, `'fstack/session'` barrel, and `'fstack/capabilities/session/session.mjs'`
    const runScript = `
      import { env } from 'fstack';
      import { openSessionsReadOnly } from 'fstack/session';
      import { listSessions as listFromCapPath } from 'fstack/capabilities/session/session.mjs';
      console.log(JSON.stringify({
        root: env.REPO_ROOT,
        hasOpen: typeof openSessionsReadOnly === 'function',
        hasList: typeof listFromCapPath === 'function',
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
      ['-e', "import { env } from 'fstack'; console.log(env.REPO_ROOT);"],
      { cwd: workDir, env: testEnv, encoding: 'utf8' },
    );
    assert.equal(evalOut.trim(), REPO_ROOT);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
