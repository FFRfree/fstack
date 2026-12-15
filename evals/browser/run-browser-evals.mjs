#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startBrowserEvalFixtures } from './fixtures.mjs';
import { browserInspect, browserNetwork, browserRun, browserClose } from '../../capabilities/browser/browser.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FSTACK_BIN = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

function parseEvalArgs(argv) {
  const opts = { live: false, json: false, caseName: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--live') { opts.live = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--case' && argv[i + 1]) { opts.caseName = argv[i + 1]; i += 1; continue; }
    if (a.startsWith('--case=')) { opts.caseName = a.slice('--case='.length); continue; }
    if (a === '-h' || a === '--help') {
      process.stdout.write(
        'Usage: node evals/browser/run-browser-evals.mjs [--case <name>] [--live] [--json]\n' +
        'Cases: spa-debug, complex-dom, network-capture-mock, sdk-composition' +
        ' (plus live-smoke with --live)\n',
      );
      process.exit(0);
    }
  }
  return opts;
}

function createRunner(env, cwd) {
  const stats = { steps: 0, maxOutputChars: 0 };
  async function cli(args, { parseJson = true, stdin = null } = {}) {
    stats.steps += 1;
    const res = await new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [FSTACK_BIN, 'browser', ...args],
        { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 45_000 },
        (err, stdout, stderr) => {
          if (err) {
            err.stdout = stdout;
            err.stderr = stderr;
            return reject(err);
          }
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        },
      );
      if (stdin !== null) {
        child.stdin.end(stdin);
      }
    });
    stats.maxOutputChars = Math.max(stats.maxOutputChars, res.stdout.length);
    return {
      ...res,
      data: parseJson ? JSON.parse(res.stdout) : null,
    };
  }
  return { cli, stats };
}

async function runSpaDebugCase(ctx) {
  const session = 'eval-spa';
  const { cli, stats } = createRunner(ctx.env, ctx.cwd);
  try {
    const init = await cli(['inspect', ctx.urls.spa, '-s', session, '--wait', "[data-testid='order-app']", '--json']);
    assert.equal(init.data.readyState, 'complete');
    assert.match(init.data.textPreview, /Order Console SPA/);
    assert.ok(init.data.consoleErrors.some((c) => c.level === 'warning' && /Legacy telemetry adapter/.test(c.text)));
    assert.ok(init.data.failedRequests.some((r) => r.status === 503 && r.url.includes('/api/telemetry/init')));
    assert.ok(init.data.snapshot.length <= 6500, `expected compact snapshot, got ${init.data.snapshot.length} chars`);

    // 1) 422 backend error
    const errStep = await cli(
      ['run', '-s', session, '--check', '--interactive', '--json', '-'],
      {
        stdin: `async (page) => {
          await page.getByLabel('SKU:').selectOption('widget-pro');
          await page.getByLabel('Qty:').fill('1');
          const [resp] = await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/orders')),
            page.getByRole('button', { name: 'Create Order' }).click(),
          ]);
          return { status: resp.status(), alert: await page.locator('[role="alert"]').innerText() };
        }`,
      },
    );
    assert.equal(errStep.data.result.status, 422);
    assert.match(errStep.data.result.alert, /SKU_OUT_OF_STOCK/);
    assert.equal(errStep.data.hasDeltaBaseline, true);
    assert.ok(errStep.data.newConsoleErrors.some((c) => /API failure 422/.test(c.text)));
    assert.ok(errStep.data.newFailedRequests.some((r) => r.status === 422 && r.url.includes('/api/orders')));

    // 2) Client validation error (zero new network failures!)
    const valStep = await cli(
      ['run', '-s', session, '--check', '--json', '-'],
      {
        stdin: `async (page) => {
          await page.getByLabel('SKU:').selectOption('widget-basic');
          await page.getByLabel('Qty:').fill('0');
          await page.getByRole('button', { name: 'Create Order' }).click();
          return { alert: await page.locator('[role="alert"]').innerText() };
        }`,
      },
    );
    assert.equal(valStep.data.result.alert, 'Invalid quantity');
    assert.ok(valStep.data.newConsoleErrors.some((c) => /ValidationError/.test(c.text)));
    assert.equal(valStep.data.newFailedRequests.length, 0, 'stale 422/503 must not re-appear in newFailedRequests');

    // 3) Valid creation + controlled input fill() filter (zero new errors)
    const okStep = await cli(
      ['run', '-s', session, '--check', '--json', '-'],
      {
        stdin: `async (page) => {
          await page.getByLabel('Qty:').fill('2');
          await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/orders') && r.status() === 201),
            page.getByRole('button', { name: 'Create Order' }).click(),
          ]);
          await page.getByLabel('Filter Orders:').fill('widget-basic');
          return {
            alert: await page.locator('[role="alert"]').innerText(),
            rows: await page.locator('[data-testid="orders-table"] tbody tr').count(),
          };
        }`,
      },
    );
    assert.equal(okStep.data.result.alert, 'Created ORD-103');
    assert.equal(okStep.data.result.rows, 2);
    assert.equal(okStep.data.newConsoleErrors.length, 0);
    assert.equal(okStep.data.newFailedRequests.length, 0);

    // 4) Screenshot isolated under $FSTACK_HOME/data/browser/shots
    const shot = await cli(['screenshot', '-s', session, '--full-page', '--json']);
    assert.equal(shot.data.file.startsWith(path.join(ctx.homeDir, 'data', 'browser', 'shots')), true);
    assert.ok(fs.statSync(shot.data.file).size > 1000);

    return stats;
  } finally {
    await cli(['close', '-s', session]).catch(() => {});
  }
}

