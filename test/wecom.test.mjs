import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pushWecom, runWecomCli } from '../capabilities/wecom/send.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-wecom-test-'));
}

test('pushWecom posts signed JSON payload to configured hook_url', async () => {
  const dir = makeTmpDir();
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const secretFile = path.join(dir, 'webhook.secret');
    fs.writeFileSync(secretFile, 'top-secret-hmac\n');
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        capabilities: { wecom: true },
        wecom: { hook_url: `http://127.0.0.1:${port}/`, secret_file: secretFile },
      }),
    );

    const res = await pushWecom('hello from test', { homeDir: dir, env: {} });
    assert.equal(res.ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].body, JSON.stringify({ text: 'hello from test' }));
    const expectedSig = crypto
      .createHmac('sha256', 'top-secret-hmac')
      .update(received[0].body, 'utf8')
      .digest('hex');
    assert.equal(received[0].headers['x-hook-signature'], expectedSig);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runWecomCli skips gracefully when capabilities.wecom === false unless --strict', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ capabilities: { wecom: false } }),
    );
    const codeNormal = await runWecomCli(['ping'], { homeDir: dir, env: {} });
    assert.equal(codeNormal, 0);

    const codeStrict = await runWecomCli(['ping', '--strict'], { homeDir: dir, env: {} });
    assert.equal(codeStrict, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runWecomCli supports --file input', async () => {
  const dir = makeTmpDir();
  const msgFile = path.join(dir, 'report.txt');
  fs.writeFileSync(msgFile, 'line 1\nline 2\n');
  let captured = '';
  try {
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({ capabilities: { wecom: true }, wecom: { hook_url: 'http://127.0.0.1:9999/' } }),
    );
    const code = await runWecomCli(
      ['--file', msgFile],
      {
        homeDir: dir,
        env: {},
        fetchImpl: async (_url, init) => {
          captured = JSON.parse(init.body).text;
          return new Response('ok', { status: 200 });
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(captured, 'line 1\nline 2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
