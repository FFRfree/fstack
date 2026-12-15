/**
 * Simple Coding Plan Router (capabilities/cpr).
 * - Multi-backend routing & model name mapping
 * - Bearer tenant authentication
 * - Sticky session affinity + cooldown failover on 403/429/5xx/network error
 * - Streaming SSE & non-streaming OpenAI /v1/chat/completions passthrough
 * - Lightweight SQLite ledger ($FSTACK_HOME/data/cpr.db)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { assertCapabilityEnabled, expandHome, isCliMain, loadEnv, resolveHome } from '../core/env.mjs';
import { CprLedger } from './ledger.mjs';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function resolveIdentity(headers, body, identityHeader = 'x-session-id') {
  const hName = identityHeader.toLowerCase();
  const primary = typeof headers[hName] === 'string' && headers[hName].trim() ? headers[hName].trim() : null;
  if (primary) return { kind: 'header', key: primary };
  if (Array.isArray(body?.messages)) {
    const firstUser = body.messages.find((m) => m && m.role === 'user');
    if (firstUser) {
      const raw = typeof firstUser.content === 'string' ? firstUser.content : JSON.stringify(firstUser.content ?? '');
      const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
      return { kind: 'fingerprint', key: `fp-${digest}` };
    }
  }
  return null;
}

export function extractRequestPreview(body) {
  if (!Array.isArray(body?.messages)) return null;
  for (let i = body.messages.length - 1; i >= 0; i -= 1) {
    const m = body.messages[i];
    if (m?.role === 'user') {
      if (typeof m.content === 'string') return m.content.slice(0, 400);
      if (Array.isArray(m.content)) {
        const text = m.content.filter((p) => p?.type === 'text').map((p) => p.text || '').join(' ');
        if (text) return text.slice(0, 400);
      }
    }
  }
  return null;
}

export function parseUsageFields(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return {};
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);
  const details = usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object' ? usage.prompt_tokens_details : {};
  return {
    promptTokens: n(usage.prompt_tokens ?? usage.input_tokens),
    completionTokens: n(usage.completion_tokens ?? usage.output_tokens),
    cacheTokens: n(details.cached_tokens ?? details.cache_read_input_tokens ?? usage.cache_read_input_tokens ?? usage.cache_hit_tokens),
    cacheWriteTokens: n(details.cache_creation_tokens ?? usage.cache_write_tokens),
  };
}

export function createStreamCollector(isStreaming) {
  let raw = '';
  let text = '';
  let usage = null;
  const maxCapture = 512 * 1024;
  return {
    push(chunk) {
      if (raw.length < maxCapture) {
        raw += chunk.toString('utf8');
      }
    },
    finalize(isErrorStatus = false) {
      if (!isStreaming) {
        try {
          const parsed = JSON.parse(raw);
          usage = parsed.usage ?? null;
          const choice = parsed.choices?.[0]?.message;
          if (typeof choice?.content === 'string') text = choice.content;
        } catch {}
        if (!text && isErrorStatus && raw.trim()) {
          text = raw.trim().slice(0, 500);
        }
        return { usage: parseUsageFields(usage), text };
      }
      for (const line of raw.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const obj = JSON.parse(data);
          if (obj.usage) usage = obj.usage;
          const delta = obj.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && text.length < 2000) text += delta;
        } catch {}
      }
      if (!text && isErrorStatus && raw.trim()) {
        text = raw.trim().slice(0, 500);
      }
      return { usage: parseUsageFields(usage), text };
    },
  };
}

function parseRetryAfterMs(headerVal, fallbackMs) {
  if (typeof headerVal !== 'string' || !headerVal.trim()) return fallbackMs;
  const sec = Number(headerVal.trim());
  if (Number.isFinite(sec) && sec >= 0) return Math.min(300_000, Math.max(1000, sec * 1000));
  const at = Date.parse(headerVal.trim());
  return Number.isFinite(at) ? Math.min(300_000, Math.max(1000, at - Date.now())) : fallbackMs;
}

function buildUpstreamUrl(baseUrl) {
  const clean = String(baseUrl || '').replace(/\/+$/, '');
  return new URL(`${clean}/chat/completions`);
}

function forwardSingleAttempt({
  backend,
  upstreamModel,
  bodyObj,
  reqHeaders,
  identity,
  identityHeader,
  apiKey,
  timeoutMs,
  res,
}) {
  return new Promise((resolve) => {
    const target = buildUpstreamUrl(backend.base_url);
    const transport = target.protocol === 'https:' ? https : http;
    const payload = JSON.stringify({ ...bodyObj, model: upstreamModel });

    const outHeaders = {};
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'authorization') continue;
      outHeaders[lower] = v;
    }
    if (apiKey) outHeaders.authorization = `Bearer ${apiKey}`;
    if (backend.session_header && identity) {
      delete outHeaders[identityHeader.toLowerCase()];
      outHeaders[String(backend.session_header).toLowerCase()] = identity.key;
    }
    outHeaders['content-type'] = 'application/json';
    outHeaders['content-length'] = Buffer.byteLength(payload);

    let settled = false;
    let firstByteAt = null;
    const startedAt = Date.now();
    let timer;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const upstreamReq = transport.request(target, { method: 'POST', headers: outHeaders }, (upRes) => {
      const status = upRes.statusCode || 502;
      const retryable = status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
      if (retryable) {
        const chunks = [];
        let size = 0;
        upRes.on('data', (c) => {
          size += c.length;
          if (size <= 256 * 1024) chunks.push(c);
        });
        upRes.on('end', () => {
          const errorKind = status === 401
            ? 'auth'
            : (status === 402 || status === 403 || status === 429 ? 'quota' : 'upstream_5xx');
          finish({
            retryable: true,
            status,
            headers: upRes.headers,
            body: Buffer.concat(chunks),
            errorKind,
          });
        });
        upRes.on('error', (err) => {
          finish({ retryable: true, status: 502, errorKind: 'network', error: err.message });
        });
        return;
      }

      const respHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (v === undefined) continue;
        if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
        respHeaders[k] = v;
      }
      const isStreaming = String(upRes.headers['content-type'] || '').includes('text/event-stream');
      const collector = createStreamCollector(isStreaming);

      upRes.on('data', (chunk) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          upRes.destroy();
          if (!res.destroyed) res.destroy();
        }, timeoutMs);
        timer.unref?.();
        if (firstByteAt === null) {
          firstByteAt = Date.now();
          res.writeHead(status, respHeaders);
        }
        collector.push(chunk);
        res.write(chunk);
      });

      upRes.on('end', () => {
        if (!res.headersSent) res.writeHead(status, respHeaders);
        res.end();
        const extracted = collector.finalize(status >= 400);
        finish({
          retryable: false,
          status,
          ms: Date.now() - startedAt,
          ttftMs: firstByteAt !== null ? firstByteAt - startedAt : null,
          usage: extracted.usage,
          responsePreview: extracted.text,
        });
      });

      upRes.on('error', (err) => {
        if (!res.headersSent) {
          finish({ retryable: true, status: 502, errorKind: 'network', error: err.message });
        } else {
          res.destroy();
          finish({ retryable: false, status: 502, errorKind: 'stream_aborted', ms: Date.now() - startedAt });
        }
      });
    });

    timer = setTimeout(() => {
      upstreamReq.destroy();
      finish({ retryable: true, status: 504, errorKind: 'timeout', error: `upstream timeout (${timeoutMs}ms)` });
    }, timeoutMs);
    timer.unref?.();

    upstreamReq.on('error', (err) => {
      finish({ retryable: true, status: 502, errorKind: 'network', error: err.message });
    });

    upstreamReq.end(payload);
  });
}

export function validateBackendKeys(cprConfig, env = process.env) {
  const missing = [];
  for (const b of cprConfig.backends || []) {
    if (b.enabled === false) continue;
    if (b.key_env && !(typeof env[b.key_env] === 'string' && env[b.key_env].trim().length > 0)) {
      missing.push({ name: b.name, keyEnv: b.key_env });
    }
  }
  return missing;
}

export function resolveCprConfig({ homeDir, config, env = process.env } = {}) {
  const loaded = loadEnv({ homeDir, config, env });
  assertCapabilityEnabled(loaded.config, 'cpr', false);
  const cpr = loaded.config.cpr || {};
  const fstackHome = loaded.homeDir || resolveHome(env);
  const dbPath = cpr.db_path
    ? path.resolve(expandHome(cpr.db_path, env))
    : path.join(fstackHome, 'data', 'cpr.db');
  return {
    homeDir: fstackHome,
    host: cpr.listen?.host || '127.0.0.1',
    port: Number(cpr.listen?.port ?? 8744),
    dbPath,
    identityHeader: cpr.identity_header || 'x-session-id',
    upstreamTimeoutMs: Number(cpr.upstream_timeout_ms ?? 120_000),
    cooldownMs: Number(cpr.cooldown_ms ?? 60_000),
    masterKeyEnv: cpr.master_key_env || 'CPR_MASTER_KEY',
    tenants: Array.isArray(cpr.tenants) ? cpr.tenants : [],
    backends: Array.isArray(cpr.backends) ? cpr.backends : [],
    models: Array.isArray(cpr.models) ? cpr.models : [],
  };
}

export function createCprServer(cprConfig, { env = process.env, ledger: externalLedger } = {}) {
  const ledger = externalLedger ?? new CprLedger(cprConfig.dbPath);
  const cooldownUntil = new Map();
  const startedAt = Date.now();
  let rrIndex = 0;

  // /v1/models 元数据透传(懒加载,1h TTL):按 family 取第一把可用 key 拉上游 /models,
  // 经 cpr.models 映射改名后双拼写输出 —— limit:{context,output}(pi 系 dsh 直接认)
  // + context_length / max_completion_tokens(omp generic 链认)+ input(omp 图像检测)。
  // 上游拉不到只影响对应字段;整体失败退回裸 {id, object},绝不挡模型列表。
  const MODEL_META_TTL_MS = 60 * 60 * 1000;
  const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  let modelMeta = { at: 0, map: new Map(), inflight: null };

  async function fetchModelMeta() {
    const catalogs = new Map();
    const seenFamily = new Set();
    for (const backend of cprConfig.backends) {
      if (backend.enabled === false || seenFamily.has(backend.family)) continue;
      const apiKey = backend.key_env ? env[backend.key_env] : undefined;
      if (!apiKey) continue;
      seenFamily.add(backend.family);
      const headers = { accept: 'application/json', authorization: `Bearer ${apiKey}` };
      if (backend.family === 'ocg') headers['user-agent'] = BROWSER_UA;
      try {
        const base = String(backend.base_url).replace(/\/+$/, '');
        const res = await fetch(`${base}/models`, { headers, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) continue;
        const body = await res.json();
        const rows = Array.isArray(body && body.data) ? body.data : [];
        catalogs.set(backend.family, new Map(rows.filter((r) => r && typeof r.id === 'string').map((r) => [r.id, r])),
        );
      } catch { /* 上游目录不可用:该 family 的模型保持裸行 */ }
    }
    const pos = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const map = new Map();
    for (const model of cprConfig.models) {
      const rows = Object.entries(model.backends ?? {})
        .map(([family, upstreamId]) => catalogs.get(family)?.get(upstreamId))
        .filter(Boolean);
      if (!rows.length) continue;
      // 优先取带窗口字段的行(ocg 的 limit/context 较全),否则退第一行只为拿 name/input。
      const pick = rows.find((r) => {
        const limit = r.limit && typeof r.limit === 'object' ? r.limit : {};
        return pos(limit.context) !== undefined || pos(r.context_length) !== undefined;
      }) ?? rows[0];
      const limit = pick.limit && typeof pick.limit === 'object' ? pick.limit : {};
      const context = pos(limit.context) ?? pos(pick.context_length);
      const output = pos(limit.output);
      const rawInput = Array.isArray(pick.modalities && pick.modalities.input) ? pick.modalities.input : [];
      const enriched = { id: model.id, object: 'model' };
      if (typeof pick.name === 'string' && pick.name) enriched.name = pick.name;
      if (context !== undefined) {
        enriched.context_length = context;
        enriched.limit = { ...(enriched.limit ?? {}), context };
      }
      if (output !== undefined) {
        enriched.max_completion_tokens = output;
        enriched.limit = { ...(enriched.limit ?? {}), output };
      }
      if (rawInput.some((m) => typeof m === 'string' && m.toLowerCase().startsWith('image'))) {
        enriched.input = ['text', 'image'];
      }
      map.set(model.id, enriched);
    }
    return map;
  }

  function modelMetaFor() {
    if (!modelMeta.inflight && Date.now() - modelMeta.at > MODEL_META_TTL_MS) {
      modelMeta.inflight = fetchModelMeta()
        .then((map) => {
          modelMeta = { at: Date.now(), map, inflight: null };
          return map;
        })
        .catch(() => {
          modelMeta.inflight = null;
          return modelMeta.map;
        });
    }
    return modelMeta.inflight ?? Promise.resolve(modelMeta.map);
  }

  const authenticate = (req) => {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
    const token = auth.slice(7).trim();
    if (!token) return null;
    if (cprConfig.tenants.length > 0) {
      for (const t of cprConfig.tenants) {
        const key = t.key_env ? env[t.key_env] : undefined;
        if (key && token === key) return t;
      }
      return null;
    }
    const master = env[cprConfig.masterKeyEnv];
    return master && token === master ? { name: 'default' } : null;
  };

  const selectCandidates = (tenant, modelId, identity) => {
    const modelEntry = cprConfig.models.find((m) => m.id === modelId);
    let eligible = cprConfig.backends.filter((b) => {
      if (b.enabled === false) return false;
      if (Array.isArray(tenant.backends) && !tenant.backends.includes(b.name)) return false;
      if (modelEntry?.backends) {
        return Boolean(modelEntry.backends[b.name] || modelEntry.backends[b.family]);
      }
      return true;
    });
    if (eligible.length === 0) return [];

    const now = Date.now();
    const healthy = eligible.filter((b) => (cooldownUntil.get(b.name) ?? 0) <= now);
    const ordered = healthy.length > 0 ? [...healthy, ...eligible.filter((b) => !healthy.includes(b))] : [...eligible];

    if (ordered.length > 1) {
      const shift = rrIndex % ordered.length;
      rrIndex += 1;
      const rotated = [...ordered.slice(shift), ...ordered.slice(0, shift)];
      ordered.splice(0, ordered.length, ...rotated);
    }

    if (identity) {
      const pinned = ledger.getBinding(tenant.name, identity.kind, identity.key);
      if (pinned) {
        const idx = ordered.findIndex((b) => b.name === pinned && (cooldownUntil.get(b.name) ?? 0) <= now);
        if (idx > 0) {
          const [b] = ordered.splice(idx, 1);
          ordered.unshift(b);
        }
      }
    }

    return ordered.map((b) => ({
      backend: b,
      upstreamModel: modelEntry?.backends?.[b.name] || modelEntry?.backends?.[b.family] || modelId,
    }));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      const now = Date.now();
      return sendJson(res, 200, {
        ok: true,
        uptime_ms: now - startedAt,
        backends: cprConfig.backends.map((b) => ({
          name: b.name,
          family: b.family,
          enabled: b.enabled !== false,
          healthy: b.enabled !== false && (cooldownUntil.get(b.name) ?? 0) <= now,
          cooldown_until: cooldownUntil.get(b.name) || null,
        })),
      });
    }

    const tenant = authenticate(req);
    if (!tenant) {
      return sendJson(res, 401, { error: { message: 'unauthorized', type: 'authentication_error' } });
    }

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const listed = Array.isArray(tenant.models)
        ? cprConfig.models.filter((m) => tenant.models.includes(m.id))
        : cprConfig.models;
      const meta = await modelMetaFor();
      return sendJson(res, 200, {
        object: 'list',
        data: listed.map((m) => meta.get(m.id) ?? { id: m.id, object: 'model' }),
      });
    }

    if (req.method !== 'POST' || (url.pathname !== '/v1/chat/completions' && url.pathname !== '/chat/completions')) {
      return sendJson(res, 404, { error: { message: 'not found', type: 'not_found_error' } });
    }

    let bodyObj;
    try {
      const raw = await readRequestBody(req);
      bodyObj = JSON.parse(raw.toString('utf8'));
      if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) throw new Error('expected JSON object');
    } catch (err) {
      return sendJson(res, err.statusCode || 400, { error: { message: err.message, type: 'invalid_request_error' } });
    }

    const modelId = String(bodyObj.model || '');
    if (!modelId) {
      return sendJson(res, 400, { error: { message: 'missing model', type: 'invalid_request_error' } });
    }
    if (cprConfig.models.length > 0 && !cprConfig.models.some((m) => m.id === modelId)) {
      return sendJson(res, 400, { error: { message: `model not allowed: ${modelId}`, type: 'invalid_request_error' } });
    }
    if (Array.isArray(tenant.models) && !tenant.models.includes(modelId)) {
      return sendJson(res, 400, { error: { message: `model not allowed for tenant ${tenant.name}: ${modelId}`, type: 'invalid_request_error' } });
    }

    const identity = resolveIdentity(req.headers, bodyObj, cprConfig.identityHeader);
    const candidates = selectCandidates(tenant, modelId, identity);
    if (candidates.length === 0) {
      return sendJson(res, 400, { error: { message: `no backend available for model ${modelId}`, type: 'invalid_request_error' } });
    }

    const reqPreview = extractRequestPreview(bodyObj);
    let lastFail = null;

    for (const { backend, upstreamModel } of candidates) {
      const apiKey = backend.key_env ? env[backend.key_env] : undefined;
      if (backend.key_env && !(typeof apiKey === 'string' && apiKey.trim().length > 0)) {
        lastFail = {
          backend: backend.name,
          upstreamModel,
          retryable: true,
          status: 503,
          errorKind: 'missing_backend_key',
          error: `Missing env ${backend.key_env} for backend ${backend.name}`,
        };
        continue;
      }
      const result = await forwardSingleAttempt({
        backend,
        upstreamModel,
        bodyObj,
        reqHeaders: req.headers,
        identity,
        identityHeader: cprConfig.identityHeader,
        apiKey,
        timeoutMs: cprConfig.upstreamTimeoutMs,
        res,
      });

      if (!result.retryable) {
        if (identity && result.status < 400) {
          ledger.setBinding(tenant.name, identity.kind, identity.key, backend.name);
        }
        try {
          ledger.recordTurn({
            sessionKey: identity?.key || 'anonymous',
            tenant: tenant.name,
            backend: backend.name,
            model: modelId,
            translatedModel: upstreamModel,
            status: result.status,
            errorKind: result.status >= 400 ? `http_${result.status}` : null,
            ms: result.ms,
            ttftMs: result.ttftMs,
            promptTokens: result.usage?.promptTokens,
            completionTokens: result.usage?.completionTokens,
            cacheTokens: result.usage?.cacheTokens,
            cacheWriteTokens: result.usage?.cacheWriteTokens,
            requestPreview: reqPreview,
            responsePreview: result.responsePreview,
          });
        } catch {}
        return;
      }

      const waitMs = parseRetryAfterMs(result.headers?.['retry-after'], cprConfig.cooldownMs);
      cooldownUntil.set(backend.name, Date.now() + waitMs);
      lastFail = { backend: backend.name, upstreamModel, ...result };
    }

    // All candidates failed
    try {
      ledger.recordTurn({
        sessionKey: identity?.key || 'anonymous',
        tenant: tenant.name,
        backend: lastFail?.backend ?? null,
        model: modelId,
        translatedModel: lastFail?.upstreamModel ?? null,
        status: lastFail?.status ?? 502,
        errorKind: lastFail?.errorKind ?? 'all_backends_failed',
        requestPreview: reqPreview,
        responsePreview: lastFail?.error || (lastFail?.body ? lastFail.body.toString('utf8').slice(0, 500) : null),
      });
    } catch {}

    if (lastFail?.body) {
      res.writeHead(lastFail.status, { 'content-type': lastFail.headers?.['content-type'] || 'application/json' });
      res.end(lastFail.body);
      return;
    }
    sendJson(res, lastFail?.status || 502, {
      error: { message: lastFail?.error || 'all upstream backends failed', type: 'gateway_error' },
    });
  });

  return {
    server,
    ledger,
    close: () => new Promise((resolve) => {
      server.close(() => {
        if (!externalLedger) ledger.close();
        resolve();
      });
    }),
  };
}

