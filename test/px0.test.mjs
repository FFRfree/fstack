import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { runDoctor } from '../capabilities/ops/doctor.mjs';
import {
  Px0Error,
  buildPx0Url,
  parseTargetSpec,
  px0Open,
  px0State,
  px0Stop,
  px0Url,
  resolvePx0Config,
  resolveWorkspaceTarget,
  runPx0Cli,
} from '../capabilities/px0/px0.mjs';

const execFileAsync = promisify(execFile);
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-px0-test-'));
}

test('parseTargetSpec parses :line suffixes while preserving literal filenames with colons', () => {
  const dir = makeTmpDir();
  try {
    const colonFile = path.join(dir, 'foo:12');
    fs.writeFileSync(colonFile, 'hello\n');

    assert.deepEqual(parseTargetSpec('/tmp/a/b.ts:42'), { target: '/tmp/a/b.ts', line: 42 });
    assert.deepEqual(parseTargetSpec('/tmp/a/b.ts:42', '99'), { target: '/tmp/a/b.ts', line: 99 });
    assert.deepEqual(parseTargetSpec(colonFile), { target: colonFile, line: undefined });
    assert.throws(() => parseTargetSpec(''), Px0Error);
    assert.throws(() => parseTargetSpec('/tmp/a.ts', '0'), Px0Error);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveWorkspaceTarget resolves git top-level, exactDir override, and plain directories', () => {
  const root = makeTmpDir();
  const repo = path.join(root, 'repo');
  const sub = path.join(repo, 'src', 'nested');
  const fileInRepo = path.join(sub, 'app.mjs');
  const plainDir = path.join(root, 'plain');
  const plainFile = path.join(plainDir, 'notes.txt');

  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(fileInRepo, 'export default 1;\n');
  fs.writeFileSync(plainFile, 'plain\n');
  execFileSync('git', ['init', repo], { stdio: 'ignore' });

  try {
    const fromFile = resolveWorkspaceTarget(fileInRepo);
    assert.equal(fromFile.workspaceRoot, fs.realpathSync(repo));
    assert.equal(fromFile.relPath, 'src/nested/app.mjs');
    assert.equal(fromFile.gitRoot, fs.realpathSync(repo));
    assert.equal(fromFile.isDir, false);

    const fromSubdir = resolveWorkspaceTarget(sub);
    assert.equal(fromSubdir.workspaceRoot, fs.realpathSync(repo));
    assert.equal(fromSubdir.relPath, 'src/nested');
    assert.equal(fromSubdir.isDir, true);

    const exact = resolveWorkspaceTarget(fileInRepo, { exactDir: true });
    assert.equal(exact.workspaceRoot, fs.realpathSync(sub));
    assert.equal(exact.relPath, 'app.mjs');
    assert.equal(exact.gitRoot, '');

    const fromPlainFile = resolveWorkspaceTarget(plainFile);
    assert.equal(fromPlainFile.workspaceRoot, fs.realpathSync(plainDir));
    assert.equal(fromPlainFile.relPath, 'notes.txt');
    assert.equal(fromPlainFile.gitRoot, '');

    assert.throws(() => resolveWorkspaceTarget(path.join(root, 'missing.txt')), (err) => err instanceof Px0Error && err.kind === 'not-found');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildPx0Url and resolvePx0Config construct valid URLs', () => {
  assert.equal(
    buildPx0Url('https://px0.example.com/', '/w/abc123/', { path: 'dir/file name.md', line: 12 }),
    'https://px0.example.com/w/abc123/?path=dir%2Ffile+name.md&line=12',
  );
  assert.equal(
    buildPx0Url('http://127.0.0.1:8423', 'w/abc123'),
    'http://127.0.0.1:8423/w/abc123/',
  );

  const cfg = resolvePx0Config({
    config: { px0: { local_url: 'http://127.0.0.1:8423/', public_url: 'https://px0.example.com/' } },
    env: {},
  });
  assert.deepEqual(cfg, { localUrl: 'http://127.0.0.1:8423', publicUrl: 'https://px0.example.com', timeoutMs: 5000 });
  assert.throws(() => resolvePx0Config({ config: { px0: { public_url: 'ftp://bad' } }, env: {} }), Px0Error);
});

test('px0 SDK and CLI register workspaces, enforce Origin header, list/stop, and run doctor', async () => {
  const root = makeTmpDir();
  const fstackHome = path.join(root, 'fstack');
  const repo = path.join(root, 'demo-repo');
  const subFile = path.join(repo, 'docs', 'guide.md');
  fs.mkdirSync(fstackHome, { recursive: true });
  fs.mkdirSync(path.dirname(subFile), { recursive: true });
  fs.writeFileSync(subFile, '# guide\nline2\n');
  execFileSync('git', ['init', repo], { stdio: 'ignore' });

  const requests = [];
  let expectedOrigin = '';
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, origin: req.headers.origin, body });

      if (req.method === 'POST' && req.headers.origin !== expectedOrigin) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('request did not come from px0');
        return;
      }
      if (req.method === 'GET' && req.url === '/api/wb/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.1.21',
          cwd: root,
          items: [{ id: 'abc123def456', kind: 'dir', path: fs.realpathSync(repo), state: 'running', href: '/w/abc123def456/' }],
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/wb/open') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'abc123def456', href: '/w/abc123def456/' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/wb/stop') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${srv.address().port}`;
  expectedOrigin = localUrl;

  try {
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({
      capabilities: { px0: true },
      px0: { local_url: localUrl, public_url: 'https://px0.example.test' },
    }));

    // 1. SDK url with file:line
    const urlRes = await px0Url(`${subFile}:2`, { homeDir: fstackHome, env: {} });
    assert.equal(urlRes.id, 'abc123def456');
    assert.equal(urlRes.url, 'https://px0.example.test/w/abc123def456/?path=docs%2Fguide.md&line=2');
    assert.equal(urlRes.localUrl, `${localUrl}/w/abc123def456/?path=docs%2Fguide.md&line=2`);
    assert.equal(requests[0].origin, localUrl);
    assert.equal(requests[0].body.target, fs.realpathSync(repo));

    // Directory cannot take :line
    await assert.rejects(() => px0Url(`${repo}:5`, { homeDir: fstackHome, env: {} }), (err) => err instanceof Px0Error && err.kind === 'bad-arg');

    // 2. SDK open PR URL
    const prRes = await px0Open('https://github.com/px0-ai/px0/pull/1', { homeDir: fstackHome, env: {} });
    assert.equal(prRes.url, 'https://px0.example.test/w/abc123def456/');

    // 3. SDK state & stop
    const stateRes = await px0State({ homeDir: fstackHome, env: {} });
    assert.equal(stateRes.version, '0.1.21');
    assert.equal(stateRes.items[0].url, 'https://px0.example.test/w/abc123def456/');
    assert.deepEqual(await px0Stop('abc123def456', { homeDir: fstackHome, env: {} }), { ok: true, id: 'abc123def456' });

    // 4. CLI via fstack binary (shorthand + fstack/px0 import)
    const cliOut = await execFileAsync(BIN_PATH, ['px0', `${subFile}:2`], {
      cwd: root,
      env: { ...process.env, HOME: root, FSTACK_HOME: fstackHome },
      encoding: 'utf8',
    });
    assert.equal(cliOut.stdout.trim(), 'https://px0.example.test/w/abc123def456/?path=docs%2Fguide.md&line=2');

    const sdkOut = await execFileAsync(BIN_PATH, ['-e', `import { px0State, px0Url } from 'fstack/capabilities/px0/px0.mjs'; const r1 = await px0State(); const r2 = await px0State(); console.log(r1.items.length + ',' + r2.items.length);`], {
      cwd: root,
      env: { ...process.env, HOME: root, FSTACK_HOME: fstackHome },
      encoding: 'utf8',
    });
    assert.equal(sdkOut.stdout.trim(), '1,1');

    // Bad CLI flag -> exit 2
    assert.equal(await runPx0Cli(['--nope'], { homeDir: fstackHome, env: {} }), 2);

    // 5. Doctor check
    const doc = await runDoctor({ homeDir: fstackHome, env: { ...process.env, HOME: root, FSTACK_HOME: fstackHome } });
    const px0Check = doc.checks.find((c) => c.name === 'px0');
    assert.equal(px0Check.status, 'OK');
    assert.match(px0Check.detail, /public=https:\/\/px0\.example\.test/);
  } finally {
    srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
