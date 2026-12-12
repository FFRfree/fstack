/**
 * Web search & fetch capability for fstack.
 * - Search: Exa API (/search)
 * - Fetch: Exa API (/contents) with automatic opencli fallback for share/dynamic URLs or empty results.
 * Zero third-party dependencies.
 */
import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertCapabilityEnabled, isCapabilityEnabled, isCliMain, loadEnv } from '../core/env.mjs';
import { findExecutable } from '../ops/doctor.mjs';

const execFileAsync = promisify(execFile);

const EXA_BASE = 'https://api.exa.ai';
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_FETCH_URLS = 5;
export const SEARCH_TYPES = ['auto', 'lite', 'fast', 'deep'];
export const VIA_MODES = ['auto', 'exa', 'opencli'];

const SHARE_DOMAINS = [
  'v.douyin.com',
  'xhslink.com',
  'mp.weixin.qq.com',
];

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^22[4-9]\./,
  /^23\d\./,
  /^24\d\./,
  /^25[0-5]\./,
];

export class WebError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = 'WebError';
    this.kind = kind;
    this.status = status;
  }
}

export function redactSecret(text, secret) {
  if (!secret || secret.length < 6) return String(text || '');
  return String(text || '').split(secret).join('[REDACTED]');
}

export function assertPublicHttpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new WebError('bad-url', `Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError('bad-url', `Only http/https URLs are allowed: ${raw}`);
  }
  if (url.username || url.password) {
    throw new WebError('bad-url', `URL must not contain credentials: ${raw}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new WebError('bad-url', `Refusing localhost/local address: ${raw}`);
  }
  const family = isIP(host);
  if (family === 4 && PRIVATE_V4.some((re) => re.test(host))) {
    throw new WebError('bad-url', `Refusing private/reserved IPv4 address: ${raw}`);
  }
  if (
    family === 6
    && (host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80'))
  ) {
    throw new WebError('bad-url', `Refusing private/reserved IPv6 address: ${raw}`);
  }
  return url;
}

export function isShareUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (SHARE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))) {
    return true;
  }
  if (host === 'gemini.google.com' && url.pathname.startsWith('/share/')) return true;
  if (host === 'chatgpt.com' && url.pathname.startsWith('/share/')) return true;
  return false;
}

function opencliSuggestion(url) {
  return `opencli web read --url "${url}" --stdout --download-images false --keep-tab false`;
}

export function classifyExaStatus(status, body, apiKey) {
  const detail = redactSecret(body.replace(/\s+/g, ' ').slice(0, 300), apiKey);
  if (status === 401 || status === 403) {
    return new WebError('auth', `Exa rejected API key (HTTP ${status})${detail ? `: ${detail}` : ''}`, status);
  }
  if (status === 402 || status === 429) {
    return new WebError('quota', `Exa quota or rate limit (HTTP ${status})${detail ? `: ${detail}` : ''}`, status);
  }
  return new WebError('bad-response', `Exa returned HTTP ${status}${detail ? `: ${detail}` : ''}`, status);
}

function formatTimeout(timeoutMs) {
  return timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`;
}

export async function callExa(apiPath, payload, { timeoutMs, apiKey, fetchImpl = fetch }) {
  let response;
  try {
    response = await fetchImpl(`${EXA_BASE}${apiPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error && typeof error === 'object' ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new WebError('timeout', `Exa request timed out (${formatTimeout(timeoutMs)})`);
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new WebError('network', `Failed to reach Exa: ${redactSecret(msg, apiKey)}`);
  }

  const raw = await response.text();
  if (raw.length > MAX_RESPONSE_BYTES) {
    throw new WebError('bad-response', `Exa response exceeded ${MAX_RESPONSE_BYTES} bytes`);
  }
  if (!response.ok) {
    throw classifyExaStatus(response.status, raw, apiKey);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new WebError('bad-response', 'Exa response is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WebError('bad-response', 'Exa response is not a JSON object');
  }
  return parsed;
}

export function normalizeExaResults(input, maxCharacters = 0) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const entry of input) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const url = typeof entry.url === 'string' ? entry.url : '';
    if (!url) continue;
    const text = typeof entry.text === 'string' ? entry.text : '';
    const item = {
      title: (typeof entry.title === 'string' && entry.title) ? entry.title : url,
      url,
      text,
      provider: 'exa',
    };
    if (maxCharacters > 0 && text.length >= maxCharacters) {
      item.truncated = true;
    }
    if (typeof entry.publishedDate === 'string') item.published = entry.publishedDate;
    if (typeof entry.author === 'string' && entry.author) item.author = entry.author;
    if (typeof entry.score === 'number' && Number.isFinite(entry.score)) item.score = entry.score;
    out.push(item);
  }
  return out;
}