export async function runCprCli(argv = process.argv.slice(2), deps = {}) {
  const sub = (!argv[0] || argv[0].startsWith('-')) ? 'serve' : argv[0];
  const rest = (!argv[0] || argv[0].startsWith('-')) ? argv : argv.slice(1);

  if (sub === '-h' || sub === '--help' || rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write([
      'Usage:',
      '  fstack cpr [serve] [--host 127.0.0.1] [--port 8744] [--strict]',
      '  fstack cpr status [--json]',
    ].join('\n') + '\n');
    return 0;
  }

  const env = deps.env ?? { ...process.env };
  let cprConfig;
  try {
    cprConfig = resolveCprConfig({ homeDir: deps.homeDir, config: deps.config, env });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }

  if (sub === 'status') {
    const json = rest.includes('--json');
    let live = null;
    try {
      const r = await fetch(`http://${cprConfig.host}:${cprConfig.port}/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) live = await r.json();
    } catch {}
    const payload = {
      listen: `http://${cprConfig.host}:${cprConfig.port}`,
      db_path: cprConfig.dbPath,
      backends: cprConfig.backends.map((b) => ({ name: b.name, family: b.family, base_url: b.base_url })),
      models: cprConfig.models.map((m) => m.id),
      tenants: cprConfig.tenants.map((t) => t.name),
      live,
    };
    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stdout.write(`cpr (${payload.listen}) · ${live ? 'RUNNING' : 'STOPPED'}\n`);
      process.stdout.write(`db: ${payload.db_path}\n`);
      process.stdout.write(`backends (${payload.backends.length}): ${payload.backends.map((b) => b.name).join(', ') || '(none)'}\n`);
      process.stdout.write(`models (${payload.models.length}): ${payload.models.join(', ') || '(passthrough)'}\n`);
    }
    return 0;
  }

  if (sub !== 'serve') {
    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  }

  let strict = false;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--host') cprConfig.host = rest[++i];
    else if (rest[i] === '--port') cprConfig.port = Number(rest[++i]);
    else if (rest[i] === '--strict') strict = true;
  }

  const missingKeys = validateBackendKeys(cprConfig, env);
  if (missingKeys.length > 0) {
    const summary = missingKeys.map((m) => `${m.name} (${m.keyEnv})`).join(', ');
    process.stderr.write(`Warning: missing backend API key env vars: ${summary}\n`);
    if (strict) return 1;
  }

  const instance = createCprServer(cprConfig, { env });
  try {
    await new Promise((resolve, reject) => {
      instance.server.once('error', reject);
      instance.server.listen(cprConfig.port, cprConfig.host, resolve);
    });
  } catch (error) {
    await instance.close();
    if (error && error.code === 'EADDRINUSE') {
      process.stderr.write(`Port ${cprConfig.host}:${cprConfig.port} already in use. Check "fstack cpr status".\n`);
      return 1;
    }
    throw error;
  }
  process.stdout.write(`cpr listening on http://${cprConfig.host}:${cprConfig.port} (db: ${cprConfig.dbPath})\n`);

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return new Promise(() => {});
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runCprCli();
}
