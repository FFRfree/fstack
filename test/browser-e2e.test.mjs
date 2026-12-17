import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBrowserEvalFixtures } from './fixtures/browser-target.mjs';
import { browserInspect, browserNetwork, browserRun, browserClose } from '../capabilities/browser/browser.mjs';
import { findExecutable } from '../capabilities/ops/doctor.mjs';

// Deterministic browser cases ported from evals/browser. They drive the real `fstack browser` CLI / SDK against
// an ephemeral local target. The agent-level browser task lives in evals/blackbox/tasks/browser-spa-debug.mjs.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const FSTACK_BIN = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
const LIVE = process.env.FSTACK_LIVE === '1';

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
      if (stdin !== null) child.stdin.end(stdin);
    });
    stats.maxOutputChars = Math.max(stats.maxOutputChars, res.stdout.length);
    return { ...res, data: parseJson ? JSON.parse(res.stdout) : null };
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
    assert.match(init.data.textPreview, /Unlock Vault sealed/);
    assert.match(init.data.textPreview, /Embedded Frame Panel/);
    assert.match(init.data.snapshot, /- text: sealed/);
    assert.match(init.data.snapshot, /- iframe \[ref=/);
    assert.match(init.data.snapshot, /\/baseURI: .*\/frame/);
    assert.match(init.data.snapshot, /- generic \[ref=[^\]]+\]: locked/);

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
    assert.match(afterUnlock.data.snapshot, /SHADOW-VAULT-OPEN-773/);
    assert.match(afterUnlock.data.snapshot, /IFRAME-TOKEN-9941/);

    const find137 = await cli(['snapshot', '-s', session, '--find', '137', '--json']);
    assert.match(find137.data.snapshot, /SECRET-ROW-137-OMEGA/);
    assert.equal(find137.data.snapshot.includes('Inspect #17'), false);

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

    const show = await cli(['network', 'show', String(postEntry.index), '-s', session, '--json']);
    assert.match(show.data.details, /x-telemetry-key:\s*tkey-2026-xyz/i);
    assert.match(show.data.requestBody, /"event":"manual_probe"/);
    assert.match(show.data.responseBody, /"ackId":"ACK-8821"/);

    const routeHelp = await cli(['cmd', '-s', session, 'route', '--help'], { parseJson: false });
    assert.match(routeHelp.stdout, /playwright-cli route <pattern>/);
    assert.match(routeHelp.stdout, /--status/);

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
  let steps = 0;
  try {
    const inspected = await browserInspect({
      url: ctx.urls.net,
      session,
      homeDir: ctx.homeDir,
      waitText: 'Config locked',
    });
    steps += 1;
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
    return { steps };
  } finally {
    await browserClose({ session, homeDir: ctx.homeDir }).catch(() => {});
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

const hasPlaywright = Boolean(findExecutable(process.env.FSTACK_BROWSER_BIN || 'playwright-cli', process.env));

describe('browser deterministic e2e', { skip: hasPlaywright ? false : 'playwright-cli not found in PATH' }, () => {
  let homeDir;
  let cwd;
  let fixtures;
  let ctx;

  before(async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-browser-eval-home-'));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-browser-eval-cwd-'));
    fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ capabilities: { browser: true } }));
    fixtures = await startBrowserEvalFixtures();
    ctx = { homeDir, cwd, env: { ...process.env, FSTACK_HOME: homeDir }, urls: fixtures.urls };
  });

  after(async () => {
    await fixtures?.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('spa-debug: hydration, console errors, failed requests, delta --check, screenshot isolation', async () => {
    await runSpaDebugCase(ctx);
  });

  it('complex-dom: shadow DOM, iframe, --find subtree, --all --max-lines', async () => {
    await runComplexDomCase(ctx);
  });

  it('network-capture-mock: structured network list, show, mock/unmock reload', async () => {
    await runNetworkCaptureCase(ctx);
  });

  it('sdk-composition: browserInspect/Network/Run/Close deep-path module API', async () => {
    await runSdkCase(ctx);
  });

  it('hygiene-check: cwd clean and no leaked browser sessions', async () => {
    assert.deepEqual(fs.readdirSync(cwd), [], 'cwd must stay clean');
    const { cli } = createRunner(ctx.env, cwd);
    const sessionsRes = await cli(['sessions', '--json']).catch(() => ({ data: { browsers: [] } }));
    assert.deepEqual((sessionsRes.data?.browsers || []).map((b) => b.name), [], 'no browser sessions may leak');
  });

  it('live-smoke: inspect a real public page', { skip: LIVE ? false : 'set FSTACK_LIVE=1 to run host live smoke' }, async () => {
    await runLiveSmokeCase(ctx);
  });
});