function costOf(body) {
  if (!body.costDollars || typeof body.costDollars !== 'object') return null;
  const total = body.costDollars.total;
  return typeof total === 'number' && Number.isFinite(total) ? total : null;
}

export async function exaSearch(options, deps) {
  const startedAt = Date.now();
  const payload = {
    query: options.query,
    numResults: options.numResults,
    type: options.type,
  };
  if (options.domains?.length > 0) payload.includeDomains = options.domains;
  if (options.since) payload.startPublishedDate = options.since;
  if (options.textChars > 0) payload.contents = { text: { maxCharacters: options.textChars } };

  const body = await callExa('/search', payload, {
    timeoutMs: options.timeoutMs,
    apiKey: deps.apiKey,
    fetchImpl: deps.fetchImpl,
  });

  return {
    results: normalizeExaResults(body.results, options.textChars),
    cost: costOf(body),
    requestId: typeof body.requestId === 'string' ? body.requestId : null,
    elapsedMs: Date.now() - startedAt,
  };
}

function formatExaEntryError(err) {
  if (err === undefined || err === null) return 'unknown';
  if (typeof err === 'string') return err.slice(0, 200);
  if (typeof err === 'object') {
    const tag = typeof err.tag === 'string' ? err.tag : '';
    const status = typeof err.httpStatusCode === 'number' ? `HTTP ${err.httpStatusCode}` : '';
    const msg = typeof err.message === 'string' ? err.message : '';
    const parts = [tag, status && `(${status})`, msg].filter(Boolean);
    if (parts.length > 0) return parts.join(' ').slice(0, 200);
  }
  return JSON.stringify(err).slice(0, 200);
}

export async function exaFetch(options, deps) {
  const startedAt = Date.now();
  for (const url of options.urls) assertPublicHttpUrl(url);
  const payload = {
    urls: options.urls,
    text: { maxCharacters: options.textChars },
  };
  if (options.live) payload.maxAgeHours = 0;

  const body = await callExa('/contents', payload, {
    timeoutMs: options.timeoutMs,
    apiKey: deps.apiKey,
    fetchImpl: deps.fetchImpl,
  });

  const failures = [];
  if (Array.isArray(body.statuses)) {
    for (const entry of body.statuses) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (entry.status === 'success') continue;
      const url = (typeof entry.id === 'string' && entry.id) || (typeof entry.url === 'string' && entry.url) || '';
      failures.push({ url, error: formatExaEntryError(entry.error) });
    }
  }

  return {
    results: normalizeExaResults(body.results, options.textChars),
    failures,
    cost: costOf(body),
    requestId: typeof body.requestId === 'string' ? body.requestId : null,
    elapsedMs: Date.now() - startedAt,
  };
}

const BROWSER_ERROR_RE = /(?:DNS_PROBE_FINISHED_\w+|ERR_(?:NAME_NOT_RESOLVED|CONNECTION_REFUSED|CONNECTION_TIMED_OUT|TIMED_OUT|CONNECTION_RESET|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|SSL_\w+|CERT_\w+)|无法访问此网站|This site can[’']t be reached)/i;

export function isOpencliErrorPage(raw) {
  const text = String(raw || '').trim();
  if (!text) return true;
  return text.length < 3000 && BROWSER_ERROR_RE.test(text);
}

async function defaultRunOpencli(bin, args, timeoutMs) {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: MAX_RESPONSE_BYTES,
  });
  return { stdout, stderr };
}

