import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import util from 'node:util';
import {
  BrowserError,
  assertBrowserUrl,
  browserClose,
  browserCmd,
  browserInspect,
  browserNetwork,
  browserOpen,
  browserRun,
  browserScreenshot,
  browserSessions,
  browserSnapshot,
  buildPlaywrightEnv,
  compactSnapshotText,
  parseConsoleIssues,
  parseFailedRequests,
  parseRequestsList,
  runBrowserCli,
  runPlaywrightCli,
  unwrapRunCodeResult,
} from '../capabilities/browser/browser.mjs';

function makeTmpHome(config = { capabilities: { browser: true } }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-browser-test-'));
  if (config !== null) {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  }
  return dir;
}

function captureStreams(fn) {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  return Promise.resolve()
    .then(fn)
    .then(
      (value) => ({ value, stdout, stderr }),
      (error) => {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        throw error;
      },
    )
    .finally(() => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    });
}

test('assertBrowserUrl enforces http/https, allowLocal, and blocks metadata/private/credentialed URLs', () => {
  assert.equal(assertBrowserUrl('http://localhost:3000/app', { allowLocal: true }).hostname, 'localhost');
  assert.equal(assertBrowserUrl('http://127.0.0.1:5173/', { allowLocal: true }).hostname, '127.0.0.1');
  assert.equal(assertBrowserUrl('https://example.com/docs', { allowLocal: false }).hostname, 'example.com');

  assert.throws(
    () => assertBrowserUrl('http://localhost:3000/', { allowLocal: false }),
    (err) => err instanceof BrowserError && err.kind === 'bad-url',
  );
  assert.throws(
    () => assertBrowserUrl('http://127.0.0.1:5173/', { allowLocal: false }),
    (err) => err instanceof BrowserError && err.kind === 'bad-url',
  );

  for (const blocked of [
    'file:///etc/passwd',
    'chrome://settings',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/internal',
    'https://user:pass@example.com/',
  ]) {
    assert.throws(
      () => assertBrowserUrl(blocked, { allowLocal: true }),
      (err) => err instanceof BrowserError && err.kind === 'bad-url',
      `expected ${blocked} to be rejected`,
    );
  }
});

