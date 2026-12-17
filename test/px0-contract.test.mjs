import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Deterministic cases ported from evals/px0 (agent cases live in evals/blackbox/tasks/px0-*.mjs).

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const FSTACK_BIN = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
const DEFAULT_PUBLIC_URL = 'https://px0.eval.test';

function wbIdForDir(dirPath) {
  return crypto.createHash('sha256').update(`dir\0${dirPath}`).digest('hex').slice(0, 12);
}

async function startPx0Fixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-px0-eval-'));
  const homeDir = path.join(root, 'fstack-home');
  const workDir = path.join(root, 'empty-cwd');
  const repoDirRaw = path.join(root, 'demo-repo');
  const plainDir = path.join(root, 'plain-notes');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(repoDirRaw, 'src'), { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  const appFileRaw = path.join(repoDirRaw, 'src', 'app.ts');
  const plainFileRaw = path.join(plainDir, 'todo.md');
  fs.writeFileSync(appFileRaw, [
    'export function greet(name: string) {',
    '  const cleaned = name.trim();',
    '  return `hello ${cleaned}`;',
    '}',
    '',
    'export function add(a: number, b: number) {',
    '  // updated line 8 below',
    '  return a + b;',
    '}',
  ].join('\n') + '\n');
  fs.writeFileSync(plainFileRaw, '# Todo\n- item 1\n');

  execFileSync('git', ['init', repoDirRaw], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDirRaw, 'config', 'user.email', 'eval@example.test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDirRaw, 'config', 'user.name', 'Eval'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDirRaw, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDirRaw, 'commit', '-m', 'init'], { stdio: 'ignore' });
  fs.appendFileSync(appFileRaw, '// uncommitted change\n');

  const repoDir = fs.realpathSync(repoDirRaw);
  const appFile = fs.realpathSync(appFileRaw);
  const plainFile = fs.realpathSync(plainFileRaw);
  const repoId = wbIdForDir(repoDir);
  const plainId = wbIdForDir(fs.realpathSync(plainDir));

  const openRequests = [];
  let expectedOrigin = '';
  const openedItems = new Map();

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      if (req.method === 'POST' && req.headers.origin !== expectedOrigin) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('request did not come from px0');
        return;
      }
      if (req.method === 'GET' && req.url === '/api/wb/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.1.21', cwd: root, items: Array.from(openedItems.values()) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/wb/open') {
        const target = String(body?.target || '');
        const id = wbIdForDir(target);
        const href = `/w/${id}/`;
        openRequests.push({ target, id, href, ts: Date.now() });
        openedItems.set(id, { kind: 'dir', path: target, state: 'running', href });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, href }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  expectedOrigin = localUrl;

  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
    capabilities: { px0: true },
    px0: { local_url: localUrl, public_url: DEFAULT_PUBLIC_URL, timeout_ms: 5000 },
  }, null, 2));

  return {
    root, homeDir, workDir, repoDir, appFile, plainFile, repoId, plainId,
    localUrl, publicUrl: DEFAULT_PUBLIC_URL, openRequests,
    env: { ...process.env, FSTACK_HOME: homeDir },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test('SKILL.md and px0 README keep the review-link routing anchors', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  const px0Doc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'px0', 'README.md'), 'utf8');
  assert.match(skillMd, /\bpx0\b/);
  assert.match(skillMd, /fstack px0/);
  assert.match(skillMd, /px0\/README\.md/);
  assert.match(px0Doc, /fstack px0 url/);
  assert.match(px0Doc, /fstack px0 ls/);
  assert.match(px0Doc, /px0Url/);
});

test('px0 CLI and SDK build exact review URLs against an isolated home, git repo, and mock Workbench', async () => {
  const ctx = await startPx0Fixtures();
  try {
    const { stdout: fileOut } = await execFileAsync(
      process.execPath,
      [FSTACK_BIN, 'px0', `${ctx.appFile}:8`, '--json'],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
    );
    const fileRes = JSON.parse(fileOut);
    assert.equal(fileRes.url, `${ctx.publicUrl}/w/${ctx.repoId}/?path=src%2Fapp.ts&line=8`);

    const { stdout: dirOut } = await execFileAsync(
      process.execPath,
      [FSTACK_BIN, 'px0', path.join(ctx.repoDir, 'src')],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
    );
    assert.equal(dirOut.trim(), `${ctx.publicUrl}/w/${ctx.repoId}/?path=src`);

    const { stdout: exactOut } = await execFileAsync(
      process.execPath,
      [FSTACK_BIN, 'px0', ctx.plainFile, '--exact'],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
    );
    assert.equal(exactOut.trim(), `${ctx.publicUrl}/w/${ctx.plainId}/?path=todo.md`);

    const { stdout: sdkOut } = await execFileAsync(
      process.execPath,
      [FSTACK_BIN, '-e', `import { px0Url } from 'fstack/capabilities/px0/px0.mjs'; console.log((await px0Url(${JSON.stringify(ctx.repoDir)})).url);`],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
    );
    assert.equal(sdkOut.trim(), `${ctx.publicUrl}/w/${ctx.repoId}/`);
  } finally {
    await ctx.close();
  }
});

test('live smoke: px0 workbench state is reachable on the host', { skip: process.env.FSTACK_LIVE !== '1' ? 'set FSTACK_LIVE=1 to run host live smoke' : false }, async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [FSTACK_BIN, 'px0', 'ls', '--json'],
    { cwd: REPO_ROOT, env: process.env, encoding: 'utf8' },
  );
  const data = JSON.parse(stdout);
  assert.equal(data.ok, true);
  assert.ok(data.version, 'expected px0 version from live workbench');
});