export async function fetchViaOpencli(url, { textChars = 8000, timeoutMs = 45_000 }, deps = {}) {
  const bin = deps.opencliBin || 'opencli';
  const runner = deps.runOpencli || defaultRunOpencli;
  const args = ['web', 'read', '--url', url, '--stdout', '--download-images', 'false', '--keep-tab', 'false'];
  const out = await runner(bin, args, timeoutMs);
  const raw = (out?.stdout || '').trim();
  if (!raw) {
    throw new WebError('network', 'opencli returned empty content');
  }
  if (isOpencliErrorPage(raw)) {
    const firstErr = raw.match(BROWSER_ERROR_RE)?.[0] || 'browser error page';
    throw new WebError('network', `opencli hit browser error page (${firstErr})`);
  }
  const truncated = textChars > 0 && raw.length > textChars;
  const text = truncated ? raw.slice(0, textChars) : raw;
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim().length > 0)?.replace(/^#+\s*/, '').trim();
  return {
    title: firstLine ? firstLine.slice(0, 120) : url,
    url,
    text,
    provider: 'opencli',
    ...(truncated ? { truncated: true, totalChars: raw.length } : {}),
  };
}

export function resolveExaKey(config, env) {
  const keyEnv = config.web?.key_env || 'EXA_API_KEY';
  const value = typeof env[keyEnv] === 'string' ? env[keyEnv].trim() : '';
  if (!value) {
    throw new WebError(
      'auth',
      `Missing ${keyEnv}. Set it in $FSTACK_HOME/.env (or config.env_file) before calling Exa.`,
    );
  }
  return value;
}

export async function webSearch(options, deps = {}) {
  const env = deps.env ? { ...deps.env } : { ...process.env };
  const loaded = loadEnv({ homeDir: deps.homeDir, config: deps.config, env });
  const config = loaded.config;
  assertCapabilityEnabled(config, 'web', false);
  assertCapabilityEnabled(config, 'web.exa', false);
  const apiKey = resolveExaKey(config, env);

  return exaSearch(
    {
      query: options.query,
      numResults: options.numResults ?? config.web?.search?.num_results ?? 5,
      type: options.type ?? config.web?.search?.type ?? 'auto',
      textChars: options.textChars ?? config.web?.search?.text_chars ?? 800,
      domains: options.domains ?? [],
      since: options.since,
      timeoutMs: options.timeoutMs ?? config.web?.search?.timeout_ms ?? 15_000,
    },
    { apiKey, fetchImpl: deps.fetchImpl },
  );
}

