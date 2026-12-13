import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { invokeBm, runBmCliEntry } from '../capabilities/bm/bm.mjs';
import { CprLedger } from '../capabilities/cpr/ledger.mjs';
import { createCprServer, resolveCprConfig, validateBackendKeys } from '../capabilities/cpr/router.mjs';
import { dispatchEvents, emitEvent, listEvents } from '../capabilities/events/events.mjs';
import { execJob } from '../capabilities/jobs/jobs.mjs';
import { runDoctor } from '../capabilities/ops/doctor.mjs';
import { runLinkCli } from '../capabilities/ops/link.mjs';
import { exportSession } from '../capabilities/session/export.mjs';
import { ensureSessionsSchema } from '../capabilities/session/schema.mjs';
import { listSessions, openSessionsReadOnly, queryParts, queryTurns, searchSessions } from '../capabilities/session/session.mjs';
import { fetchViaOpencli, runWebCli, webSearch } from '../capabilities/web/web.mjs';
import { postWecomPayload, pushWecom, runWecomCli } from '../capabilities/wecom/send.mjs';
import { bm, browser, cpr, dashboard, events, jobs, ops, paseo, px0, session, web, wecom } from '../index.mjs';

const execFileAsync = promisify(execFile);
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-atoms-test-'));
}

test('facades expose frozen non-enumerable .atoms without polluting Object.keys()', () => {
  for (const ns of [session, bm, web, wecom, events, jobs, cpr, dashboard, paseo, browser, px0, ops]) {
    assert.equal(Object.keys(ns).includes('atoms'), false);
    assert.equal(typeof ns.atoms, 'object');
    assert.equal(Object.isFrozen(ns.atoms), true);
  }
  assert.equal(typeof paseo.atoms.runPaseoCliAsync, 'function');
  assert.equal(typeof paseo.atoms.buildRunArgs, 'function');
  assert.equal(typeof session.atoms.queryParts, 'function');
  assert.equal(typeof session.atoms.queryTurns, 'function');
  assert.equal(typeof bm.atoms.runBmCli, 'function');
  assert.equal(typeof web.atoms.callExa, 'function');
  assert.equal(typeof wecom.atoms.postWecomPayload, 'function');
  assert.equal(typeof events.atoms.collectMaturedBuckets, 'function');
  assert.equal(typeof jobs.atoms.composeJobPrompt, 'function');
  assert.equal(typeof cpr.atoms.createStreamCollector, 'function');
  assert.equal(typeof dashboard.atoms.queryCprTurns, 'function');
  assert.equal(typeof browser.atoms.runPlaywrightCli, 'function');
  assert.equal(typeof browser.atoms.assertBrowserUrl, 'function');
  assert.equal(typeof browser.atoms.compactSnapshotText, 'function');
  assert.equal(typeof px0.atoms.resolveWorkspaceTarget, 'function');
  assert.equal(typeof px0.atoms.buildPx0Url, 'function');
  assert.equal(typeof ops.atoms.inspectLink, 'function');
});

