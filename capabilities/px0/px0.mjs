/**
 * px0 code review workbench capability for fstack.
 * Resolves local paths/git repos, registers workspaces via px0's local Workbench API,
 * and builds shareable review URLs down to directory, file, or line granularity.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertCapabilityEnabled,
  expandHome,
  isCliMain,
  loadConfig,
  loadEnv,
} from '../core/env.mjs';

const DEFAULT_LOCAL_URL = 'http://127.0.0.1:8423';
const DEFAULT_TIMEOUT_MS = 5000;

export class Px0Error extends Error {
  constructor(kind, message, details) {
    super(message);
    this.name = 'Px0Error';
    this.kind = kind;
    if (details !== undefined) this.details = details;
  }
}

function normalizeHttpUrl(raw, label) {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Px0Error('bad-arg', `Invalid ${label}: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Px0Error('bad-arg', `${label} must use http or https: ${trimmed}`);
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

/**
 * Resolve px0 configuration from config.px0 and FSTACK_PX0_* environment overrides.
 */
export function resolvePx0Config({ homeDir, config, env = process.env } = {}) {
  const cfg = config ?? loadConfig({ homeDir, env });
  const pc = (cfg && typeof cfg.px0 === 'object' && cfg.px0) ? cfg.px0 : {};
  const localUrl = normalizeHttpUrl(
    env.FSTACK_PX0_LOCAL_URL ?? (pc.local_url || DEFAULT_LOCAL_URL),
    'px0.local_url',
  ) || DEFAULT_LOCAL_URL;
  const publicUrl = normalizeHttpUrl(
    env.FSTACK_PX0_PUBLIC_URL ?? (pc.public_url || ''),
    'px0.public_url',
  );
  const timeoutMs = parsePositiveInt(env.FSTACK_PX0_TIMEOUT_MS ?? pc.timeout_ms, DEFAULT_TIMEOUT_MS);
  return { localUrl, publicUrl, timeoutMs };
}

/**
 * Parse a `<path>[:line]` target specification without breaking literal paths containing colons.
 */
export function parseTargetSpec(rawTarget, explicitLine, { env = process.env, existsSync = fs.existsSync } = {}) {
  const raw = String(rawTarget ?? '').trim();
  if (!raw) {
    throw new Px0Error('bad-arg', 'Target path is required');
  }

  let pathPart = raw;
  let line = explicitLine !== undefined ? parsePositiveInt(explicitLine, null) : undefined;
  if (explicitLine !== undefined && line === null) {
    throw new Px0Error('bad-arg', `Invalid line number: ${explicitLine}`);
  }

  const expandedRaw = expandHome(raw, env);
  const match = /^(.*):(\d+)$/.exec(raw);
  if (match && match[1] && !existsSync(path.resolve(expandedRaw))) {
    const parsedLine = Number.parseInt(match[2], 10);
    if (parsedLine > 0) {
      pathPart = match[1];
      if (line === undefined) line = parsedLine;
    }
  }

  return { target: expandHome(pathPart, env), line };
}

/**
 * Resolve an existing file or directory into its px0 workspace root and POSIX relative path.
 */