export async function webFetch(options, deps = {}) {
  const startedAt = Date.now();
  const env = deps.env ? { ...deps.env } : { ...process.env };
  const loaded = loadEnv({ homeDir: deps.homeDir, config: deps.config, env });
  const config = loaded.config;
  assertCapabilityEnabled(config, 'web', false);

  const urls = (options.urls || []).filter((u) => typeof u === 'string' && u.trim().length > 0);
  if (urls.length === 0) {
    throw new WebError('bad-url', 'No URLs provided');
  }
  if (urls.length > MAX_FETCH_URLS) {
    throw new WebError('bad-url', `At most ${MAX_FETCH_URLS} URLs per call`);
  }
  for (const url of urls) assertPublicHttpUrl(url);

  const via = options.via ?? 'auto';
  if (!VIA_MODES.includes(via)) {
    throw new WebError('bad-url', `Invalid --via "${via}"; expected ${VIA_MODES.join('|')}`);
  }

  const textChars = options.textChars ?? config.web?.fetch?.text_chars ?? 8000;
  const live = Boolean(options.live ?? config.web?.fetch?.live ?? false);
  const timeoutMs = options.timeoutMs ?? config.web?.fetch?.timeout_ms ?? 20_000;

  const exaEnabled = isCapabilityEnabled(config, 'web.exa', false);
  const opencliEnabled = isCapabilityEnabled(config, 'web.opencli', false);
  const opencliBin = deps.opencliBin !== undefined
    ? deps.opencliBin
    : (opencliEnabled ? findExecutable('opencli', env) : null);
  const canOpencli = opencliEnabled && Boolean(opencliBin);

  const results = [];
  const failures = [];
  let cost = null;

  if (via === 'opencli') {
    if (!opencliEnabled) {
      throw new WebError('auth', 'Capability "web.opencli" is disabled in config.json');
    }
    if (!opencliBin) {
      throw new WebError('network', 'opencli requested (--via opencli) but opencli binary not found');
    }
    for (const url of urls) {
      try {
        results.push(await fetchViaOpencli(url, { textChars, timeoutMs: Math.max(timeoutMs, 45_000) }, {
          opencliBin,
          runOpencli: deps.runOpencli,
        }));
      } catch (error) {
        failures.push({
          url,
          error: error instanceof Error ? error.message : String(error),
          suggestion: opencliSuggestion(url),
        });
      }
    }
    return { results, failures, cost, elapsedMs: Date.now() - startedAt };
  }

  // Decide which URLs go directly to opencli vs Exa
  const directOpencliUrls = via === 'auto' && canOpencli ? urls.filter((u) => isShareUrl(u)) : [];
  const exaUrls = urls.filter((u) => !directOpencliUrls.includes(u));

  const fallbackQueue = [...directOpencliUrls];

  if (exaUrls.length > 0) {
    if (!exaEnabled) {
      if (via === 'exa' || !canOpencli) {
        throw new WebError('auth', 'Capability "web.exa" is disabled in config.json');
      }
      fallbackQueue.push(...exaUrls);
    } else {
      let apiKey = null;
      try {
        apiKey = resolveExaKey(config, env);
      } catch (error) {
        if (via === 'exa' || !canOpencli) {
          for (const url of exaUrls) {
            failures.push({ url, error: error.message, suggestion: opencliSuggestion(url) });
          }
          return { results, failures, cost, elapsedMs: Date.now() - startedAt };
        }
        // In auto mode without EXA_API_KEY, fall back to opencli if available
        fallbackQueue.push(...exaUrls);
      }

      if (apiKey) {
        let exaCall;
        try {
          exaCall = await exaFetch(
            { urls: exaUrls, textChars, live, timeoutMs },
            { apiKey, fetchImpl: deps.fetchImpl },
          );
          cost = exaCall.cost;
        } catch (error) {
          if (via === 'auto' && canOpencli) {
            fallbackQueue.push(...exaUrls);
            exaCall = null;
          } else {
            throw error;
          }
        }

        if (exaCall) {
          const failedMap = new Map(exaCall.failures.map((f) => [f.url, f.error]));
          const resultMap = new Map(exaCall.results.map((r) => [r.url, r]));

          for (const url of exaUrls) {
            const item = resultMap.get(url);
            const err = failedMap.get(url);
            const isEmpty = !item || (textChars > 0 && item.text.trim().length === 0);
            if (!err && !isEmpty) {
              results.push(item);
              continue;
            }
            const reason = err || 'CRAWL_EMPTY_CONTENT';
            if (via === 'auto' && canOpencli) {
              fallbackQueue.push(url);
            } else {
              failures.push({
                url,
                error: reason,
                suggestion: canOpencli ? opencliSuggestion(url) : `${opencliSuggestion(url)} (opencli ${opencliEnabled ? 'not in PATH' : 'disabled in config'})`,
              });
            }
          }
        }
      }
    }
  }

  for (const url of fallbackQueue) {
    try {
      const item = await fetchViaOpencli(url, { textChars, timeoutMs: Math.max(timeoutMs, 45_000) }, {
        opencliBin,
        runOpencli: deps.runOpencli,
      });
      results.push(item);
    } catch (error) {
      failures.push({
        url,
        error: `opencli fallback failed: ${error instanceof Error ? error.message : String(error)}`,
        suggestion: opencliSuggestion(url),
      });
    }
  }

  return { results, failures, cost, elapsedMs: Date.now() - startedAt };
}