async function runComplexDomCase(ctx) {
  const session = 'eval-dom';
  const { cli, stats } = createRunner(ctx.env, ctx.cwd);
  try {
    const init = await cli(['inspect', ctx.urls.dom, '-s', session, '--json']);
    // textPreview now traverses Shadow DOM and same-origin iframe in document order
    assert.match(init.data.textPreview, /Unlock Vault sealed/);
    assert.match(init.data.textPreview, /Embedded Frame Panel/);
    // Default compact snapshot preserves Shadow DOM & iframe text nodes + baseURI
    assert.match(init.data.snapshot, /- text: sealed/);
    assert.match(init.data.snapshot, /- iframe \[ref=/);
    assert.match(init.data.snapshot, /\/baseURI: .*\/frame/);
    assert.match(init.data.snapshot, /- generic \[ref=[^\]]+\]: locked/);

    // Interact across 30-level wrapper, Open Shadow DOM, and iframe
    const afterUnlock = await cli(
      ['run', '-s', session, '--snapshot', '--json', '-'],
      {
        stdin: `async (page) => {
          await page.getByRole('button', { name: 'Deep Nested Ping' }).click();
          await page.getByPlaceholder('Enter PIN').fill('4242');
          await page.getByRole('button', { name: 'Unlock Vault' }).click();
          await page.frameLocator('#inner-frame').getByRole('button', { name: 'Reveal Frame Token' }).click();
          return {
            deepBtn: await page.getByRole('button', { name: /Deep Nested Ping/ }).innerText(),
          };
        }`,
      },
    );
    assert.equal(afterUnlock.data.result.deepBtn, 'Deep Nested Ping (OK)');
    // Default compacted snapshot (without --all) preserves revealed Shadow DOM & iframe secrets
    assert.match(afterUnlock.data.snapshot, /SHADOW-VAULT-OPEN-773/);
    assert.match(afterUnlock.data.snapshot, /IFRAME-TOKEN-9941/);

    // --find 137 must NOT falsely match [ref=f1e137] ("Inspect #17")
    const find137 = await cli(['snapshot', '-s', session, '--find', '137', '--json']);
    assert.match(find137.data.snapshot, /SECRET-ROW-137-OMEGA/);
    assert.equal(find137.data.snapshot.includes('Inspect #17'), false);

    // Open <dialog> on row 137 and verify --find dialog returns full subtree in 1 call
    await cli(
      ['run', '-s', session, '--json', '-'],
      {
        stdin: `async (page) => {
          await page.locator('button[data-row="137"]').click();
          return { opened: true };
        }`,
      },
    );
    const findDialog = await cli(['snapshot', '-s', session, '--find', 'dialog', '--json']);
    assert.match(findDialog.data.snapshot, /Modal for Row #137/);
    assert.match(findDialog.data.snapshot, /Verified code: SECRET-ROW-137-OMEGA/);
    assert.match(findDialog.data.snapshot, /Close Modal/);

    // --all --max-lines 180 scales char budget instead of truncating at 6000 chars
    const allSnap = await cli(['snapshot', '-s', session, '--all', '--max-lines', '180', '--json']);
    assert.ok(allSnap.data.lines >= 120, `expected >= 120 lines with --all --max-lines 180, got ${allSnap.data.lines}`);

    return stats;
  } finally {
    await cli(['close', '-s', session]).catch(() => {});
  }
}

async function runNetworkCaptureCase(ctx) {
  const session = 'eval-net';
  const { cli, stats } = createRunner(ctx.env, ctx.cwd);
  try {
    const init = await cli(['inspect', ctx.urls.net, '-s', session, '--wait-text', 'Config locked', '--json']);
    assert.ok(init.data.failedRequests.some((r) => r.status === 403 && r.url.includes('/api/v1/secret-config')));

    const list1 = await cli(['network', '-s', session, '--json']);
    assert.ok(list1.data.requests.some((r) => r.url.includes('/api/v1/items') && r.status === 200));
    assert.ok(list1.data.requests.some((r) => r.url.includes('/api/v1/secret-config') && r.status === 403));

    // Trigger POST /api/v1/telemetry
    const postRun = await cli(
      ['run', '-s', session, '--check', '--json', '-'],
      {
        stdin: `async (page) => {
          await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/v1/telemetry')),
            page.getByRole('button', { name: 'Send Telemetry' }).click(),
          ]);
          return { statusText: await page.locator('#telemetry-status').innerText() };
        }`,
      },
    );
    assert.equal(postRun.data.result.statusText, 'Telemetry ack: ACK-8821');

    const postList = await cli(['network', '-s', session, '--filter', 'telemetry', '--json']);
    const postEntry = postList.data.requests.find((r) => r.method === 'POST');
    assert.ok(postEntry && postEntry.index, 'expected numbered POST /api/v1/telemetry request');

    // Single round-trip inspection via `network show <index>`
    const show = await cli(['network', 'show', String(postEntry.index), '-s', session, '--json']);
    assert.match(show.data.details, /x-telemetry-key:\s*tkey-2026-xyz/i);
    assert.match(show.data.requestBody, /"event":"manual_probe"/);
    assert.match(show.data.responseBody, /"ackId":"ACK-8821"/);

    // `cmd route --help` must forward --help to playwright-cli rather than printing fstack help
    const routeHelp = await cli(['cmd', '-s', session, 'route', '--help'], { parseJson: false });
    assert.match(routeHelp.stdout, /playwright-cli route <pattern>/);
    assert.match(routeHelp.stdout, /--status/);

    // Mock /api/v1/secret-config -> 200, reload, verify UI & zero newFailedRequests
    await cli([
      'network', 'mock', '**/api/v1/secret-config', '-s', session,
      '--status', '200',
      '--content-type', 'application/json',
      '--body', '{"featureFlag":"beta-ai","secretCode":"MOCKED-999"}',
      '--json',
    ]);
    const mocks = await cli(['network', 'mocks', '-s', session, '--json']);
    assert.match(mocks.data.result, /\*\*\/api\/v1\/secret-config/);

    const reloaded = await cli(
      ['run', '-s', session, '--check', '--json', '-'],
      {
        stdin: `async (page) => {
          await page.reload();
          await page.getByText('Config unlocked').waitFor({ state: 'visible', timeout: 5000 });
          return { configBox: await page.locator('#config-box').innerText() };
        }`,
      },
    );
    assert.equal(reloaded.data.result.configBox, 'Config unlocked: beta-ai / MOCKED-999');
    assert.equal(reloaded.data.newFailedRequests.length, 0, 'mocked 200 reload must report 0 new failed requests');

    await cli(['network', 'unmock', '**/api/v1/secret-config', '-s', session, '--json']);
    return stats;
  } finally {
    await cli(['close', '-s', session]).catch(() => {});
  }
}

async function runSdkCase(ctx) {
  const session = 'eval-sdk';
  const prevHome = process.env.FSTACK_HOME;
  process.env.FSTACK_HOME = ctx.homeDir;
  let steps = 0;
  let maxOutputChars = 0;
  try {
    const inspected = await browserInspect({
      url: ctx.urls.net,
      session,
      homeDir: ctx.homeDir,
      waitText: 'Config locked',
    });
    steps += 1;
    maxOutputChars = Math.max(maxOutputChars, inspected.snapshot.length);
    assert.equal(inspected.failedRequests.length, 1);

    const net = await browserNetwork({ session, homeDir: ctx.homeDir, filter: 'items' });
    steps += 1;
    assert.equal(net.count, 1);
    assert.equal(net.requests[0].status, 200);

    const stepped = await browserRun({
      session,
      code: `async (page) => {
        await page.getByRole('button', { name: 'Send Telemetry' }).click();
        await page.getByText('ACK-8821').waitFor({ state: 'visible', timeout: 5000 });
        return { ok: true };
      }`,
      homeDir: ctx.homeDir,
      check: true,
    });
    steps += 1;
    assert.equal(stepped.result.ok, true);
    assert.equal(stepped.newFailedRequests.length, 0);

    const closed = await browserClose({ session, homeDir: ctx.homeDir });
    steps += 1;
    assert.equal(closed.status, 'closed');
    return { steps, maxOutputChars };
  } finally {
    await browserClose({ session, homeDir: ctx.homeDir }).catch(() => {});
    if (prevHome === undefined) delete process.env.FSTACK_HOME;
    else process.env.FSTACK_HOME = prevHome;
  }
}

async function runLiveSmokeCase(ctx) {
  const session = 'eval-live';
  const { cli, stats } = createRunner(ctx.env, ctx.cwd);
  try {
    const hn = await cli(['inspect', 'https://news.ycombinator.com', '-s', session, '--depth', '12', '--all', '--max-lines', '150', '--json']);
    assert.equal(hn.data.readyState, 'complete');
    assert.ok(hn.data.snapshotLines >= 90, `expected >= 90 HN lines, got ${hn.data.snapshotLines}`);
    return stats;
  } finally {
    await cli(['close', '-s', session]).catch(() => {});
  }
}

async function main() {
  const opts = parseEvalArgs(process.argv.slice(2));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-browser-eval-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-browser-eval-cwd-'));
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ capabilities: { browser: true } }));

  const env = { ...process.env, FSTACK_HOME: homeDir };
  const fixtures = await startBrowserEvalFixtures();
  const ctx = { homeDir, cwd, env, urls: fixtures.urls };

  const allCases = [
    { name: 'spa-debug', fn: runSpaDebugCase },
    { name: 'complex-dom', fn: runComplexDomCase },
    { name: 'network-capture-mock', fn: runNetworkCaptureCase },
    { name: 'sdk-composition', fn: runSdkCase },
    ...(opts.live ? [{ name: 'live-smoke', fn: runLiveSmokeCase }] : []),
  ];

  const selected = opts.caseName
    ? allCases.filter((c) => c.name === opts.caseName)
    : allCases;
  if (selected.length === 0) {
    process.stderr.write(`Unknown eval case "${opts.caseName}"\n`);
    await fixtures.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
    process.exit(2);
  }

  const results = [];
  let failed = 0;
  try {
    for (const c of selected) {
      const t0 = Date.now();
      try {
        const metrics = await c.fn(ctx);
        results.push({
          name: c.name,
          ok: true,
          elapsedMs: Date.now() - t0,
          steps: metrics.steps,
          maxOutputChars: metrics.maxOutputChars,
        });
      } catch (err) {
        failed += 1;
        results.push({
          name: c.name,
          ok: false,
          elapsedMs: Date.now() - t0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Verify cwd stayed clean and no browser sessions leaked
    const cwdFiles = fs.readdirSync(cwd);
    const { cli } = createRunner(env, cwd);
    const sessionsRes = await cli(['sessions', '--json']).catch(() => ({ data: { browsers: [] } }));
    const leakedSessions = (sessionsRes.data?.browsers || []).map((b) => b.name);
    if (cwdFiles.length > 0 || leakedSessions.length > 0) {
      failed += 1;
      results.push({
        name: 'hygiene-check',
        ok: false,
        elapsedMs: 0,
        error: `cwdFiles=${JSON.stringify(cwdFiles)}, leakedSessions=${JSON.stringify(leakedSessions)}`,
      });
    } else {
      results.push({ name: 'hygiene-check', ok: true, elapsedMs: 0, steps: 1, maxOutputChars: 0 });
    }
  } finally {
    await fixtures.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: failed === 0, results }, null, 2)}\n`);
  } else {
    process.stdout.write('\nBrowser Evals Scorecard:\n');
    for (const r of results) {
      const badge = r.ok ? 'PASS' : 'FAIL';
      const meta = r.ok
        ? `steps=${r.steps ?? 0}, maxOut=${r.maxOutputChars ?? 0}c, ${r.elapsedMs}ms`
        : r.error;
      process.stdout.write(`  [${badge}] ${r.name.padEnd(22)} ${meta}\n`);
    }
  }

  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