export function resolveWorkspaceTarget(targetPath, opts = {}) {
  const {
    cwd = process.cwd(),
    exactDir = false,
    env = process.env,
    realpathSync = fs.realpathSync,
    statSync = fs.statSync,
    execFileSyncImpl = execFileSync,
  } = opts;

  const resolved = path.resolve(cwd, expandHome(targetPath, env));
  let canonical;
  try {
    canonical = realpathSync(resolved);
  } catch {
    throw new Px0Error('not-found', `Path not found: ${resolved}`);
  }

  let st;
  try {
    st = statSync(canonical);
  } catch (error) {
    throw new Px0Error('not-found', `Cannot stat ${canonical}: ${error.message}`);
  }

  const isDir = st.isDirectory();
  const baseDir = isDir ? canonical : path.dirname(canonical);

  let gitRoot = '';
  if (!exactDir) {
    try {
      const top = String(execFileSyncImpl('git', ['-C', baseDir, 'rev-parse', '--show-toplevel'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })).trim();
      if (top) {
        try {
          gitRoot = realpathSync(top);
        } catch {
          gitRoot = path.resolve(top);
        }
      }
    } catch {
      gitRoot = '';
    }
  }

  // Only adopt gitRoot when canonical actually sits inside it (guards against symlink escapes).
  let workspaceRoot = baseDir;
  if (gitRoot) {
    const inside = path.relative(gitRoot, canonical);
    if (inside === '' || (!inside.startsWith('..') && !path.isAbsolute(inside))) {
      workspaceRoot = gitRoot;
    } else {
      gitRoot = '';
    }
  }

  const rawRel = path.relative(workspaceRoot, canonical);
  const relPath = rawRel ? rawRel.split(path.sep).join('/') : '';

  return {
    absPath: canonical,
    isDir,
    workspaceRoot,
    relPath,
    gitRoot,
  };
}

/**
 * Construct a px0 workspace URL with optional file path and line query parameters.
 */
export function buildPx0Url(baseUrl, href, { path: relPath = '', line } = {}) {
  const base = normalizeHttpUrl(baseUrl, 'baseUrl');
  if (!base) {
    throw new Px0Error('bad-arg', 'Base URL is required');
  }
  const cleanHref = `/${String(href ?? '/').replace(/^\/+/, '')}`;
  const normalizedHref = cleanHref.endsWith('/') ? cleanHref : `${cleanHref}/`;
  const url = new URL(`${base}${normalizedHref}`);
  if (relPath) url.searchParams.set('path', relPath);
  if (line !== undefined && line !== null) url.searchParams.set('line', String(line));
  return url.toString();
}

/**
 * Call px0's local Workbench HTTP API, sending matching Origin for POST requests.
 */
export async function requestWorkbench(localUrl, endpoint, {
  method = 'GET',
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  const base = normalizeHttpUrl(localUrl, 'px0.local_url');
  const route = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = `${base}${route}`;
  const headers = {};
  if (method !== 'GET' && method !== 'HEAD') {
    headers.origin = new URL(base).origin;
  }
  let payload;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Px0Error('network', `px0 workbench unreachable at ${base}: ${error.message}`);
  }

  const raw = await res.text().catch(() => '');
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const detail = parsed?.error || raw.replace(/\s+/g, ' ').trim().slice(0, 200) || `HTTP ${res.status}`;
    throw new Px0Error('api', `px0 API ${route} failed (${res.status}): ${detail}`, { status: res.status, body: parsed ?? raw });
  }
  return parsed ?? {};
}

function loadEnabledPx0(opts = {}) {
  const env = opts.env ?? process.env;
  const { config } = loadEnv({ homeDir: opts.homeDir, config: opts.config, env });
  assertCapabilityEnabled(config, 'px0', 'px0');
  return { env, config, resolved: resolvePx0Config({ homeDir: opts.homeDir, config, env }) };
}

/**
 * Resolve a local path[:line], register its workspace in Workbench, and return clickable URLs.
 */