function parseSearchArgs(argv) {
  const opts = { query: '', numResults: undefined, textChars: undefined, type: undefined, domains: [], since: undefined, timeoutMs: undefined, json: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--num') opts.numResults = Number(argv[++i]);
    else if (a === '--text') opts.textChars = Number(argv[++i]);
    else if (a === '--type') opts.type = argv[++i];
    else if (a === '--domain') opts.domains.push(argv[++i]);
    else if (a === '--since') opts.since = argv[++i];
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
    else positionals.push(a);
  }
  opts.query = positionals.join(' ').trim();
  if (!opts.query) throw new Error('Usage: fstack web search "<query>" [--num 5] [--text 800] [--type auto] [--domain d] [--since YYYY-MM-DD] [--timeout ms]');
  if (opts.type && !SEARCH_TYPES.includes(opts.type)) throw new Error(`Invalid --type "${opts.type}"`);
  if (opts.numResults !== undefined && (!Number.isInteger(opts.numResults) || opts.numResults < 1 || opts.numResults > 25)) {
    throw new Error('--num must be an integer 1..25');
  }
  if (opts.textChars !== undefined && (!Number.isInteger(opts.textChars) || opts.textChars < 0 || opts.textChars > 20000)) {
    throw new Error('--text must be an integer 0..20000');
  }
  if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
    throw new Error('--timeout must be a positive number (ms)');
  }
  if (opts.since !== undefined) {
    const ms = Date.parse(opts.since);
    if (Number.isNaN(ms)) throw new Error(`Invalid --since date: ${opts.since}`);
    opts.since = new Date(ms).toISOString();
  }
  return opts;
}

function parseFetchArgs(argv) {
  const opts = { urls: [], textChars: undefined, live: false, via: 'auto', timeoutMs: undefined, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--live') opts.live = true;
    else if (a === '--text') opts.textChars = Number(argv[++i]);
    else if (a === '--via') opts.via = argv[++i];
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
    else opts.urls.push(a);
  }
  if (opts.urls.length === 0) throw new Error('Usage: fstack web fetch <url>... [--text 8000] [--live] [--via auto|exa|opencli] [--timeout ms]');
  if (opts.textChars !== undefined && (!Number.isInteger(opts.textChars) || opts.textChars < 0 || opts.textChars > 50000)) {
    throw new Error('--text must be an integer 0..50000');
  }
  if (opts.timeoutMs !== undefined && (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
    throw new Error('--timeout must be a positive number (ms)');
  }
  return opts;
}

export async function runWebCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage:',
      '  fstack web search "<query>" [--num 5] [--text 800] [--type auto|lite|fast|deep] [--domain d] [--since YYYY-MM-DD] [--timeout ms] [--json]',
      '  fstack web fetch <url>... [--text 8000] [--live] [--via auto|exa|opencli] [--timeout ms] [--json]',
    ].join('\n') + '\n');
    return 0;
  }

  try {
    if (sub === 'search') {
      const opts = parseSearchArgs(argv.slice(1));
      const res = await webSearch(opts, deps);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        process.stdout.write(`Search: ${opts.query}\n`);
        res.results.forEach((r, idx) => {
          const charInfo = r.truncated ? `${r.text.length} chars, truncated` : `${r.text.length} chars`;
          const meta = [r.published?.slice(0, 10), charInfo, r.author].filter(Boolean).join(' · ');
          process.stdout.write(`${idx + 1}. ${r.title}\n   ${r.url}\n   ${meta}\n`);
          if (r.text) process.stdout.write(`${r.text}\n`);
          process.stdout.write('\n');
        });
        process.stdout.write(`${res.results.length} results · ${res.elapsedMs}ms\n`);
      }
      return 0;
    }

    if (sub === 'fetch') {
      const opts = parseFetchArgs(argv.slice(1));
      const res = await webFetch(opts, deps);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        for (const r of res.results) {
          const truncNote = r.truncated ? (r.totalChars ? `, truncated from ${r.totalChars}` : ', truncated') : '';
          process.stdout.write(`${r.url}\n${r.title} (${r.provider}, ${r.text.length} chars${truncNote})\n`);
          if (r.text) process.stdout.write(`${r.text}\n`);
          process.stdout.write('\n');
        }
        for (const f of res.failures) {
          process.stderr.write(`! ${f.url} failed: ${f.error}\n`);
          if (f.suggestion) {
            process.stderr.write(`  Try: ${f.suggestion}\n`);
          }
        }
        process.stdout.write(`Fetched ${res.results.length}/${opts.urls.length} (${res.elapsedMs}ms)\n`);
      }
      return res.results.length === 0 ? 1 : 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runWebCli();
}