test('buildPlaywrightEnv isolates session output dir, sets NO_UPDATE_NOTIFIER, and controls sandbox', () => {
  const dir = makeTmpHome();
  try {
    const envNoSandbox = buildPlaywrightEnv(
      { capabilities: { browser: true } },
      'my app/1',
      { homeDir: dir, sandbox: false, env: { PATH: '/usr/bin' } },
    );
    const expectedDir = path.join(dir, 'data', 'browser', 'sessions', 'my-app-1');
    assert.equal(envNoSandbox.PLAYWRIGHT_MCP_OUTPUT_DIR, expectedDir);
    assert.equal(fs.existsSync(expectedDir), true);
    assert.equal(envNoSandbox.NO_UPDATE_NOTIFIER, '1');
    assert.equal(envNoSandbox.PLAYWRIGHT_MCP_SANDBOX, 'false');

    const envSandboxed = buildPlaywrightEnv(
      { capabilities: { browser: true } },
      'strict',
      { homeDir: dir, sandbox: true, env: { PATH: '/usr/bin' } },
    );
    assert.equal(envSandboxed.PLAYWRIGHT_MCP_OUTPUT_DIR, path.join(dir, 'data', 'browser', 'sessions', 'strict'));
    assert.equal(envSandboxed.NO_UPDATE_NOTIFIER, '1');
    assert.equal(envSandboxed.PLAYWRIGHT_MCP_SANDBOX, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unwrapRunCodeResult decodes double-serialized JSON, raw objects, "undefined", and throws on isError', () => {
  assert.deepEqual(
    unwrapRunCodeResult(JSON.stringify({ result: JSON.stringify({ count: 3, ok: true }) })),
    { count: 3, ok: true },
  );
  assert.deepEqual(unwrapRunCodeResult({ result: { items: ['a', 'b'] } }), { items: ['a', 'b'] });
  assert.deepEqual(unwrapRunCodeResult({ direct: 42 }), { direct: 42 });
  assert.equal(unwrapRunCodeResult({ result: 'undefined' }), undefined);
  assert.equal(unwrapRunCodeResult('{"result":"undefined"}'), undefined);

  assert.throws(
    () => unwrapRunCodeResult(JSON.stringify({ isError: true, error: 'Locator timed out' })),
    (err) => err instanceof BrowserError && err.kind === 'browser-error' && /Locator timed out/.test(err.message),
  );
});

test('compactSnapshotText filters noise, supports find/all, truncates, and accepts JSON trees and YAML', () => {
  const yamlSnap = [
    '```yaml',
    '- main:',
    '  - heading "Dashboard" [level=1]',
    '  - generic:',
    '    - paragraph: Decorative copy line 1',
    '    - textbox "Search" [ref=e12]',
    '    - button "Submit" [ref=e13]',
    '    - link "Help" [ref=e14]',
    '```',
  ].join('\n');

  const compact = compactSnapshotText(yamlSnap, { maxLines: 3, maxChars: 500 });
  assert.equal(compact.truncated, true);
  assert.equal(compact.lines, 3);
  assert.equal(compact.totalLines, 5);
  assert.equal(compact.rawLines, 7);
  assert.match(compact.text, /heading "Dashboard"/);
  assert.equal(compact.text.includes('Decorative copy'), false);

  const byChars = compactSnapshotText(yamlSnap, { maxLines: 20, maxChars: 40 });
  assert.equal(byChars.truncated, true);
  assert.equal(byChars.text.length <= 40, true);

  const found = compactSnapshotText(yamlSnap, { find: 'decorative' });
  assert.equal(found.lines, 1);
  assert.match(found.text, /Decorative copy line 1/);

  const all = compactSnapshotText(yamlSnap, { all: true });
  assert.equal(all.lines, 7);
  assert.match(all.text, /Decorative copy line 1/);

  const jsonTree = [
    {
      role: 'main',
      children: [
        { role: 'generic', children: [{ role: 'paragraph', name: 'Ignored filler' }] },
        { role: 'button', name: 'Save', ref: 'e21' },
      ],
    },
  ];
  const fromJson = compactSnapshotText({ snapshot: jsonTree });
  assert.equal(fromJson.lines, 2);
  assert.match(fromJson.text, /- main:/);
  assert.match(fromJson.text, /- button "Save" \[ref=e21\]/);
});

test('compactSnapshotText preserves Shadow DOM/iframe status text, single-quoted roles, subtree --find, and --all scaling', () => {
  const complexYaml = [
    '- main [ref=f1e2]:',
    '  - generic [ref=f1e3]:',
    '    - textbox "Enter PIN" [ref=f1e40]',
    '    - button "Unlock Vault" [ref=f1e41]',
    '    - text: SHADOW-VAULT-OPEN-773',
    '  - iframe [ref=f1e44]:',
    '    - /baseURI: http://127.0.0.1:18922/frame',
    '    - generic [ref=f2e1]:',
    '      - button "Reveal Frame Token" [ref=f2e3]',
    '      - generic [ref=f2e4]: IFRAME-TOKEN-9941',
    "  - 'cell \"Inspect #17\" [ref=f1e137]':",
    "    - 'button \"Inspect #17\" [ref=f1e138]'",
    '  - row [ref=f1e734]:',
    '    - cell "#137" [ref=f1e735]',
    '    - cell "SECRET-ROW-137-OMEGA" [ref=f1e736]',
    '  - dialog "Row Details" [ref=f1e805]:',
    "    - 'heading \"Modal for Row #137\" [level=3] [ref=f1e806]'",
    '    - paragraph [ref=f1e807]: "Verified code: SECRET-ROW-137-OMEGA"',
    '    - button "Close Modal" [ref=f1e808]',
  ].join('\n');

  const compact = compactSnapshotText(complexYaml);
  assert.match(compact.text, /- text: SHADOW-VAULT-OPEN-773/);
  assert.match(compact.text, /- iframe \[ref=f1e44\]:/);
  assert.match(compact.text, /- \/baseURI: http:\/\/127\.0\.0\.1:18922\/frame/);
  assert.match(compact.text, /- generic \[ref=f2e4\]: IFRAME-TOKEN-9941/);
  assert.equal(compact.text.includes('- generic [ref=f1e3]:'), false);
  assert.equal(compact.text.includes('- generic [ref=f2e1]:'), false);

  // --find ignores [ref=...] IDs and expands small subtrees like <dialog>
  const find137 = compactSnapshotText(complexYaml, { find: '137' });
  assert.equal(find137.text.includes('Inspect #17'), false);
  assert.match(find137.text, /SECRET-ROW-137-OMEGA/);

  const findDialog = compactSnapshotText(complexYaml, { find: 'dialog' });
  assert.equal(findDialog.lines, 4);
  assert.match(findDialog.text, /Modal for Row #137/);
  assert.match(findDialog.text, /Close Modal/);

  // --all raises default char cap past 6000 when maxChars is omitted
  const manyLines = Array.from({ length: 180 }, (_, i) => `- row "Story ${i + 1} with a long title payload for char cap check" [ref=e${i + 1}]`).join('\n');
  const allRes = compactSnapshotText(manyLines, { all: true, maxLines: 200 });
  assert.equal(allRes.lines, 180);
  assert.equal(allRes.truncated, false);
});

test('parseConsoleIssues and parseFailedRequests filter levels/statuses and respect limit', () => {
  const consoleText = [
    '[LOG] mounted @ http://localhost:3000/app.js:1',
    '[INFO] ready',
    '[ERROR] Uncaught TypeError: boom @ http://localhost:3000/app.js:42',
    '[WARNING] Deprecated prop @ http://localhost:3000/app.js:10',
    '[ERROR] Second error @ http://localhost:3000/app.js:99',
  ].join('\n');

  const issues = parseConsoleIssues(consoleText, { limit: 2 });
  assert.deepEqual(issues, [
    { level: 'error', text: 'Uncaught TypeError: boom', location: 'http://localhost:3000/app.js:42' },
    { level: 'warning', text: 'Deprecated prop', location: 'http://localhost:3000/app.js:10' },
  ]);

  const jsonIssues = parseConsoleIssues([
    { level: 'debug', text: 'skip' },
    { level: 'warn', message: 'slow render' },
    { type: 'error', text: 'boom' },
  ], { limit: 1 });
  assert.deepEqual(jsonIssues, [{ level: 'warning', text: 'slow render' }]);

  const reqText = [
    '1. [GET] http://localhost:3000/ => [200] OK',
    '2. [GET] http://localhost:3000/assets.css => [304] Not Modified',
    '3. [POST] http://localhost:3000/api/fail => [500] Internal Server Error',
    '4. [GET] http://localhost:3000/api/timeout => [FAILED] net::ERR_TIMED_OUT',
    '5. [GET] http://localhost:3000/api/missing => [404] Not Found',
  ].join('\n');

  const failed = parseFailedRequests(reqText, { limit: 2 });
  assert.deepEqual(failed, [
    { index: 3, method: 'POST', url: 'http://localhost:3000/api/fail', status: 500, statusText: 'Internal Server Error', failed: true },
    { index: 4, method: 'GET', url: 'http://localhost:3000/api/timeout', status: null, statusText: 'net::ERR_TIMED_OUT', failed: true },
  ]);

  const jsonFailed = parseFailedRequests([
    { method: 'get', url: 'http://localhost/ok', status: 200 },
    { method: 'post', url: 'http://localhost/bad', status: 422, statusText: 'Unprocessable' },
  ]);
  assert.equal(jsonFailed.length, 1);
  assert.equal(jsonFailed[0].status, 422);
});

test('browserInspect, browserRun, browserOpen, browserSnapshot, browserScreenshot, browserClose, browserSessions, and browserCmd work with stubbed CLI', async () => {
  const dir = makeTmpHome();
  try {
    const calls = [];
    const execStub = async (_bin, args, opts) => {
      calls.push({ args, env: opts.env });
      const cmd = args.find((a) => !a.startsWith('-'));
      if (cmd === 'goto') {
        const err = new Error('Session is not open');
        err.stderr = 'Session "spa" is not open';
        throw err;
      }
      if (cmd === 'open') {
        return {
          stdout: JSON.stringify({
            pid: 4321,
            snapshot: '- main:\n  - button "Go" [ref=e1]',
          }),
          stderr: '',
        };
      }
      if (cmd === 'run-code') {
        const codeArg = args[args.indexOf('run-code') + 1];
        if (codeArg.includes('document.readyState')) {
          return {
            stdout: JSON.stringify({
              result: JSON.stringify({
                url: 'http://localhost:3000/',
                title: 'Demo SPA',
                readyState: 'complete',
                textPreview: 'Hello SPA',
              }),
            }),
            stderr: '',
          };
        }
        return {
          stdout: JSON.stringify({ result: JSON.stringify({ submitted: true, count: 1 }) }),
          stderr: '',
        };
      }
      if (cmd === 'snapshot') {
        const fileFlag = args.find((a) => a.startsWith('--filename='));
        const filePath = fileFlag ? fileFlag.slice('--filename='.length) : null;
        const snapYaml = [
          '- main:',
          '  - heading "Todo App" [level=1]',
          '  - generic:',
          '    - textbox "New todo" [ref=e2]',
          '    - button "Add" [ref=e3]',
        ].join('\n');
        if (filePath) fs.writeFileSync(filePath, snapYaml);
        return { stdout: JSON.stringify({ snapshot: { file: filePath } }), stderr: '' };
      }
      if (cmd === 'console') {
        return { stdout: JSON.stringify({ result: '[ERROR] Broken widget @ http://localhost:3000/app.js:7' }), stderr: '' };
      }
      if (cmd === 'requests') {
        return { stdout: JSON.stringify({ result: '1. [POST] http://localhost:3000/api/fail => [500] Boom' }), stderr: '' };
      }
      if (cmd === 'screenshot') {
        const fileFlag = args.find((a) => a.startsWith('--filename='));
        const shotPath = fileFlag.slice('--filename='.length);
        fs.writeFileSync(shotPath, 'fake-png-bytes');
        return { stdout: JSON.stringify({ file: shotPath }), stderr: '' };
      }
      if (cmd === 'close') {
        return { stdout: JSON.stringify({ status: 'closed' }), stderr: '' };
      }
      if (cmd === 'close-all') {
        return { stdout: JSON.stringify({ closed: ['spa', 'other'] }), stderr: '' };
      }
      if (cmd === 'list') {
        return { stdout: JSON.stringify({ browsers: [{ name: 'spa', status: 'open', browserType: 'chromium' }] }), stderr: '' };
      }
      if (cmd === 'reload') {
        return { stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    };

    const deps = {
      homeDir: dir,
      env: {},
      findExecutable: () => '/usr/bin/playwright-cli',
      execFileAsync: execStub,
    };

    // browserOpen
    const opened = await browserOpen('http://localhost:3000/', { session: 'spa', homeDir: dir }, deps);
    assert.equal(opened.session, 'spa');
    assert.equal(opened.pid, 4321);
    assert.match(opened.snapshot, /button "Go" \[ref=e1\]/);
    assert.match(util.inspect(opened), /BrowserOpen\(session=spa, pid=4321/);

    // browserInspect (goto fails with "not open" -> falls back to open -> run-code + snapshot + console + requests)
    const inspected = await browserInspect('http://localhost:3000/', { session: 'spa', waitText: 'Todo App', homeDir: dir }, deps);
    assert.equal(inspected.title, 'Demo SPA');
    assert.equal(inspected.readyState, 'complete');
    assert.match(inspected.snapshot, /textbox "New todo" \[ref=e2\]/);
    assert.equal(inspected.consoleErrors.length, 1);
    assert.equal(inspected.failedRequests.length, 1);
    assert.equal(
      calls.every((c) => c.env.PLAYWRIGHT_MCP_OUTPUT_DIR.startsWith(path.join(dir, 'data', 'browser', 'sessions'))),
      true,
    );
    assert.match(util.inspect(inspected), /BrowserInspect\(session=spa/);
    assert.match(util.inspect(inspected), /consoleIssues \(1\):/);
    assert.match(util.inspect(inspected), /failedRequests \(1\):/);

    // browserRun with check + snapshot
    const runRes = await browserRun('spa', 'return { submitted: true };', { check: true, snapshot: true, homeDir: dir }, deps);
    assert.deepEqual(runRes.result, { submitted: true, count: 1 });
    assert.equal(runRes.consoleErrors.length, 1);
    assert.equal(runRes.failedRequests.length, 1);
    assert.match(runRes.snapshot, /button "Add" \[ref=e3\]/);
    assert.match(util.inspect(runRes), /BrowserRun\(session=spa/);

    // browserSnapshot with find filter
    const snapRes = await browserSnapshot('spa', { find: 'Add', homeDir: dir }, deps);
    assert.equal(snapRes.lines, 1);
    assert.match(snapRes.snapshot, /button "Add" \[ref=e3\]/);
    assert.match(util.inspect(snapRes), /BrowserSnapshot\(session=spa/);

    // browserScreenshot saves under $FSTACK_HOME/data/browser/shots
    const shotRes = await browserScreenshot('spa', { fullPage: true, homeDir: dir }, deps);
    assert.equal(shotRes.fullPage, true);
    assert.equal(shotRes.file.startsWith(path.join(dir, 'data', 'browser', 'shots')), true);
    assert.equal(fs.readFileSync(shotRes.file, 'utf8'), 'fake-png-bytes');

    // browserSessions
    const sessionsRes = await browserSessions({ all: true, homeDir: dir }, deps);
    assert.equal(sessionsRes.browsers.length, 1);
    assert.equal(sessionsRes.browsers[0].name, 'spa');

    // browserCmd URL guard + passthrough
    await assert.rejects(
      () => browserCmd('spa', 'goto', ['http://10.0.0.1/'], { homeDir: dir }, deps),
      (err) => err instanceof BrowserError && err.kind === 'bad-url',
    );
    const cmdRes = await browserCmd('spa', 'reload', [], { homeDir: dir }, deps);
    assert.deepEqual(cmdRes.result, { ok: true });

    // browserClose single and --all
    const closeOne = await browserClose('spa', { homeDir: dir }, deps);
    assert.equal(closeOne.status, 'closed');
    const closeAll = await browserClose({ all: true, homeDir: dir }, {}, deps);
    assert.deepEqual(closeAll.closed, ['spa', 'other']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runBrowserCli handles stdin (-), --check, --snapshot, unknown command (exit 2), missing bin, and capability gate', async () => {
  const dir = makeTmpHome();
  try {
    const cliDeps = {
      homeDir: dir,
      env: {},
      findExecutable: () => '/usr/bin/playwright-cli',
      stdin: Readable.from(['await page.click("button"); return { ok: true };']),
      execFileAsync: async (_bin, args) => {
        const cmd = args.find((a) => !a.startsWith('-'));
        if (cmd === 'run-code') {
          return { stdout: JSON.stringify({ result: JSON.stringify({ ok: true }) }), stderr: '' };
        }
        if (cmd === 'snapshot') {
          return { stdout: JSON.stringify({ snapshot: '- button "Done" [ref=e9]' }), stderr: '' };
        }
        if (cmd === 'console') {
          return { stdout: JSON.stringify({ result: '[WARNING] Slow API' }), stderr: '' };
        }
        if (cmd === 'requests') {
          return { stdout: JSON.stringify({ result: '1. [GET] http://localhost:3000/bad => [500] Err' }), stderr: '' };
        }
        return { stdout: '{}', stderr: '' };
      },
    };

    const runOut = await captureStreams(() => runBrowserCli(['run', '-s', 'cli-test', '-', '--check', '--snapshot'], cliDeps));
    assert.equal(runOut.value, 0);
    assert.match(runOut.stdout, /"ok": true/);
    assert.match(runOut.stdout, /Console issues \(1\):/);
    assert.match(runOut.stdout, /Failed requests \(1\):/);
    assert.match(runOut.stdout, /Snapshot \(1\/1 lines\):\n- button "Done" \[ref=e9\]/);

    // Unknown command returns 2
    const unknownOut = await captureStreams(() => runBrowserCli(['bogus'], cliDeps));
    assert.equal(unknownOut.value, 2);
    assert.match(unknownOut.stderr, /Unknown subcommand: bogus/);

    // Missing binary suggests npm install -g @playwright/cli
    await assert.rejects(
      () => runPlaywrightCli(['list'], { homeDir: dir }, { env: {}, findExecutable: () => null }),
      (err) => err instanceof BrowserError && err.kind === 'missing-bin' && /npm install -g @playwright\/cli/.test(err.message),
    );
    const missingOut = await captureStreams(() => runBrowserCli(['sessions'], { homeDir: dir, env: {}, findExecutable: () => null }));
    assert.equal(missingOut.value, 1);
    assert.match(missingOut.stderr, /npm install -g @playwright\/cli/);

    // capabilities.browser=false gate rejects in SDK and exits 1 in CLI
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { browser: false } }));
    await assert.rejects(
      () => browserSessions({ homeDir: dir, env: {} }, { findExecutable: () => '/usr/bin/playwright-cli' }),
      /disabled/,
    );
    const gateOut = await captureStreams(() => runBrowserCli(['sessions'], { homeDir: dir, env: {}, findExecutable: () => '/usr/bin/playwright-cli' }));
    assert.equal(gateOut.value, 1);
    assert.match(gateOut.stderr, /disabled/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('browserRun delta checks, browserNetwork, and cmd --help passthrough work cleanly', async () => {
  const dir = makeTmpHome();
  try {
    let phase = 1;
    const seenArgs = [];
    const deps = {
      homeDir: dir,
      env: {},
      findExecutable: () => '/usr/bin/playwright-cli',
      execFileAsync: async (_bin, args) => {
        seenArgs.push(args);
        const cmd = args.find((a) => !a.startsWith('-'));
        if (cmd === 'goto') return { stdout: '{}', stderr: '' };
        if (cmd === 'run-code') {
          const code = args[args.indexOf('run-code') + 1];
          if (code.includes('document.readyState')) {
            return { stdout: JSON.stringify({ result: JSON.stringify({ url: 'http://127.0.0.1:9999/', title: 'T', readyState: 'complete', textPreview: 'ok' }) }), stderr: '' };
          }
          phase = 2;
          return { stdout: JSON.stringify({ result: JSON.stringify({ ok: true }) }), stderr: '' };
        }
        if (cmd === 'snapshot') return { stdout: JSON.stringify({ snapshot: '- button "Ok" [ref=e1]' }), stderr: '' };
        if (cmd === 'console') {
          const lines = phase === 1
            ? '[WARNING] Init warn @ http://127.0.0.1:9999/a.js:1'
            : '[WARNING] Init warn @ http://127.0.0.1:9999/a.js:1\n[ERROR] Step boom @ http://127.0.0.1:9999/b.js:9';
          return { stdout: JSON.stringify({ result: lines }), stderr: '' };
        }
        if (cmd === 'requests') {
          const lines = phase === 1
            ? '1. [GET] http://127.0.0.1:9999/api/cfg => [403] Forbidden'
            : '1. [GET] http://127.0.0.1:9999/api/cfg => [403] Forbidden\n2. [POST] http://127.0.0.1:9999/api/save => [500] Internal Server Error';
          return { stdout: JSON.stringify({ result: lines }), stderr: '' };
        }
        if (cmd === 'request') {
          return { stdout: JSON.stringify({ result: '#2 [POST] http://127.0.0.1:9999/api/save\n  status: [500]' }), stderr: '' };
        }
        if (cmd === 'request-body') return { stdout: JSON.stringify({ result: '{"x":1}' }), stderr: '' };
        if (cmd === 'response-body') return { stdout: JSON.stringify({ result: '{"err":"fail"}' }), stderr: '' };
        if (cmd === 'route') {
          if (args.includes('--help')) return { stdout: 'playwright-cli route <pattern> help text', stderr: '' };
          return { stdout: JSON.stringify({ result: 'Route added' }), stderr: '' };
        }
        if (cmd === 'route-list') return { stdout: JSON.stringify({ result: '1. **/api/cfg' }), stderr: '' };
        if (cmd === 'unroute') return { stdout: JSON.stringify({ result: 'Removed' }), stderr: '' };
        return { stdout: '{}', stderr: '' };
      },
    };

    await browserInspect('http://127.0.0.1:9999/', { session: 'delta', homeDir: dir }, deps);
    const runOut = await captureStreams(() => runBrowserCli(['run', '-s', 'delta', 'return 1;', '--check', '--snapshot'], deps));
    assert.equal(runOut.value, 0);
    assert.match(runOut.stdout, /New console issues \(1, \+1 earlier\):/);
    assert.match(runOut.stdout, /Step boom @ http:\/\/127\.0\.0\.1:9999\/b\.js:9/);
    assert.match(runOut.stdout, /New failed requests \(1, \+1 earlier\):/);
    assert.match(runOut.stdout, /\[POST\] http:\/\/127\.0\.0\.1:9999\/api\/save => \[500\] Internal Server Error/);
    assert.match(runOut.stdout, /Snapshot \(1\/1 lines\):/);

    // network list / show / mock / mocks / unmock
    const netList = await browserNetwork('delta', { failed: true, homeDir: dir }, deps);
    assert.equal(netList.count, 2);
    assert.equal(parseRequestsList(netList.raw).length, 2);

    const netShow = await browserNetwork('delta', { action: 'show', index: 2, homeDir: dir }, deps);
    assert.equal(netShow.requestBody, '{"x":1}');
    assert.equal(netShow.responseBody, '{"err":"fail"}');

    const mockCli = await captureStreams(() => runBrowserCli(
      ['network', '-s', 'delta', 'mock', '**/api/cfg', '--status', '200', '--content-type', 'application/json', '--body', '{"ok":true}', '--header', 'x-test: 1'],
      deps,
    ));
    assert.equal(mockCli.value, 0);
    assert.match(mockCli.stdout, /Route added/);

    // cmd forwards --help without --json and without swallowing into fstack browser help
    const cmdHelp = await captureStreams(() => runBrowserCli(['cmd', '-s', 'delta', 'route', '--help'], deps));
    assert.equal(cmdHelp.value, 0);
    assert.match(cmdHelp.stdout, /playwright-cli route <pattern> help text/);
    const helpCall = seenArgs.find((a) => a.includes('route') && a.includes('--help'));
    assert.equal(Boolean(helpCall && !helpCall.includes('--json')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