export async function px0Url(targetOrOpts, opts = {}) {
  const merged = typeof targetOrOpts === 'string'
    ? { ...opts, target: targetOrOpts }
    : { ...opts, ...targetOrOpts };
  const { env, resolved } = loadEnabledPx0(merged);

  const spec = parseTargetSpec(merged.target, merged.line, { env, existsSync: merged.existsSync });
  const ws = resolveWorkspaceTarget(spec.target, {
    cwd: merged.cwd ?? process.cwd(),
    exactDir: Boolean(merged.exactDir ?? merged.exact),
    env,
    realpathSync: merged.realpathSync,
    statSync: merged.statSync,
    execFileSyncImpl: merged.execFileSyncImpl,
  });

  if (spec.line !== undefined && ws.isDir) {
    throw new Px0Error('bad-arg', `Cannot attach line number :${spec.line} to directory ${ws.absPath}`);
  }

  const opened = await requestWorkbench(resolved.localUrl, '/api/wb/open', {
    method: 'POST',
    body: { target: ws.workspaceRoot },
    timeoutMs: merged.timeoutMs ?? resolved.timeoutMs,
    fetchImpl: merged.fetchImpl,
  });

  if (!opened?.href) {
    throw new Px0Error('api', 'px0 /api/wb/open did not return workspace href', opened);
  }

  const baseForShare = resolved.publicUrl || resolved.localUrl;
  const url = buildPx0Url(baseForShare, opened.href, { path: ws.relPath, line: spec.line });
  const localHref = buildPx0Url(resolved.localUrl, opened.href, { path: ws.relPath, line: spec.line });

  return {
    ok: true,
    id: opened.id,
    href: opened.href,
    workspaceRoot: ws.workspaceRoot,
    relPath: ws.relPath,
    line: spec.line ?? null,
    gitRoot: ws.gitRoot || null,
    url,
    localUrl: localHref,
  };
}

/**
 * Open a directory path or pull request URL in px0 Workbench.
 */
export async function px0Open(targetOrOpts, opts = {}) {
  const merged = typeof targetOrOpts === 'string'
    ? { ...opts, target: targetOrOpts }
    : { ...opts, ...targetOrOpts };
  const target = String(merged.target ?? '').trim();
  if (!target) {
    throw new Px0Error('bad-arg', 'Target directory or PR URL is required');
  }

  if (/^https?:\/\//i.test(target)) {
    const { resolved } = loadEnabledPx0(merged);
    const body = { target };
    if (merged.clone) body.clone = merged.clone;
    const opened = await requestWorkbench(resolved.localUrl, '/api/wb/open', {
      method: 'POST',
      body,
      timeoutMs: merged.timeoutMs ?? resolved.timeoutMs,
      fetchImpl: merged.fetchImpl,
    });
    if (opened.needClone) {
      return { ok: false, needClone: true, ...opened };
    }
    const baseForShare = resolved.publicUrl || resolved.localUrl;
    return {
      ok: true,
      id: opened.id,
      href: opened.href,
      url: buildPx0Url(baseForShare, opened.href),
      localUrl: buildPx0Url(resolved.localUrl, opened.href),
    };
  }

  return px0Url(merged);
}

/**
 * List workspaces registered in px0 Workbench along with their clickable URLs.
 */
export async function px0State(opts = {}) {
  const { resolved } = loadEnabledPx0(opts);
  const state = await requestWorkbench(resolved.localUrl, '/api/wb/state', {
    method: 'GET',
    timeoutMs: opts.timeoutMs ?? resolved.timeoutMs,
    fetchImpl: opts.fetchImpl,
  });
  const baseForShare = resolved.publicUrl || resolved.localUrl;
  const items = Array.isArray(state.items)
    ? state.items.map((it) => ({
      ...it,
      url: buildPx0Url(baseForShare, it.href || `/w/${it.id}/`),
      localUrl: buildPx0Url(resolved.localUrl, it.href || `/w/${it.id}/`),
    }))
    : [];
  return {
    ok: true,
    version: state.version || '',
    cwd: state.cwd || '',
    publicUrl: resolved.publicUrl,
    localUrl: resolved.localUrl,
    items,
  };
}

/**
 * Stop a running workspace child process by ID.
 */
export async function px0Stop(idOrOpts, opts = {}) {
  const merged = typeof idOrOpts === 'string'
    ? { ...opts, id: idOrOpts }
    : { ...opts, ...idOrOpts };
  const id = String(merged.id ?? '').trim();
  if (!id) {
    throw new Px0Error('bad-arg', 'Workspace id is required');
  }
  const { resolved } = loadEnabledPx0(merged);
  await requestWorkbench(resolved.localUrl, '/api/wb/stop', {
    method: 'POST',
    body: { id },
    timeoutMs: merged.timeoutMs ?? resolved.timeoutMs,
    fetchImpl: merged.fetchImpl,
  });
  return { ok: true, id };
}