test('fstack semantic subpath imports and CLI edge cases work from unrelated cwd', async () => {
  const root = makeTmpDir();
  const workDir = path.join(root, 'work');
  const fstackHome = path.join(root, 'fstack');
  const dbPath = path.join(root, 'sessions.db');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(fstackHome, { recursive: true });

  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)').run('dsh', '/tmp/dsh', now);
  db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (1, 1, 's-atom', 'dsh', 'Atom Test', ?, ?, 1, 'active', ?, ?)`).run(now - 2000, now, now - 2000, now);
  db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (1, 1, 1, ?, ?, ?)').run(now, 'model-a', 'ok');
  db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (1, 1, 0, ?), (2, 1, 1, ?)').run('assistant', 'tool');
  db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (1, 0, ?, ?), (2, 0, ?, ?)').run('text', 'visible text', 'tool_result', 'needle_in_tool_result');
  db.close();

  fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({
    capabilities: { session: true, wecom: true },
    session: { db_path: dbPath },
  }));

  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const testEnv = { ...process.env, HOME: root, FSTACK_HOME: fstackHome };

    // End-to-end L1 composition via semantic subpaths
    const script = `
      import { queryParts, withSessionDb } from 'fstack/session';
      import { postWecomPayload } from 'fstack/wecom';
      import { resolveCprConfig } from 'fstack/cpr';
      import { resolveDashboardConfig } from 'fstack/dashboard';
      const hits = withSessionDb({}, (db) => queryParts(db, { query: 'needle_in_tool_result', partTypes: ['tool_result'] }));
      const pushed = await postWecomPayload({ text: 'hits=' + hits.rows.length }, { hookUrl: 'http://127.0.0.1:${port}/' });
      console.log(JSON.stringify({ mode: hits.mode, count: hits.rows.length, pushed: pushed.ok, hasCpr: typeof resolveCprConfig === 'function', hasDash: typeof resolveDashboardConfig === 'function' }));
    `;
    const out = await new Promise((resolve, reject) => {
      const child = execFile(BIN_PATH, ['run', '-'], { cwd: workDir, env: testEnv, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${err.message}\n${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(script);
    });
    assert.deepEqual(JSON.parse(out.trim()), { mode: 'like', count: 1, pushed: true, hasCpr: true, hasDash: true });
    assert.deepEqual(received, [{ text: 'hits=1' }]);

    // CLI edge cases (#3, #4, #6, #7)
    const helpRun = await execFileAsync(BIN_PATH, ['run', '--help'], { cwd: workDir, env: testEnv, encoding: 'utf8' });
    assert.match(helpRun.stdout, /Usage:/);

    const helpEval = await execFileAsync(BIN_PATH, ['-e', '--help'], { cwd: workDir, env: testEnv, encoding: 'utf8' });
    assert.match(helpEval.stdout, /Usage:/);

    await assert.rejects(
      () => execFileAsync(BIN_PATH, ['-e'], { cwd: workDir, env: testEnv, encoding: 'utf8' }),
      (err) => err.code === 2 && /Usage: fstack -e/.test(err.stderr) && !/fstack run -e/.test(err.stderr),
    );

    await assert.rejects(
      () => execFileAsync(BIN_PATH, ['unknown-cmd'], { cwd: workDir, env: testEnv, encoding: 'utf8' }),
      (err) => err.code === 2 && /fstack --help/.test(err.stderr),
    );

    const emptyStdinCode = await new Promise((resolve) => {
      const child = execFile(BIN_PATH, ['run', '-'], { cwd: workDir, env: testEnv, encoding: 'utf8' }, (err) => {
        resolve(err ? err.code : 0);
      });
      child.stdin.end('   \n');
    });
    assert.equal(emptyStdinCode, 2);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capability gates block disabled web, bm, session, events, jobs, cpr, dashboard, browser, px0 (#5)', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      capabilities: { web: false, bm: false, session: false, events: false, jobs: false, cpr: false, dashboard: false, browser: false, px0: false },
    }));

    await assert.rejects(() => webSearch({ query: 'test' }, { homeDir: dir, env: { EXA_API_KEY: 'x' } }), /disabled/);
    await assert.rejects(() => invokeBm('status', {}, { homeDir: dir, env: {} }), /disabled/);
    assert.throws(() => session.list({ homeDir: dir, env: {} }), /disabled/);
    assert.throws(() => listEvents({ homeDir: dir, env: {} }), /disabled/);
    await assert.rejects(() => jobs.list({ homeDir: dir, env: {} }), /disabled/);
    assert.throws(() => resolveCprConfig({ homeDir: dir, env: {} }), /disabled/);
    assert.throws(() => dashboard.config({ homeDir: dir, env: {} }), /disabled/);
    await assert.rejects(() => browser.sessions({ homeDir: dir, env: {} }), /disabled/);
    await assert.rejects(() => px0.ls({ homeDir: dir, env: {} }), /disabled/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('web rejects Chrome DNS error pages on opencli fallback and tracks truncation (#26, #27)', async () => {
  await assert.rejects(
    () => fetchViaOpencli('https://nope.invalid/', {}, {
      opencliBin: 'opencli',
      runOpencli: async () => ({ stdout: '# 无法访问此网站\n\nDNS_PROBE_FINISHED_NXDOMAIN', stderr: '' }),
    }),
    (err) => err.kind === 'network' && /browser error page/.test(err.message),
  );

  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { web: { exa: false, opencli: true } } }));
    const code = await runWebCli(['fetch', 'https://nope.invalid/', '--via', 'opencli'], {
      homeDir: dir,
      env: {},
      opencliBin: '/usr/bin/opencli',
      runOpencli: async () => ({ stdout: '# This site can’t be reached\nERR_NAME_NOT_RESOLVED', stderr: '' }),
    });
    assert.equal(code, 1);

    const truncatedItem = await fetchViaOpencli('https://example.com/', { textChars: 10 }, {
      opencliBin: 'opencli',
      runOpencli: async () => ({ stdout: '1234567890abcdef', stderr: '' }),
    });
    assert.equal(truncatedItem.truncated, true);
    assert.equal(truncatedItem.totalChars, 16);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bm validates SDK args, strips project prefix, fails fast on read miss, and redacts CLI argv (#11-#15)', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { bm: true, events: true } }));

    // Object-first SDK call works and strips project prefix
    const seen = [];
    const execStub = (_bin, args) => {
      seen.push(args);
      if (args[1] === 'write-note') return JSON.stringify({ permalink: 'notes/obj-note' });
      if (args[1] === 'read-note') return JSON.stringify({ title: null, permalink: null, content: null, related_results: [{ permalink: 'notes/other' }] });
      if (args[1] === 'edit-note') return JSON.stringify({ permalink: 'notes/a' });
      return 'ok';
    };

    const wr = await bm.write({ title: 'Obj Title', content: 'Body', emitEvent: false, homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(wr.permalink, 'notes/obj-note');
    assert.equal(listEvents({ homeDir: dir, env: {} }).length, 0);

    await bm.edit({ ref: 'general/notes/a', op: 'append', content: 'x', emitEvent: false, homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(seen[1][2], 'notes/a');

    // read-note missing fails fast -> observe never calls edit-note
    await assert.rejects(
      () => bm.observe({ ref: 'notes/missing', text: 'obs', homeDir: dir, env: {}, execFileSync: execStub }),
      /Note not found: notes\/missing/,
    );
    assert.equal(seen.filter((a) => a[1] === 'edit-note').length, 1);

    // NOTE_ALREADY_EXISTS extracts clean error + permalink without leaking --content
    await assert.rejects(
      () => bm.write({
        title: 'Dup',
        content: 'TOP_SECRET_BODY_CONTENT',
        homeDir: dir,
        env: {},
        execFileSync: () => {
          const err = new Error('Command failed: bm tool write-note --content TOP_SECRET_BODY_CONTENT');
          err.stdout = JSON.stringify({ error: 'NOTE_ALREADY_EXISTS', permalink: 'notes/dup' });
          throw err;
        },
      }),
      (err) => /NOTE_ALREADY_EXISTS/.test(err.message) && /notes\/dup/.test(err.message) && !err.message.includes('TOP_SECRET_BODY_CONTENT'),
    );

    // Unknown subcommand returns exit 2
    assert.equal(await runBmCliEntry(['nope'], { homeDir: dir, env: {} }), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('session search supports >90d FTS, multi-token short fallback, object SDK, export notice, and offset (#18-#24)', () => {
  const dir = makeTmpDir();
  const dbPath = path.join(dir, 'sessions.db');
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  const oldTs = now - 120 * 86_400_000;
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)').run('dsh', '/tmp/dsh', now);
  db.prepare('INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at) VALUES (1, 1, ?, ?, ?, ?, ?, 2, ?, ?, ?)')
    .run('s-old', 'dsh', 'Old', oldTs, oldTs, 'active', oldTs, oldTs);
  db.prepare('INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at) VALUES (2, 1, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
    .run('s-new', 'dsh', 'New', now - 1000, now, 'active', now - 1000, now);
  db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (1, 1, 1, ?, ?, ?), (2, 1, 2, ?, ?, ?), (3, 2, 1, ?, ?, ?)')
    .run(oldTs, 'm1', 'ok', oldTs + 10, 'm1', 'ok', now, 'm1', 'ok');
  db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (1, 1, 0, ?), (2, 2, 0, ?), (3, 3, 0, ?)').run('user', 'assistant', 'user');
  db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (1, 0, ?, ?), (2, 0, ?, ?), (3, 0, ?, ?)')
    .run('text', 'historical archival_fts_token', 'tool_call', '{"a":1}', 'text', '同步 alpha recent');
  db.close();

  try {
    const rdb = openSessionsReadOnly(dbPath);
    try {
      // FTS finds >90d without --all (#18)
      const oldHits = searchSessions(rdb, { query: 'archival_fts_token' });
      assert.equal(oldHits.mode, 'fts_trigram');
      assert.equal(oldHits.hits.length, 1);

      // Multi-token with <3 char token falls back to LIKE (#19)
      const multiShort = searchSessions(rdb, { query: '同步 alpha' });
      assert.equal(multiShort.mode, 'like');
      assert.equal(multiShort.hits.length, 1);

      // export preserves hidden-turns notice & supports format:'jsonl' (#20, #22)
      const expMd = exportSession(rdb, 's-old');
      assert.match(expMd.content, /1 tool\/thinking-only turns hidden/);
      const expJsonl = exportSession(rdb, 's-old', { format: 'jsonl' });
      assert.equal(expJsonl.format, 'jsonl');

      // list offset & queryTurns (#24)
      assert.equal(listSessions(rdb, { limit: 1, offset: 1 })[0].id, 's-old');
      assert.equal(queryTurns(rdb, { sessionId: 's-old' }).length, 2);
    } finally {
      rdb.close();
    }

    // Object-style session.search (#21)
    const objHits = session.search({ query: 'archival_fts_token', dbPath });
    assert.equal(objHits.hits.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cpr detects missing backend key locally and saves 4xx error body to ledger (#33, #36)', async () => {
  const dir = makeTmpDir();
  const up = http.createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"model_not_found_detail"}');
  });
  await new Promise((resolve) => up.listen(0, '127.0.0.1', resolve));
  const upUrl = `http://127.0.0.1:${up.address().port}/v1`;

  try {
    const cfg = resolveCprConfig({
      homeDir: dir,
      env: { T_KEY: 't1', GOOD_KEY: 'g1' },
      config: {
        capabilities: { cpr: true },
        cpr: {
          db_path: path.join(dir, 'cpr.db'),
          tenants: [{ name: 'main', key_env: 'T_KEY' }],
          backends: [
            { name: 'missing-b', family: 'provider-a', base_url: upUrl, key_env: 'MISSING_ENV' },
            { name: 'good-b', family: 'provider-b', base_url: upUrl, key_env: 'GOOD_KEY' },
          ],
          models: [{ id: 'm1', backends: { 'provider-a': 'm1', 'provider-b': 'm1' } }],
        },
      },
    });
    assert.deepEqual(validateBackendKeys(cfg, { GOOD_KEY: 'g1' }), [{ name: 'missing-b', keyEnv: 'MISSING_ENV' }]);

    const srv = createCprServer(cfg, { env: { T_KEY: 't1', GOOD_KEY: 'g1' } });
    await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${srv.server.address().port}`;
    try {
      const r404 = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer t1', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r404.status, 404);
      const turns = new CprLedger(cfg.dbPath);
      const row = turns.db.prepare('SELECT status, error_kind, response_preview FROM turns ORDER BY id DESC LIMIT 1').get();
      turns.close();
      assert.equal(row.status, 404);
      assert.match(row.response_preview, /model_not_found_detail/);
    } finally {
      await srv.close();
    }

    // Missing key only -> returns 503 locally without forwarding
    const cfgMissingOnly = resolveCprConfig({
      homeDir: dir,
      env: { T_KEY: 't1' },
      config: {
        capabilities: { cpr: true },
        cpr: {
          db_path: path.join(dir, 'cpr2.db'),
          tenants: [{ name: 'main', key_env: 'T_KEY' }],
          backends: [{ name: 'missing-b', family: 'provider-a', base_url: upUrl, key_env: 'MISSING_ENV' }],
          models: [{ id: 'm1', backends: { 'provider-a': 'm1' } }],
        },
      },
    });
    const srv2 = createCprServer(cfgMissingOnly, { env: { T_KEY: 't1' } });
    await new Promise((resolve) => srv2.server.listen(0, '127.0.0.1', resolve));
    try {
      const r503 = await fetch(`${`http://127.0.0.1:${srv2.server.address().port}`}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer t1', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(r503.status, 503);
      assert.match(await r503.text(), /MISSING_ENV/);
    } finally {
      await srv2.close();
    }
  } finally {
    up.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('events --job does not advance global lastSeq, jobs honors decl.timeout, wecom checks bytes/dry-run/status, ops conflict hint (#40-#50)', async () => {
  const dir = makeTmpDir();
  const home = path.join(dir, 'home');
  const fstackHome = path.join(dir, 'fstack');
  const jobsDir = path.join(fstackHome, 'jobs');
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'fstack'), { recursive: true });
  fs.mkdirSync(path.join(jobsDir, 'fast-timeout'), { recursive: true });
  fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({
    capabilities: { events: true, jobs: true, wecom: true },
    wecom: { hook_url: 'http://127.0.0.1:1/' },
  }));

  fs.writeFileSync(path.join(jobsDir, 'fast-timeout', 'job.mjs'), `
    export default {
      name: 'fast-timeout',
      timeout: '100ms',
      command: 'sleep 5',
      triggers: [{ type: 'event', event: 't.fast' }],
      enabled: true,
    };
  `);
  fs.writeFileSync(path.join(jobsDir, 'job-b-dir', 'job.mjs').replace('job-b-dir', 'fast-timeout'), fs.readFileSync(path.join(jobsDir, 'fast-timeout', 'job.mjs')));

  fs.mkdirSync(path.join(jobsDir, 'job-b'), { recursive: true });
  fs.writeFileSync(path.join(jobsDir, 'job-b', 'job.mjs'), `
    import fs from 'node:fs';
    export default {
      name: 'job-b',
      command: 'echo ok',
      triggers: [{ type: 'event', event: 't.b' }],
      enabled: true,
    };
  `);

  try {
    // 1. decl.timeout honored in execJob (#45)
    const runRes = await execJob('fast-timeout', { homeDir: fstackHome, jobsDir, env: {} });
    assert.equal(runRes.code, 124);

    // 2. dispatch --job does not advance global last_event_seq (#44)
    emitEvent({ type: 't.b', subject: 'x' }, { homeDir: fstackHome, env: {} });
    const d1 = await dispatchEvents({ homeDir: fstackHome, jobsDir, jobFilter: 'fast-timeout', env: {} });
    assert.equal(d1.actions.length, 0);
    const d2 = await dispatchEvents({ homeDir: fstackHome, jobsDir, env: {} });
    assert.equal(d2.actions.length, 1);
    assert.equal(d2.actions[0].jobName, 'job-b');
    assert.equal(d2.actions[0].verdict, 'fired');

    // 3. wecom --dry-run, 2048B limit, and results.wecom.status check (#50)
    const dryCode = await runWecomCli(['hello', '--dry-run'], { homeDir: fstackHome, env: {} });
    assert.equal(dryCode, 0);
    const tooLong = await pushWecom('中'.repeat(700), { homeDir: fstackHome, env: {}, fetchImpl: async () => { throw new Error('should not fetch'); } });
    assert.equal(tooLong.ok, false);
    assert.match(tooLong.detail, /2048B/);
    const fake200 = await postWecomPayload({ text: 'ok' }, {
      hookUrl: 'http://127.0.0.1:1/',
      fetchImpl: async () => new Response(JSON.stringify({ ok: true, results: { wecom: { status: 'error', error: 'limit' }, ntfy: { status: 200 } } }), { status: 200 }),
    });
    assert.equal(fake200.ok, false);
    assert.match(fake200.detail, /WeCom failed/);

    // 4. ops doctor conflict message & link --dry-run WOULD_CREATE (#40, #41)
    const doc = await runDoctor({ env: { HOME: home, FSTACK_HOME: fstackHome, PATH: process.env.PATH }, fix: false });
    const linksCheck = doc.checks.find((c) => c.name === 'links');
    assert.equal(linksCheck.status, 'FAIL');
    assert.match(linksCheck.detail, /resolve conflict manually/);
    assert.equal(linksCheck.detail.includes('run with --fix'), false);

    // Check link --dry-run WOULD_CREATE in stdout
    fs.rmSync(path.join(home, '.agents', 'skills', 'fstack'), { recursive: true, force: true });
    let linkOut = '';
    const origOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { linkOut += String(c); return true; };
    try {
      const lc = runLinkCli(['--dry-run'], { homeDir: fstackHome, env: { HOME: home, FSTACK_HOME: fstackHome } });
      assert.equal(lc, 0);
      assert.match(linkOut, /WOULD_CREATE/);
    } finally {
      process.stdout.write = origOut;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
