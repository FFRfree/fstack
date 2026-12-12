import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  assertPublicHttpUrl,
  isShareUrl,
  redactSecret,
  runWebCli,
  webFetch,
  webSearch,
} from '../capabilities/web/web.mjs';

function makeTmpHome(config = {}, envVars = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-web-test-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  if (Object.keys(envVars).length > 0) {
    fs.writeFileSync(
      path.join(dir, '.env'),
      Object.entries(envVars).map(([k, v]) => `${k}=${v}`).join('\n'),
    );
  }
  return dir;
}

test('assertPublicHttpUrl rejects private, local, credentialed, and non-http URLs', () => {
  assert.doesNotThrow(() => assertPublicHttpUrl('https://example.com/article'));
  assert.doesNotThrow(() => assertPublicHttpUrl('https://220.181.38.148/'));
  assert.throws(() => assertPublicHttpUrl('file:///etc/passwd'), /http\/https/);
  assert.throws(() => assertPublicHttpUrl('http://127.0.0.1:8744/'), /private\/reserved/);
  assert.throws(() => assertPublicHttpUrl('http://169.254.169.254/latest'), /private\/reserved/);
  assert.throws(() => assertPublicHttpUrl('http://localhost:3000/'), /localhost/);
  assert.throws(() => assertPublicHttpUrl('https://user:pass@example.com/'), /credentials/);
});

test('isShareUrl recognizes supported share and dynamic domains', () => {
  assert.equal(isShareUrl('https://gemini.google.com/share/abc123'), true);
  assert.equal(isShareUrl('https://chatgpt.com/share/xyz'), true);
  assert.equal(isShareUrl('https://v.douyin.com/iRNB/'), true);
  assert.equal(isShareUrl('https://xhslink.com/o/123'), true);
  assert.equal(isShareUrl('https://mp.weixin.qq.com/s/test'), true);
  assert.equal(isShareUrl('https://nodejs.org/en/docs'), false);
});

test('webSearch calls Exa /search and redacts apiKey in upstream errors', async () => {
  const dir = makeTmpHome({ capabilities: { web: { exa: true } } }, { EXA_API_KEY: 'secret-exa-key-999' });
  try {
    const res = await webSearch(
      { query: 'node sqlite', numResults: 2, domains: ['nodejs.org'] },
      {
        homeDir: dir,
        env: {},
        fetchImpl: async (url, init) => {
          assert.equal(url, 'https://api.exa.ai/search');
          const body = JSON.parse(init.body);
          assert.equal(body.query, 'node sqlite');
          assert.deepEqual(body.includeDomains, ['nodejs.org']);
          return new Response(
            JSON.stringify({
              requestId: 'req-1',
              costDollars: { total: 0.005 },
              results: [{ title: 'Node SQLite', url: 'https://nodejs.org/sqlite', text: 'Built-in sqlite' }],
            }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].title, 'Node SQLite');
    assert.equal(res.cost, 0.005);

    await assert.rejects(
      () => webSearch(
        { query: 'fail' },
        {
          homeDir: dir,
          env: {},
          fetchImpl: async () => new Response('bad key secret-exa-key-999', { status: 401 }),
        },
      ),
      (err) => {
        assert.equal(err.kind, 'auth');
        assert.equal(err.message.includes('secret-exa-key-999'), false);
        assert.equal(err.message.includes('[REDACTED]'), true);
        return true;
      },
    );
    assert.equal(redactSecret('abc secret-exa-key-999', 'secret-exa-key-999'), 'abc [REDACTED]');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('webFetch falls back to opencli on share URLs and Exa CRAWL_EMPTY_CONTENT', async () => {
  const dir = makeTmpHome(
    { capabilities: { web: { exa: true, opencli: true } } },
    { EXA_API_KEY: 'exa-key-123456' },
  );
  try {
    const exaCalls = [];
    const opencliCalls = [];
    const res = await webFetch(
      {
        urls: ['https://v.douyin.com/share123', 'https://example.com/empty-spa'],
        textChars: 12,
        via: 'auto',
      },
      {
        homeDir: dir,
        env: {},
        opencliBin: '/usr/bin/opencli',
        fetchImpl: async (url, init) => {
          exaCalls.push(JSON.parse(init.body));
          return new Response(
            JSON.stringify({
              results: [],
              statuses: [{ id: 'https://example.com/empty-spa', status: 'error', error: { tag: 'CRAWL_EMPTY_CONTENT' } }],
            }),
            { status: 200 },
          );
        },
        runOpencli: async (bin, args) => {
          opencliCalls.push({ bin, args });
          const targetUrl = args[args.indexOf('--url') + 1];
          return { stdout: `# Title for ${targetUrl}\nLong body content that exceeds limit`, stderr: '' };
        },
      },
    );

    assert.equal(exaCalls.length, 1);
    assert.deepEqual(exaCalls[0].urls, ['https://example.com/empty-spa']);
    assert.equal(opencliCalls.length, 2);
    assert.equal(res.results.length, 2);
    assert.equal(res.failures.length, 0);
    assert.equal(res.results.every((r) => r.provider === 'opencli' && r.text.length === 12), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runWebCli exits 1 and prints opencli suggestion when all fetches fail', async () => {
  const dir = makeTmpHome(
    { capabilities: { web: { exa: true, opencli: false } } },
    { EXA_API_KEY: 'exa-key-123456' },
  );
  try {
    let stderrOut = '';
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk) => {
      stderrOut += String(chunk);
      return true;
    };
    try {
      const code = await runWebCli(
        ['fetch', 'https://example.com/blocked'],
        {
          homeDir: dir,
          env: {},
          fetchImpl: async () => new Response(
            JSON.stringify({
              results: [{ url: 'https://example.com/blocked', title: 'Blocked', text: '' }],
              statuses: [{ id: 'https://example.com/blocked', status: 'error', error: 'CRAWL_EMPTY_CONTENT' }],
            }),
            { status: 200 },
          ),
        },
      );
      assert.equal(code, 1);
      assert.match(stderrOut, /opencli web read --url "https:\/\/example\.com\/blocked"/);
    } finally {
      process.stderr.write = origErr;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
