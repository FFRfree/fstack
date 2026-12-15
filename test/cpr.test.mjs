import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createCprServer, resolveCprConfig } from '../capabilities/cpr/router.mjs';

function makeMockUpstream(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    await handler(req, res, body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/v1` });
    });
  });
}

test('cpr handles tenant auth, model translation, sticky affinity, SSE usage, and 429 failover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-cpr-test-'));
  const up1Calls = [];
  const up2Calls = [];
  let failUp1 = false;

  const up1 = await makeMockUpstream((req, res, body) => {
    up1Calls.push({ headers: req.headers, body });
    if (failUp1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '10' });
      res.end('{"error":"rate_limited"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello ' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }], usage: { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 6 } } })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  const up2 = await makeMockUpstream((req, res, body) => {
    up2Calls.push({ headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chat-2',
      choices: [{ message: { role: 'assistant', content: 'from backup' } }],
      usage: { prompt_tokens: 10, completion_tokens: 3 },
    }));
  });

  const env = {
    TENANT_MAIN_KEY: 'tenant-secret',
    UP1_KEY: 'up1-secret',
    UP2_KEY: 'up2-secret',
  };
  const cfg = resolveCprConfig({
    homeDir: dir,
    env,
    config: {
      capabilities: { cpr: true },
      cpr: {
        db_path: path.join(dir, 'cpr.db'),
        tenants: [{ name: 'main', key_env: 'TENANT_MAIN_KEY' }],
        backends: [
          { name: 'b1', family: 'provider-a', session_header: 'x-upstream-session', base_url: up1.url, key_env: 'UP1_KEY' },
          { name: 'b2', family: 'provider-b', base_url: up2.url, key_env: 'UP2_KEY' },
        ],
        models: [{ id: 'model-a', backends: { 'provider-a': 'model-a', 'provider-b': 'org/model-a' } }],
      },
    },
  });

  const cpr = createCprServer(cfg, { env });
  await new Promise((resolve) => cpr.server.listen(0, '127.0.0.1', resolve));
  const cprUrl = `http://127.0.0.1:${cpr.server.address().port}`;

  try {
    // 1. Unauthorized rejected
    const rUnauth = await fetch(`${cprUrl}/v1/models`);
    assert.equal(rUnauth.status, 401);

    // 2. Models list
    const rModels = await fetch(`${cprUrl}/v1/models`, { headers: { authorization: 'Bearer tenant-secret' } });
    assert.equal(rModels.status, 200);
    const modelsBody = await rModels.json();
    assert.equal(modelsBody.data[0].id, 'model-a');
    // /v1/models 现会懒探测上游 /models 做模型元数据增强（router.mjs fetchModelMeta），
    // 探测会按 family 打到每个 backend；清零以保持后续逐步计数断言语义。
    up1Calls.length = 0;
    up2Calls.length = 0;

    // 3. First request (SSE) -> routes to b1, pins session-1, forwards configured session_header
    const r1 = await fetch(`${cprUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tenant-secret',
        'content-type': 'application/json',
        'x-session-id': 'sess-1',
      },
      body: JSON.stringify({ model: 'model-a', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r1.status, 200);
    const sseText = await r1.text();
    assert.match(sseText, /hello /);
    assert.equal(up1Calls.length, 1);
    assert.equal(up1Calls[0].headers['x-upstream-session'], 'sess-1');
    assert.equal(up1Calls[0].headers.authorization, 'Bearer up1-secret');

    // 4. Second request with same session-1 stays pinned on b1
    const r2 = await fetch(`${cprUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tenant-secret',
        'content-type': 'application/json',
        'x-session-id': 'sess-1',
      },
      body: JSON.stringify({ model: 'model-a', messages: [{ role: 'user', content: 'again' }] }),
    });
    assert.equal(r2.status, 200);
    await r2.text();
    assert.equal(up1Calls.length, 2);
    assert.equal(up2Calls.length, 0);

    // 5. Simulate b1 returning 429 -> fails over to b2 and translates model to org/model-a
    failUp1 = true;
    const r3 = await fetch(`${cprUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tenant-secret',
        'content-type': 'application/json',
        'x-session-id': 'sess-1',
      },
      body: JSON.stringify({ model: 'model-a', messages: [{ role: 'user', content: 'failover' }] }),
    });
    assert.equal(r3.status, 200);
    const r3Body = await r3.json();
    assert.equal(r3Body.choices[0].message.content, 'from backup');
    assert.equal(up2Calls.length, 1);
    assert.equal(up2Calls[0].body.model, 'org/model-a');

    // Verify ledger recorded 3 turns and updated sticky binding to b2
    assert.equal(cpr.ledger.getBinding('main', 'header', 'sess-1'), 'b2');
    const turns = cpr.ledger.db.prepare('SELECT backend, status, prompt_tokens, completion_tokens, cache_tokens FROM turns ORDER BY id').all();
    assert.equal(turns.length, 3);
    assert.equal(turns[0].prompt_tokens, 12);
    assert.equal(turns[0].cache_tokens, 6);
    assert.equal(turns[2].backend, 'b2');
  } finally {
    await cpr.close();
    up1.server.close();
    up2.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cpr skips disabled backends and fails over on 402/401 from unrenewed backend', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-cpr-unrenewed-'));
  let disabledCalled = 0;
  const upDisabled = await makeMockUpstream((_req, res) => {
    disabledCalled += 1;
    res.writeHead(200);
    res.end('{}');
  });
  const upExpired = await makeMockUpstream((_req, res) => {
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'subscription expired' } }));
  });
  const upHealthy = await makeMockUpstream((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chat-ok',
      choices: [{ message: { role: 'assistant', content: 'ok from healthy' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }));
  });

  const env = { T_KEY: 't-secret', K1: 'k1', K2: 'k2', K3: 'k3' };
  const cfg = resolveCprConfig({
    homeDir: dir,
    env,
    config: {
      capabilities: { cpr: true },
      cpr: {
        db_path: path.join(dir, 'cpr.db'),
        tenants: [{ name: 'main', key_env: 'T_KEY' }],
        backends: [
          { name: 'b-disabled', family: 'f', enabled: false, base_url: upDisabled.url, key_env: 'K1' },
          { name: 'b-expired', family: 'f', base_url: upExpired.url, key_env: 'K2' },
          { name: 'b-healthy', family: 'f', base_url: upHealthy.url, key_env: 'K3' },
        ],
        models: [{ id: 'm1', backends: { f: 'm1' } }],
      },
    },
  });

  const cpr = createCprServer(cfg, { env });
  await new Promise((resolve) => cpr.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${cpr.server.address().port}`;

  try {
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer t-secret', 'content-type': 'application/json', 'x-session-id': 's-unrenewed' },
      body: JSON.stringify({ model: 'm1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.choices[0].message.content, 'ok from healthy');
    assert.equal(disabledCalled, 0);
  } finally {
    await cpr.close();
    upDisabled.server.close();
    upExpired.server.close();
    upHealthy.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