function printHelp() {
  process.stdout.write([
    'Usage:',
    '  fstack px0 url <path[:line]> [--line N] [--exact] [--json]',
    '  fstack px0 <path[:line]> [--line N] [--exact] [--json]   Shorthand for `url`',
    '  fstack px0 open <dir|pr-url> [--clone <dir|managed>] [--json]',
    '  fstack px0 ls [--json]',
    '  fstack px0 stop <id> [--json]',
  ].join('\n') + '\n');
}

function parsePx0Args(argv) {
  const subcommands = new Set(['url', 'open', 'ls', 'list', 'stop']);
  let cmd = null;
  const positionals = [];
  const opts = { json: false, exactDir: false, line: undefined, clone: undefined, help: false };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--exact') opts.exactDir = true;
    else if (a === '--line') {
      if (i + 1 >= argv.length) throw new Px0Error('bad-arg', 'Missing value for --line');
      opts.line = argv[++i];
    } else if (a === '--clone') {
      if (i + 1 >= argv.length) throw new Px0Error('bad-arg', 'Missing value for --clone');
      opts.clone = argv[++i];
    } else if (a.startsWith('-')) {
      throw new Px0Error('bad-arg', `Unknown flag: ${a}`);
    } else if (!cmd && subcommands.has(a)) {
      cmd = a === 'list' ? 'ls' : a;
    } else {
      positionals.push(a);
    }
  }

  return { cmd: cmd || (positionals.length > 0 ? 'url' : null), positionals, opts };
}

export async function runPx0Cli(argv = process.argv.slice(2), deps = {}) {
  let parsed;
  try {
    parsed = parsePx0Args(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  if (parsed.opts.help || !parsed.cmd) {
    printHelp();
    return parsed.opts.help ? 0 : 2;
  }

  try {
    if (parsed.cmd === 'ls') {
      if (parsed.positionals.length > 0) {
        process.stderr.write(`Unexpected argument for ls: ${parsed.positionals[0]}\n`);
        return 2;
      }
      const res = await px0State(deps);
      if (parsed.opts.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        return 0;
      }
      process.stdout.write(`px0 ${res.version} (${res.publicUrl || res.localUrl})\n`);
      for (const it of res.items) {
        process.stdout.write(`  ${it.id}  [${String(it.state || 'stopped').padEnd(7)}]  ${it.path || it.url} -> ${it.url}\n`);
      }
      return 0;
    }

    if (parsed.cmd === 'stop') {
      const id = parsed.positionals[0];
      if (!id || parsed.positionals.length > 1) {
        process.stderr.write('Usage: fstack px0 stop <id> [--json]\n');
        return 2;
      }
      const res = await px0Stop({ ...deps, id });
      if (parsed.opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`Stopped workspace ${res.id}\n`);
      return 0;
    }

    const target = parsed.positionals[0];
    if (!target || parsed.positionals.length > 1) {
      printHelp();
      return 2;
    }

    const res = parsed.cmd === 'open'
      ? await px0Open({ ...deps, target, exactDir: parsed.opts.exactDir, line: parsed.opts.line, clone: parsed.opts.clone })
      : await px0Url({ ...deps, target, exactDir: parsed.opts.exactDir, line: parsed.opts.line });

    if (parsed.opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.needClone) {
      process.stderr.write(`PR repo ${res.repo} needs local clone (pass --clone <dir|managed>)\n`);
      return 1;
    } else {
      process.stdout.write(`${res.url}\n`);
    }
    return 0;
  } catch (error) {
    const code = error instanceof Px0Error && error.kind === 'bad-arg' ? 2 : 1;
    if (parsed.opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, kind: error.kind || 'error' }, null, 2)}\n`);
    } else {
      process.stderr.write(`${error.message}\n`);
    }
    return code;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runPx0Cli();
}
