/**
 * Fast, low-context, low-round-trip browser capability for fstack over @playwright/cli.
 * Designed for React SPAs and interactive web apps:
 * - `inspect`: single round-trip navigation + hydration wait + compact interactive refs + console/network errors
 * - `run`: single round-trip Playwright script execution with optional post-action check/snapshot
 * - Session output isolation under $FSTACK_HOME/data/browser/sessions/<session> (never pollutes project cwd)
 * Zero third-party dependencies.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import util, { promisify } from 'node:util';
import { assertCapabilityEnabled, isCliMain, loadConfig, loadEnv, resolveHome } from '../core/env.mjs';
import { findExecutable } from '../ops/doctor.mjs';

const execFileAsyncDefault = promisify(execFile);

export const BROWSER_TYPES = ['chromium', 'chrome', 'firefox', 'webkit', 'msedge'];

const DEFAULT_SNAPSHOT = { depth: 6, max_lines: 120, max_chars: 6000 };
const DEFAULT_ALL_SNAPSHOT_MAX_CHARS = 24_000;
const MAX_SCALED_SNAPSHOT_CHARS = 32_000;
const FIND_SUBTREE_MAX_LINES = 20;
const DEFAULT_IDLE_TIMEOUT_MS = 1_800_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CLI_BUFFER = 8 * 1024 * 1024;
const GLOBAL_CLI_COMMANDS = new Set(['list', 'close-all', 'kill-all', 'install', 'install-browser']);

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^198\.(1[89])\./,
  /^22[4-9]\./,
  /^23\d\./,
  /^24\d\./,
  /^25[0-5]\./,
];

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'treeitem',
]);

const STRUCTURAL_ROLES = new Set([
  'heading', 'alert', 'status', 'dialog', 'alertdialog', 'navigation', 'main', 'form', 'banner', 'iframe',
]);

const INSPECT_SYMBOL = Symbol.for('nodejs.util.inspect.custom');

export class BrowserError extends Error {
  constructor(kind, message, details) {
    super(message);
    this.name = 'BrowserError';
    this.kind = kind;
    if (details !== undefined) this.details = details;
  }
}

function sanitizeSession(session) {
  const cleaned = String(session ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned ? cleaned.slice(0, 64) : 'default';
}

function parsePositiveInt(value, fallback, { allowZero = false } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  if (allowZero && num === 0) return 0;
  return num > 0 ? Math.floor(num) : fallback;
}

/**
 * Resolve browser capability settings from config.browser and environment.
 */
export function resolveBrowserConfig({ homeDir, config, env = process.env } = {}) {
  const cfg = config ?? loadConfig({ homeDir, env });
  const bc = (cfg && typeof cfg.browser === 'object' && cfg.browser) ? cfg.browser : {};
  const fstackHome = homeDir
    ? path.resolve(homeDir)
    : (cfg?._meta?.home ? path.resolve(cfg._meta.home) : resolveHome(env));

  const rawBrowser = String(env.FSTACK_BROWSER_TYPE || bc.browser || '').trim().toLowerCase();
  if (rawBrowser && !BROWSER_TYPES.includes(rawBrowser)) {
    throw new BrowserError('bad-arg', `Invalid browser "${rawBrowser}"; expected ${BROWSER_TYPES.join('|')}`);
  }

  const snapCfg = (bc.snapshot && typeof bc.snapshot === 'object') ? bc.snapshot : {};
  return {
    homeDir: fstackHome,
    command: String(env.FSTACK_BROWSER_BIN || bc.command || 'playwright-cli').trim() || 'playwright-cli',
    browser: rawBrowser,
    headed: Boolean(bc.headed ?? false),
    sandbox: typeof bc.sandbox === 'boolean' ? bc.sandbox : undefined,
    allow_local: bc.allow_local !== undefined ? Boolean(bc.allow_local) : true,
    idle_timeout_ms: parsePositiveInt(bc.idle_timeout_ms, DEFAULT_IDLE_TIMEOUT_MS, { allowZero: true }),
    snapshot: {
      depth: parsePositiveInt(snapCfg.depth, DEFAULT_SNAPSHOT.depth),
      max_lines: parsePositiveInt(snapCfg.max_lines, DEFAULT_SNAPSHOT.max_lines),
      max_chars: parsePositiveInt(snapCfg.max_chars, DEFAULT_SNAPSHOT.max_chars),
    },
    timeout_ms: parsePositiveInt(bc.timeout_ms, DEFAULT_TIMEOUT_MS),
    default_session: sanitizeSession(bc.default_session || 'default'),
  };
}

/**
 * Build an isolated environment for playwright-cli so artifacts stay under $FSTACK_HOME
 * and Linux root containers automatically disable Chromium sandbox when needed.
 */
export function buildPlaywrightEnv(config, session, opts = {}) {
  const baseEnv = opts.env || process.env;
  const isResolved = Boolean(config && typeof config === 'object' && ('idle_timeout_ms' in config || 'default_session' in config));
  const resolved = isResolved
    ? { ...config, homeDir: opts.homeDir ? path.resolve(opts.homeDir) : (config.homeDir || resolveHome(baseEnv)) }
    : resolveBrowserConfig({ homeDir: opts.homeDir, config, env: baseEnv });

  const safeSession = sanitizeSession(session ?? resolved.default_session);
  const outputDir = path.join(resolved.homeDir, 'data', 'browser', 'sessions', safeSession);
  fs.mkdirSync(outputDir, { recursive: true });

  const out = {
    ...baseEnv,
    // Prevent playwright-cli from spawning `npm view` (up to 1.5s stall) on open/list.
    NO_UPDATE_NOTIFIER: '1',
    PLAYWRIGHT_MCP_OUTPUT_DIR: outputDir,
  };

  const browser = opts.browser !== undefined ? opts.browser : resolved.browser;
  if (browser) out.PLAYWRIGHT_MCP_BROWSER = String(browser);

  const idleTimeout = opts.idleTimeoutMs ?? opts.idle_timeout_ms ?? resolved.idle_timeout_ms;
  if (idleTimeout !== undefined && idleTimeout !== null) {
    out.PLAYWRIGHT_MCP_IDLE_TIMEOUT = String(idleTimeout);
  }

  const sandbox = opts.sandbox !== undefined ? opts.sandbox : resolved.sandbox;
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (sandbox === false || (sandbox !== true && isRoot)) {
    out.PLAYWRIGHT_MCP_SANDBOX = 'false';
  }

  return out;
}

function extractMappedIpv4(host) {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (dotted) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function assertIpAllowed(ip, rawUrl, allowLocal) {
  const family = isIP(ip);
  if (family === 4) {
    if (/^127\./.test(ip)) {
      if (!allowLocal) throw new BrowserError('bad-url', `Refusing loopback address (allow_local=false): ${rawUrl}`);
      return;
    }
    if (PRIVATE_V4.some((re) => re.test(ip))) {
      throw new BrowserError('bad-url', `Refusing private/reserved IPv4 address: ${rawUrl}`);
    }
    return;
  }
  if (family === 6) {
    const mappedV4 = extractMappedIpv4(ip);
    if (mappedV4) {
      assertIpAllowed(mappedV4, rawUrl, allowLocal);
      return;
    }
    if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') {
      if (!allowLocal) throw new BrowserError('bad-url', `Refusing loopback IPv6 address (allow_local=false): ${rawUrl}`);
      return;
    }
    if (ip === '::' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80')) {
      throw new BrowserError('bad-url', `Refusing private/reserved IPv6 address: ${rawUrl}`);
    }
  }
}

/**
 * Validate navigation URLs: allow http/https only, block credentials, cloud metadata,
 * non-loopback private ranges, and optionally gate localhost/127.0.0.1/[::1] via allowLocal.
 */
export function assertBrowserUrl(rawUrl, { allowLocal = true } = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new BrowserError('bad-url', 'URL must be a non-empty string');
  }
  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new BrowserError('bad-url', `Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BrowserError('bad-url', `Only http/https URLs are allowed: ${rawUrl}`);
  }
  if (url.username || url.password) {
    throw new BrowserError('bad-url', `URL must not contain credentials: ${rawUrl}`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) {
    throw new BrowserError('bad-url', `URL missing hostname: ${rawUrl}`);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!allowLocal) throw new BrowserError('bad-url', `Refusing localhost address (allow_local=false): ${rawUrl}`);
    return url;
  }
  if (host.endsWith('.local') || host.endsWith('.internal')) {
    throw new BrowserError('bad-url', `Refusing local/internal hostname: ${rawUrl}`);
  }
  assertIpAllowed(host, rawUrl, allowLocal);
  return url;
}

function tryParseJson(text) {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/**
 * Unwrap playwright-cli `run-code --json` output, decoding double-serialized `result` strings.
 */
export function unwrapRunCodeResult(raw) {
  if (raw === null || raw === undefined) return raw;
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const parsed = tryParseJson(trimmed);
    if (parsed !== undefined) {
      value = parsed;
    } else {
      const marker = /^###\s+Result\s*\r?\n([\s\S]*?)(?:\r?\n###\s+|$)/.exec(trimmed);
      if (marker) {
        const inner = marker[1].trim();
        const innerParsed = tryParseJson(inner);
        return innerParsed !== undefined ? innerParsed : inner;
      }
      return value;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.isError === true && typeof value.error === 'string') {
      throw new BrowserError('browser-error', value.error, value);
    }
    if ('result' in value) {
      const inner = value.result;
      if (typeof inner === 'string') {
        if (inner === 'undefined') return undefined;
        const innerParsed = tryParseJson(inner);
        return innerParsed !== undefined ? innerParsed : inner;
      }
      return inner;
    }
  }
  return value;
}

function formatSnapshotNode(node, depth = 0, lines = []) {
  if (!node || typeof node !== 'object') return lines;
  const indent = '  '.repeat(depth);
  const role = node.role || 'generic';
  const attrs = [];
  if (node.level !== undefined) attrs.push(`[level=${node.level}]`);
  if (node.active) attrs.push('[active]');
  if (node.checked !== undefined) attrs.push(`[checked=${node.checked}]`);
  if (node.disabled) attrs.push('[disabled]');
  if (node.expanded !== undefined) attrs.push(`[expanded=${node.expanded}]`);
  if (node.selected) attrs.push('[selected]');
  if (node.ref) attrs.push(`[ref=${node.ref}]`);
  const namePart = node.name ? ` ${JSON.stringify(String(node.name))}` : '';
  const suffix = Array.isArray(node.children) && node.children.length > 0 ? ':' : '';
  lines.push(`${indent}- ${role}${namePart}${attrs.length ? ` ${attrs.join(' ')}` : ''}${suffix}`);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      formatSnapshotNode(child, depth + 1, lines);
    }
  }
  return lines;
}

function normalizeSnapshotLines(input) {
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) {
    const out = [];
    for (const node of input) formatSnapshotNode(node, 0, out);
    return out;
  }
  if (typeof input === 'object') {
    if (Array.isArray(input.snapshot)) return normalizeSnapshotLines(input.snapshot);
    if (typeof input.text === 'string') return normalizeSnapshotLines(input.text);
    return [];
  }
  const raw = String(input);
  const yamlBlock = /```yaml\s*\r?\n([\s\S]*?)```/.exec(raw);
  const body = yamlBlock ? yamlBlock[1] : raw;
  return body
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim().length > 0);
}

function isKeyCompactLine(line) {
  const trimmed = line.trim();
  if (/^-\s+\/baseURI:\s*\S/.test(trimmed)) return true;
  if (/^-\s+text:\s*\S/.test(trimmed)) return true;

  const hasRef = /\[ref=[^\]]+\]/.test(trimmed);
  const roleMatch = /^-\s+'?([a-zA-Z0-9_-]+)/.exec(trimmed);
  const role = roleMatch ? roleMatch[1].toLowerCase() : '';
  if (STRUCTURAL_ROLES.has(role)) return true;
  if (hasRef) {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (/\[(active|checked|selected|expanded|cursor=pointer)[^\]]*\]/.test(trimmed)) return true;
    // Keep non-generic ref nodes, named generic nodes, or generic/group nodes with inline text value.
    if (role !== 'generic' && role !== 'group' && role !== 'none' && role !== 'presentation') return true;
    if (/^-\s+'?[a-zA-Z0-9_-]+\s+"[^"]+"/.test(trimmed)) return true;
    if (/:\s+\S/.test(trimmed)) return true;
  }
  return false;
}

function stripRefAttr(line) {
  return line.replace(/\s*\[ref=[^\]]+\]/g, '');
}

function lineIndent(line) {
  return line.length - line.trimStart().length;
}

function findSnapshotLines(rawLines, findLower) {
  const out = [];
  const seen = new Set();
  for (let i = 0; i < rawLines.length; i += 1) {
    if (seen.has(i)) continue;
    const line = rawLines[i];
    if (!stripRefAttr(line).toLowerCase().includes(findLower)) continue;
    seen.add(i);
    out.push(line);

    const baseIndent = lineIndent(line);
    const subtree = [];
    for (let j = i + 1; j < rawLines.length; j += 1) {
      if (lineIndent(rawLines[j]) <= baseIndent) break;
      subtree.push({ idx: j, line: rawLines[j] });
    }
    if (subtree.length > 0 && subtree.length <= FIND_SUBTREE_MAX_LINES) {
      for (const child of subtree) {
        if (!seen.has(child.idx)) {
          seen.add(child.idx);
          out.push(child.line);
        }
      }
    }
  }
  return out;
}

function resolveSnapshotCharLimit(explicitMaxChars, maxLines, all, defaultMaxChars = DEFAULT_SNAPSHOT.max_chars) {
  if (explicitMaxChars !== undefined && explicitMaxChars !== null && explicitMaxChars !== '') {
    return parsePositiveInt(explicitMaxChars, defaultMaxChars);
  }
  if (all) {
    return Math.min(MAX_SCALED_SNAPSHOT_CHARS, Math.max(DEFAULT_ALL_SNAPSHOT_MAX_CHARS, maxLines * 80));
  }
  if (maxLines > DEFAULT_SNAPSHOT.max_lines) {
    return Math.min(MAX_SCALED_SNAPSHOT_CHARS, Math.max(defaultMaxChars, maxLines * 80));
  }
  return defaultMaxChars;
}

/**
 * Filter and truncate a Playwright accessibility snapshot for minimal LLM context cost.
 */
export function compactSnapshotText(input, opts = {}) {
  const maxLines = parsePositiveInt(opts.maxLines ?? opts.max_lines, DEFAULT_SNAPSHOT.max_lines);
  const all = Boolean(opts.all);
  const maxChars = resolveSnapshotCharLimit(opts.maxChars ?? opts.max_chars, maxLines, all);
  const find = typeof opts.find === 'string' && opts.find.trim().length > 0 ? opts.find.trim().toLowerCase() : '';
  const snapshotFile = opts.snapshotFile || opts.file || undefined;

  const rawLines = normalizeSnapshotLines(input);
  let candidates;
  if (find) {
    candidates = findSnapshotLines(rawLines, find);
  } else if (all) {
    candidates = rawLines;
  } else {
    candidates = rawLines.filter(isKeyCompactLine);
    if (candidates.length === 0 && rawLines.length > 0) {
      candidates = rawLines;
    }
  }

  const kept = [];
  let chars = 0;
  let truncated = false;
  for (const line of candidates) {
    if (kept.length >= maxLines) {
      truncated = true;
      break;
    }
    const nextChars = chars + line.length + (kept.length > 0 ? 1 : 0);
    if (nextChars > maxChars) {
      if (kept.length === 0) {
        kept.push(line.slice(0, maxChars));
      }
      truncated = true;
      break;
    }
    kept.push(line);
    chars = nextChars;
  }

  return {
    text: kept.join('\n'),
    lines: kept.length,
    totalLines: candidates.length,
    rawLines: rawLines.length,
    truncated,
    ...(snapshotFile ? { snapshotFile } : {}),
  };
}

function unwrapTextPayload(raw) {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') {
    const parsed = tryParseJson(raw);
    if (parsed && typeof parsed === 'object') return unwrapTextPayload(parsed);
    return raw;
  }
  if (typeof raw === 'object') {
    if (typeof raw.result === 'string') return raw.result;
    if (typeof raw.stdout === 'string') return unwrapTextPayload(raw.stdout);
    if (raw.json !== undefined) return unwrapTextPayload(raw.json);
  }
  return String(raw);
}

/**
 * Extract up to `limit` error/warning entries from `playwright-cli console` output.
 */
export function parseConsoleIssues(raw, { limit = 10 } = {}) {
  const maxItems = parsePositiveInt(limit, 10);
  if (Array.isArray(raw)) {
    const items = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const lvl = String(entry.level || entry.type || '').toLowerCase();
      if (lvl !== 'error' && lvl !== 'warning' && lvl !== 'warn') continue;
      items.push({
        level: lvl === 'warn' ? 'warning' : lvl,
        text: String(entry.text ?? entry.message ?? ''),
        ...(entry.location ? { location: String(entry.location) } : {}),
      });
      if (items.length >= maxItems) break;
    }
    return items;
  }

  const text = unwrapTextPayload(raw);
  const items = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^\[(ERROR|WARNING|WARN)\]\s+(.+)$/i.exec(line);
    if (!match) continue;
    const level = match[1].toUpperCase() === 'ERROR' ? 'error' : 'warning';
    const body = match[2];
    const atIdx = body.lastIndexOf(' @ ');
    const message = atIdx >= 0 ? body.slice(0, atIdx).trim() : body.trim();
    const location = atIdx >= 0 ? body.slice(atIdx + 3).trim() : '';
    items.push({
      level,
      text: message,
      ...(location ? { location } : {}),
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

/**
 * Parse network request entries from `playwright-cli requests` output (all or failed-only).
 */
export function parseRequestsList(raw, { limit = 200, failedOnly = false } = {}) {
  const maxItems = parsePositiveInt(limit, 200);
  if (Array.isArray(raw)) {
    const items = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const status = typeof entry.status === 'number' ? entry.status : null;
      const failed = Boolean(entry.failed || (status !== null && status >= 400));
      if (failedOnly && !failed) continue;
      items.push({
        ...(entry.index !== undefined ? { index: Number(entry.index) } : {}),
        method: String(entry.method || 'GET').toUpperCase(),
        url: String(entry.url || ''),
        status,
        statusText: String(entry.statusText || ''),
        failed,
      });
      if (items.length >= maxItems) break;
    }
    return items;
  }

  const text = unwrapTextPayload(raw);
  const items = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^(?:(\d+)\.\s*)?\[([A-Z]+)\]\s+(\S+)\s+=>\s+\[(FAILED|\d+)\]\s*(.*)$/i.exec(line);
    if (!match) continue;
    const statusToken = match[4].toUpperCase();
    const isFailedToken = statusToken === 'FAILED';
    const status = isFailedToken ? null : Number(statusToken);
    const failed = isFailedToken || (Number.isFinite(status) && status >= 400);
    if (failedOnly && !failed) continue;
    items.push({
      ...(match[1] ? { index: Number(match[1]) } : {}),
      method: match[2].toUpperCase(),
      url: match[3],
      status,
      statusText: (match[5] || '').trim(),
      failed,
    });
    if (items.length >= maxItems) break;
  }
  return items;
}

/**
 * Extract up to `limit` failed or HTTP >= 400 requests from `playwright-cli requests` output.
 */
export function parseFailedRequests(raw, { limit = 10 } = {}) {
  return parseRequestsList(raw, { limit, failedOnly: true });
}

/**
 * Execute `playwright-cli` with isolated output directory, root sandbox guard, and JSON parsing.
 */
export async function runPlaywrightCli(args, opts = {}, deps = {}) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new BrowserError('bad-arg', 'playwright-cli command arguments must be a non-empty array');
  }
  const env = deps.env ? { ...deps.env } : (opts.env ? { ...opts.env } : { ...process.env });
  const browserCfg = opts.browserConfig || resolveBrowserConfig({
    homeDir: opts.homeDir ?? deps.homeDir,
    config: opts.config ?? deps.config,
    env,
  });
  const session = sanitizeSession(opts.session ?? browserCfg.default_session);

  const findBin = deps.findExecutable || findExecutable;
  const bin = deps.playwrightBin || findBin(browserCfg.command, env);
  if (!bin) {
    throw new BrowserError(
      'missing-bin',
      `Missing ${browserCfg.command}. Install it with: npm install -g @playwright/cli`,
    );
  }

  const commandName = String(args[0] || '');
  const hasSessionFlag = args.some((a) => a === '-s' || a.startsWith('-s=') || a === '--session' || a.startsWith('--session='));
  const needsSession = !GLOBAL_CLI_COMMANDS.has(commandName) && !hasSessionFlag;
  const wantJson = opts.json !== false && !args.includes('--json') && !args.includes('--raw');

  const fullArgs = [
    ...(needsSession ? [`-s=${session}`] : []),
    ...args,
    ...(wantJson ? ['--json'] : []),
  ];

  const pwEnv = buildPlaywrightEnv(browserCfg, session, {
    homeDir: browserCfg.homeDir,
    browser: opts.browser,
    sandbox: opts.sandbox,
    idleTimeoutMs: opts.idleTimeoutMs,
    env,
  });

  const timeoutMs = parsePositiveInt(opts.timeoutMs, browserCfg.timeout_ms);
  const cwd = opts.cwd || process.cwd();
  const execImpl = deps.execFileAsync || execFileAsyncDefault;

  let stdout = '';
  let stderr = '';
  try {
    const out = await execImpl(bin, fullArgs, {
      cwd,
      env: pwEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_CLI_BUFFER,
    });
    stdout = String(out?.stdout ?? '');
    stderr = String(out?.stderr ?? '');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new BrowserError(
        'missing-bin',
        `Missing ${browserCfg.command}. Install it with: npm install -g @playwright/cli`,
      );
    }
    if (error?.killed || error?.signal === 'SIGTERM' || error?.code === 'ETIMEDOUT') {
      throw new BrowserError('timeout', `playwright-cli ${commandName} timed out after ${timeoutMs}ms`);
    }
    const errOut = String(error?.stdout ?? '');
    const errText = String(error?.stderr ?? '');
    const parsedErr = tryParseJson(errOut) || tryParseJson(errText);
    if (parsedErr && typeof parsedErr === 'object' && parsedErr.error) {
      throw new BrowserError('browser-error', String(parsedErr.error), parsedErr);
    }
    const detail = errText.trim() || errOut.trim() || (error instanceof Error ? error.message : String(error));
    throw new BrowserError('browser-error', `playwright-cli ${commandName} failed: ${detail}`);
  }

  const parsedJson = tryParseJson(stdout);
  if (parsedJson && typeof parsedJson === 'object' && parsedJson.isError === true) {
    throw new BrowserError('browser-error', String(parsedJson.error || `playwright-cli ${commandName} failed`), parsedJson);
  }

  return {
    ok: true,
    session,
    stdout,
    stderr,
    json: parsedJson ?? null,
    outputDir: pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR,
    cwd,
  };
}

function prepareContext(opts = {}, deps = {}) {
  const env = deps.env ? { ...deps.env } : (opts.env ? { ...opts.env } : { ...process.env });
  const loaded = loadEnv({ homeDir: deps.homeDir ?? opts.homeDir, config: deps.config ?? opts.config, env });
  const config = loaded.config;
  assertCapabilityEnabled(config, 'browser', false);
  const browserConfig = resolveBrowserConfig({ homeDir: loaded.homeDir, config, env });
  return { env, config, homeDir: loaded.homeDir, browserConfig };
}

function attachInspect(target, formatter) {
  Object.defineProperty(target, INSPECT_SYMBOL, {
    enumerable: false,
    configurable: true,
    value() {
      return formatter(this);
    },
  });
  return target;
}

function resolveSnapshotFilePath(cliRes) {
  const rawFile = cliRes?.json?.result?.snapshot?.file || cliRes?.json?.snapshot?.file;
  if (typeof rawFile !== 'string' || !rawFile.trim()) return null;
  return path.resolve(cliRes.cwd || process.cwd(), rawFile.trim());
}

function readSnapshotPayload(cliRes, fallbackFile = null) {
  const file = resolveSnapshotFilePath(cliRes) || fallbackFile;
  if (file) {
    try {
      return { raw: fs.readFileSync(file, 'utf8'), file };
    } catch {
      // Fall back to inline JSON/stdout when running against mocked CLI runners.
    }
  }
  if (cliRes?.json?.snapshot !== undefined) return { raw: cliRes.json.snapshot, file };
  if (cliRes?.json?.result !== undefined) return { raw: cliRes.json.result, file };
  return { raw: cliRes?.stdout || '', file };
}

function buildOpenArgs(url, opts, browserConfig) {
  const args = ['open'];
  if (url) args.push(url);
  if (opts.headed ?? browserConfig.headed) args.push('--headed');
  const browser = opts.browser !== undefined ? opts.browser : browserConfig.browser;
  if (browser) {
    if (!BROWSER_TYPES.includes(String(browser).toLowerCase())) {
      throw new BrowserError('bad-arg', `Invalid --browser "${browser}"; expected ${BROWSER_TYPES.join('|')}`);
    }
    args.push(`--browser=${String(browser).toLowerCase()}`);
  }
  if (opts.persistent) args.push('--persistent');
  if (opts.extension) args.push('--extension');
  if (opts.mobile) args.push('--mobile');
  if (opts.device) args.push(`--device=${opts.device}`);
  if (opts.profile) args.push(`--profile=${opts.profile}`);
  if (opts.idleTimeoutMs !== undefined) args.push(`--idle-timeout=${opts.idleTimeoutMs}`);
  return args;
}

function resolveSessionArg(sessionOrOpts, opts) {
  if (sessionOrOpts && typeof sessionOrOpts === 'object' && !Array.isArray(sessionOrOpts)) {
    return { opts: { ...sessionOrOpts, ...(opts || {}) } };
  }
  return { sessionArg: sessionOrOpts, opts: opts || {} };
}

function resolveUrlArg(urlOrOpts, opts) {
  if (urlOrOpts && typeof urlOrOpts === 'object' && !Array.isArray(urlOrOpts)) {
    return { url: urlOrOpts.url, opts: { ...urlOrOpts, ...(opts || {}) } };
  }
  return { url: urlOrOpts, opts: opts || {} };
}

/**
 * Open a browser session (optionally navigating to `url`).
 */
export async function browserOpen(urlOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { url, opts: o } = resolveUrlArg(urlOrOpts, opts);
  const ctx = prepareContext(o, deps);
  const session = sanitizeSession(o.session ?? ctx.browserConfig.default_session);
  if (url !== undefined && url !== null && String(url).trim() !== '') {
    assertBrowserUrl(String(url), { allowLocal: ctx.browserConfig.allow_local });
  }

  const openArgs = buildOpenArgs(url ? String(url).trim() : '', o, ctx.browserConfig);
  const res = await runPlaywrightCli(openArgs, {
    session,
    browserConfig: ctx.browserConfig,
    browser: o.browser,
    sandbox: o.sandbox,
    idleTimeoutMs: o.idleTimeoutMs,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  }, deps);

  const { maxLines, maxChars, all } = resolveSnapshotLimits(o, ctx);
  const snapPayload = readSnapshotPayload(res);
  const compacted = compactSnapshotText(snapPayload.raw, {
    maxLines,
    maxChars,
    all,
    snapshotFile: snapPayload.file,
  });

  return attachInspect({
    session,
    pid: res.json?.pid ?? null,
    url: url ? String(url).trim() : 'about:blank',
    snapshot: compacted.text,
    snapshotFile: snapPayload.file,
    snapshotTruncated: compacted.truncated,
    elapsedMs: Date.now() - startedAt,
  }, (self) => {
    const lines = [`BrowserOpen(session=${self.session}${self.pid ? `, pid=${self.pid}` : ''}, url=${self.url}, ${self.elapsedMs}ms)`];
    if (self.snapshot) lines.push(self.snapshot);
    if (self.snapshotTruncated && self.snapshotFile) lines.push(`[truncated; full snapshot: ${self.snapshotFile}]`);
    return lines.join('\n');
  });
}

function resolveSnapshotLimits(o, ctx, { allowInteractive = false } = {}) {
  const depth = parsePositiveInt(o.depth, ctx.browserConfig.snapshot.depth);
  const all = allowInteractive ? Boolean(o.all && !o.interactive) : Boolean(o.all);
  const maxLines = parsePositiveInt(o.maxLines, ctx.browserConfig.snapshot.max_lines);
  const explicitChars = o.maxChars ?? o.max_chars;
  const maxChars = resolveSnapshotCharLimit(
    explicitChars,
    maxLines,
    all,
    ctx.browserConfig.snapshot.max_chars,
  );
  return { depth, maxLines, maxChars, all };
}

function getCheckStatePath(outputDir) {
  return path.join(outputDir, '.fstack-check-state.json');
}

function readCheckBaseline(outputDir) {
  if (!outputDir) return null;
  try {
    const raw = fs.readFileSync(getCheckStatePath(outputDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        consoleIssueCount: Number.isFinite(parsed.consoleIssueCount) ? parsed.consoleIssueCount : 0,
        maxRequestIndex: Number.isFinite(parsed.maxRequestIndex) ? parsed.maxRequestIndex : 0,
      };
    }
  } catch {
    // Missing or unreadable baseline simply starts fresh.
  }
  return null;
}

function writeCheckBaseline(outputDir, consoleIssueCount, maxRequestIndex) {
  if (!outputDir) return;
  try {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      getCheckStatePath(outputDir),
      JSON.stringify({ consoleIssueCount, maxRequestIndex, updatedAt: Date.now() }),
    );
  } catch {
    // Ignore non-fatal baseline persistence errors.
  }
}

function clearCheckBaseline(outputDir) {
  if (!outputDir) return;
  try {
    fs.rmSync(getCheckStatePath(outputDir), { force: true });
  } catch {
    // Ignore.
  }
}

function extractCheckSummary(consoleRes, reqRes) {
  const allIssues = consoleRes ? parseConsoleIssues(consoleRes.json ?? consoleRes.stdout, { limit: 200 }) : [];
  const allRequests = reqRes ? parseRequestsList(reqRes.json ?? reqRes.stdout, { limit: 500 }) : [];
  const allFailed = allRequests.filter((r) => r.failed);
  const maxRequestIndex = allRequests.reduce((max, r) => Math.max(max, r.index ?? 0), 0);
  return { allIssues, allRequests, allFailed, maxRequestIndex };
}

function formatCheckLines(res, { deltaAware = false, consoleLabel = 'Console issues', failedLabel = 'Failed requests' } = {}) {
  const out = [];
  const totalConsole = res.consoleErrors?.length || 0;
  const newConsole = res.newConsoleErrors?.length ?? totalConsole;
  if (deltaAware && res.hasDeltaBaseline) {
    if (newConsole > 0) {
      const earlier = Math.max(0, totalConsole - newConsole);
      out.push(`New console issues (${newConsole}${earlier > 0 ? `, +${earlier} earlier` : ''}):`);
      for (const c of res.newConsoleErrors) {
        out.push(`  [${c.level}] ${c.text}${c.location ? ` @ ${c.location}` : ''}`);
      }
    } else if (totalConsole > 0) {
      out.push(`${consoleLabel}: 0 new (${totalConsole} earlier in session)`);
    }
  } else if (totalConsole > 0) {
    out.push(`${consoleLabel} (${totalConsole}):`);
    for (const c of res.consoleErrors) {
      out.push(`  [${c.level}] ${c.text}${c.location ? ` @ ${c.location}` : ''}`);
    }
  }

  const totalFailed = res.failedRequests?.length || 0;
  const newFailed = res.newFailedRequests?.length ?? totalFailed;
  if (deltaAware && res.hasDeltaBaseline) {
    if (newFailed > 0) {
      const earlier = Math.max(0, totalFailed - newFailed);
      out.push(`New failed requests (${newFailed}${earlier > 0 ? `, +${earlier} earlier` : ''}):`);
      for (const r of res.newFailedRequests) {
        out.push(`  [${r.method}] ${r.url} => [${r.status ?? 'FAILED'}]${r.statusText ? ` ${r.statusText}` : ''}`);
      }
    } else if (totalFailed > 0) {
      out.push(`${failedLabel}: 0 new (${totalFailed} earlier in session)`);
    }
  } else if (totalFailed > 0) {
    out.push(`${failedLabel} (${totalFailed}):`);
    for (const r of res.failedRequests) {
      out.push(`  [${r.method}] ${r.url} => [${r.status ?? 'FAILED'}]${r.statusText ? ` ${r.statusText}` : ''}`);
    }
  }
  return out;
}

function buildInspectRunCode(waitSelector, waitText, waitTimeoutMs) {
  const parts = ['async (page) => {'];
  if (waitSelector) {
    parts.push(`  await page.waitForSelector(${JSON.stringify(waitSelector)}, { timeout: ${waitTimeoutMs} });`);
  }
  if (waitText) {
    parts.push(`  await page.getByText(${JSON.stringify(waitText)}).first().waitFor({ state: 'visible', timeout: ${waitTimeoutMs} });`);
  }
  parts.push(
    '  const state = await page.evaluate(() => {',
    '    const chunks = [];',
    '    let total = 0;',
    '    const pushText = (s) => {',
    '      const clean = (s || "").replace(/\\s+/g, " ").trim();',
    '      if (!clean || total >= 800) return;',
    '      chunks.push(clean);',
    '      total += clean.length + 1;',
    '    };',
    '    const walk = (node, depth = 0) => {',
    '      if (!node || depth > 64 || total >= 800) return;',
    '      if (node.nodeType === 3) { pushText(node.nodeValue); return; }',
    '      if (node.nodeType === 1) {',
    '        const tag = node.tagName;',
    '        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || node.hidden) return;',
    '        if (node.shadowRoot) walk(node.shadowRoot, depth + 1);',
    '        if (tag === "IFRAME") {',
    '          try { if (node.contentDocument && node.contentDocument.body) walk(node.contentDocument.body, depth + 1); } catch {}',
    '        }',
    '      }',
    '      for (let c = node.firstChild; c && total < 800; c = c.nextSibling) walk(c, depth + 1);',
    '    };',
    '    walk(document.body, 0);',
    '    return {',
    '      readyState: document.readyState,',
    '      textPreview: chunks.join(" ").slice(0, 800),',
    '    };',
    '  });',
    '  return { url: page.url(), title: await page.title(), readyState: state.readyState, textPreview: state.textPreview };',
    '}',
  );
  return parts.join('\n');
}

async function navigateOrOpenForInspect(url, session, o, ctx, cliOpts, deps) {
  const forceOpen = Boolean(o.headed || o.browser || o.persistent || o.extension);
  if (!forceOpen) {
    try {
      return await runPlaywrightCli(['goto', url], cliOpts, deps);
    } catch (error) {
      if (!(error instanceof BrowserError) || !/not open/i.test(error.message)) {
        throw error;
      }
    }
  }
  const openArgs = buildOpenArgs(url, o, ctx.browserConfig);
  return runPlaywrightCli(openArgs, cliOpts, deps);
}

/**
 * One-round-trip inspection for React SPAs and web apps:
 * navigate (or reuse open session) -> wait for selector/text -> compact refs + console errors + failed requests.
 */
export async function browserInspect(urlOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { url, opts: o } = resolveUrlArg(urlOrOpts, opts);
  const ctx = prepareContext(o, deps);
  const session = sanitizeSession(o.session ?? ctx.browserConfig.default_session);

  const cleanUrl = url !== undefined && url !== null ? String(url).trim() : '';
  if (cleanUrl) {
    assertBrowserUrl(cleanUrl, { allowLocal: ctx.browserConfig.allow_local });
  }

  const timeoutMs = parsePositiveInt(o.timeoutMs, ctx.browserConfig.timeout_ms);
  const { depth, maxLines, maxChars, all } = resolveSnapshotLimits(o, ctx);

  const cliOpts = {
    session,
    browserConfig: ctx.browserConfig,
    browser: o.browser,
    sandbox: o.sandbox,
    idleTimeoutMs: o.idleTimeoutMs,
    timeoutMs,
    env: ctx.env,
  };

  let navRes = null;
  if (cleanUrl) {
    navRes = await navigateOrOpenForInspect(cleanUrl, session, o, ctx, cliOpts, deps);
  }

  const waitSelector = typeof o.waitSelector === 'string' ? o.waitSelector.trim() : (typeof o.wait === 'string' ? o.wait.trim() : '');
  const waitText = typeof o.waitText === 'string' ? o.waitText.trim() : '';
  const waitTimeoutMs = Math.min(timeoutMs, 15_000);
  const inspectCode = buildInspectRunCode(waitSelector, waitText, waitTimeoutMs);

  const runCodeRes = await runPlaywrightCli(['run-code', inspectCode], cliOpts, deps);
  const pageInfo = unwrapRunCodeResult(runCodeRes.json ?? runCodeRes.stdout) || {};

  const pwEnv = buildPlaywrightEnv(ctx.browserConfig, session, { homeDir: ctx.homeDir, env: ctx.env });
  const snapTargetFile = path.join(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, `inspect-${Date.now()}.yml`);

  const [snapRes, consoleRes, reqRes] = await Promise.all([
    runPlaywrightCli(['snapshot', `--depth=${depth}`, `--filename=${snapTargetFile}`], cliOpts, deps)
      .catch(() => navRes),
    runPlaywrightCli(['console', 'warning'], cliOpts, deps).catch(() => null),
    runPlaywrightCli(['requests'], cliOpts, deps).catch(() => null),
  ]);

  const snapPayload = readSnapshotPayload(snapRes || navRes, snapTargetFile);
  const compacted = compactSnapshotText(snapPayload.raw, {
    maxLines,
    maxChars,
    all,
    snapshotFile: snapPayload.file,
  });

  const { allIssues, allFailed, maxRequestIndex } = extractCheckSummary(consoleRes, reqRes);
  writeCheckBaseline(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, allIssues.length, maxRequestIndex);
  const consoleErrors = allIssues.slice(0, 10);
  const failedRequests = allFailed.slice(0, 10);

  return attachInspect({
    session,
    url: typeof pageInfo.url === 'string' && pageInfo.url ? pageInfo.url : cleanUrl,
    title: typeof pageInfo.title === 'string' ? pageInfo.title : '',
    readyState: typeof pageInfo.readyState === 'string' ? pageInfo.readyState : '',
    textPreview: typeof pageInfo.textPreview === 'string' ? pageInfo.textPreview : '',
    snapshot: compacted.text,
    snapshotFile: compacted.snapshotFile || null,
    snapshotTruncated: compacted.truncated,
    snapshotLines: compacted.lines,
    snapshotTotalLines: compacted.totalLines,
    consoleErrors,
    failedRequests,
    elapsedMs: Date.now() - startedAt,
  }, formatInspectSummary);
}

function formatInspectSummary(self) {
  const head = `BrowserInspect(session=${self.session}, url=${self.url || '(current)'}, title=${JSON.stringify(self.title)}, ready=${self.readyState || 'unknown'}, ${self.elapsedMs}ms)`;
  const parts = [head];
  if (self.textPreview) parts.push(`text: ${self.textPreview.slice(0, 240)}`);
  if (self.snapshot) {
    parts.push(`snapshot (${self.snapshotLines}/${self.snapshotTotalLines} lines):`);
    parts.push(self.snapshot);
  }
  if (self.snapshotTruncated && self.snapshotFile) {
    parts.push(`[truncated; full snapshot: ${self.snapshotFile}]`);
  }
  parts.push(...formatCheckLines(self, { consoleLabel: 'consoleIssues', failedLabel: 'failedRequests' }));
  return parts.join('\n');
}

function normalizePlaywrightCode(code) {
  const trimmed = String(code || '').trim();
  if (!trimmed) {
    throw new BrowserError('bad-arg', 'Missing Playwright code (pass inline code, --file <path>, or - for stdin)');
  }
  const looksLikeFn = /^(?:async\s+)?(?:\([^)]*\)|[a-zA-Z_$][\w$]*)\s*=>|^(?:async\s+)?function\b/.test(trimmed);
  return looksLikeFn ? trimmed : `async (page) => {\n${trimmed}\n}`;
}

/**
 * Execute Playwright code inside a session with optional post-run error checks and compact snapshot.
 */
export async function browserRun(sessionOrOpts, codeOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  let sessionArg;
  let rawCode;
  let o;
  let d = deps;

  if (sessionOrOpts && typeof sessionOrOpts === 'object' && !Array.isArray(sessionOrOpts)) {
    o = { ...sessionOrOpts, ...(typeof codeOrOpts === 'object' && codeOrOpts ? codeOrOpts : {}) };
    rawCode = o.code;
    d = (opts && typeof opts === 'object' && !Array.isArray(opts) && Object.keys(d).length === 0) ? opts : d;
  } else if (codeOrOpts && typeof codeOrOpts === 'object' && !Array.isArray(codeOrOpts)) {
    sessionArg = sessionOrOpts;
    o = { ...codeOrOpts };
    rawCode = o.code;
    d = (opts && typeof opts === 'object' && Object.keys(d).length === 0) ? opts : d;
  } else {
    sessionArg = sessionOrOpts;
    rawCode = codeOrOpts;
    o = opts || {};
  }

  const ctx = prepareContext(o, d);
  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);

  if (!rawCode && o.file) {
    try {
      rawCode = fs.readFileSync(path.resolve(o.file), 'utf8');
    } catch (error) {
      throw new BrowserError('bad-arg', `Failed to read code file ${o.file}: ${error.message}`);
    }
  }
  const fnCode = normalizePlaywrightCode(rawCode);

  const cliOpts = {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  };

  const runRes = await runPlaywrightCli(['run-code', fnCode], cliOpts, d);
  const result = unwrapRunCodeResult(runRes.json ?? runRes.stdout);

  const wantCheck = Boolean(o.check);
  const wantSnapshot = Boolean(o.snapshot || o.interactive);
  const { depth, maxLines, maxChars, all } = resolveSnapshotLimits(o, ctx, { allowInteractive: true });
  const pwEnv = (wantSnapshot || wantCheck)
    ? buildPlaywrightEnv(ctx.browserConfig, session, { homeDir: ctx.homeDir, env: ctx.env })
    : null;
  const snapFile = wantSnapshot ? path.join(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, `run-${Date.now()}.yml`) : null;

  const [snapRes, consoleRes, reqRes] = await Promise.all([
    wantSnapshot
      ? runPlaywrightCli(['snapshot', `--depth=${depth}`, `--filename=${snapFile}`], cliOpts, d).catch(() => null)
      : null,
    wantCheck ? runPlaywrightCli(['console', 'warning'], cliOpts, d).catch(() => null) : null,
    wantCheck ? runPlaywrightCli(['requests'], cliOpts, d).catch(() => null) : null,
  ]);

  const out = {
    session,
    result,
  };

  if (wantCheck) {
    const prevBaseline = readCheckBaseline(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR);
    const { allIssues, allFailed, maxRequestIndex } = extractCheckSummary(consoleRes, reqRes);
    out.consoleErrors = allIssues.slice(0, 10);
    out.failedRequests = allFailed.slice(0, 10);
    if (prevBaseline) {
      out.hasDeltaBaseline = true;
      out.newConsoleErrors = (
        allIssues.length >= prevBaseline.consoleIssueCount
          ? allIssues.slice(prevBaseline.consoleIssueCount)
          : allIssues
      ).slice(0, 10);
      out.newFailedRequests = (
        maxRequestIndex >= prevBaseline.maxRequestIndex
          ? allFailed.filter((r) => (r.index ?? 0) > prevBaseline.maxRequestIndex)
          : allFailed
      ).slice(0, 10);
    } else {
      out.hasDeltaBaseline = false;
      out.newConsoleErrors = out.consoleErrors;
      out.newFailedRequests = out.failedRequests;
    }
    writeCheckBaseline(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, allIssues.length, maxRequestIndex);
  }

  if (wantSnapshot && snapRes) {
    const snapPayload = readSnapshotPayload(snapRes, snapFile);
    const compacted = compactSnapshotText(snapPayload.raw, {
      maxLines,
      maxChars,
      all,
      snapshotFile: snapPayload.file,
    });
    out.snapshot = compacted.text;
    out.snapshotFile = compacted.snapshotFile || null;
    out.snapshotTruncated = compacted.truncated;
    out.snapshotLines = compacted.lines;
    out.snapshotTotalLines = compacted.totalLines;
  }

  out.elapsedMs = Date.now() - startedAt;

  return attachInspect(out, (self) => {
    const lines = [`BrowserRun(session=${self.session}, ${self.elapsedMs}ms)`];
    lines.push(`result: ${util.inspect(self.result, { depth: 4, breakLength: 80 })}`);
    lines.push(...formatCheckLines(self, { deltaAware: true }));
    if (self.snapshot) {
      lines.push(`snapshot (${self.snapshotLines}/${self.snapshotTotalLines} lines):`);
      lines.push(self.snapshot);
    }
    return lines.join('\n');
  });
}

/**
 * Capture and compact an accessibility snapshot of the current page or target element.
 */
export async function browserSnapshot(sessionOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { sessionArg, opts: o } = resolveSessionArg(sessionOrOpts, opts);
  const ctx = prepareContext(o, deps);
  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);

  const { depth, maxLines, maxChars, all } = resolveSnapshotLimits(o, ctx);

  const pwEnv = buildPlaywrightEnv(ctx.browserConfig, session, { homeDir: ctx.homeDir, env: ctx.env });
  const snapTargetFile = path.join(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR, `snapshot-${Date.now()}.yml`);

  const args = ['snapshot'];
  if (o.target) args.push(String(o.target));
  args.push(`--depth=${depth}`, `--filename=${snapTargetFile}`);

  const res = await runPlaywrightCli(args, {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  }, deps);

  const snapPayload = readSnapshotPayload(res, snapTargetFile);
  const compacted = compactSnapshotText(snapPayload.raw, {
    maxLines,
    maxChars,
    all,
    find: o.find,
    snapshotFile: snapPayload.file,
  });

  return attachInspect({
    session,
    snapshot: compacted.text,
    snapshotFile: compacted.snapshotFile || null,
    truncated: compacted.truncated,
    lines: compacted.lines,
    totalLines: compacted.totalLines,
    rawLines: compacted.rawLines,
    elapsedMs: Date.now() - startedAt,
  }, (self) => {
    const lines = [`BrowserSnapshot(session=${self.session}, lines=${self.lines}/${self.totalLines}, truncated=${self.truncated}, ${self.elapsedMs}ms)`];
    if (self.snapshot) lines.push(self.snapshot);
    if (self.snapshotFile) lines.push(`file: ${self.snapshotFile}`);
    return lines.join('\n');
  });
}

/**
 * Capture a screenshot to disk under $FSTACK_HOME/data/browser/shots/ (never prints base64).
 */
export async function browserScreenshot(sessionOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { sessionArg, opts: o } = resolveSessionArg(sessionOrOpts, opts);
  const ctx = prepareContext(o, deps);
  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);

  let filePath;
  if (o.filename) {
    filePath = path.resolve(String(o.filename));
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } else {
    const shotsDir = path.join(ctx.homeDir, 'data', 'browser', 'shots');
    fs.mkdirSync(shotsDir, { recursive: true });
    filePath = path.join(shotsDir, `${session}-${Date.now()}.png`);
  }

  const args = ['screenshot'];
  if (o.target) args.push(String(o.target));
  args.push(`--filename=${filePath}`);
  if (o.fullPage || o.full_page) args.push('--full-page');

  await runPlaywrightCli(args, {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  }, deps);

  return {
    session,
    file: filePath,
    fullPage: Boolean(o.fullPage || o.full_page),
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Close one session or all sessions.
 */
export async function browserClose(sessionOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { sessionArg, opts: o } = resolveSessionArg(sessionOrOpts, opts);
  const ctx = prepareContext(o, deps);

  if (o.all) {
    const res = await runPlaywrightCli(['close-all'], {
      browserConfig: ctx.browserConfig,
      timeoutMs: o.timeoutMs,
      env: ctx.env,
    }, deps);
    return {
      all: true,
      closed: Array.isArray(res.json?.closed) ? res.json.closed : [],
      elapsedMs: Date.now() - startedAt,
    };
  }

  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);
  const res = await runPlaywrightCli(['close'], {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  }, deps);
  return {
    session,
    status: res.json?.status || 'closed',
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * List running/known playwright-cli browser sessions.
 */
export async function browserSessions(opts = {}, deps = {}) {
  const startedAt = Date.now();
  const ctx = prepareContext(opts, deps);
  const args = ['list', ...(opts.all ? ['--all'] : [])];
  const res = await runPlaywrightCli(args, {
    browserConfig: ctx.browserConfig,
    timeoutMs: opts.timeoutMs,
    env: ctx.env,
  }, deps);

  return {
    browsers: Array.isArray(res.json?.browsers) ? res.json.browsers : [],
    ...(Array.isArray(res.json?.servers) ? { servers: res.json.servers } : {}),
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Structured network capture, single-request inspection (headers + bodies), and route mocking.
 */
export async function browserNetwork(sessionOrOpts, opts = {}, deps = {}) {
  const startedAt = Date.now();
  const { sessionArg, opts: o } = resolveSessionArg(sessionOrOpts, opts);
  const ctx = prepareContext(o, deps);
  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);
  const action = String(o.action || 'list').trim().toLowerCase();
  const cliOpts = {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
  };

  if (action === 'show') {
    const idx = parsePositiveInt(o.index, 0);
    if (!idx) {
      throw new BrowserError('bad-arg', 'Usage: fstack browser network show <index> [-s session]');
    }
    const [detailRes, reqBodyRes, respBodyRes] = await Promise.all([
      runPlaywrightCli(['request', String(idx)], cliOpts, deps),
      runPlaywrightCli(['request-body', String(idx)], cliOpts, deps).catch(() => null),
      runPlaywrightCli(['response-body', String(idx)], cliOpts, deps).catch(() => null),
    ]);
    const details = unwrapTextPayload(detailRes.json ?? detailRes.stdout).trim();
    const requestBody = reqBodyRes ? unwrapTextPayload(reqBodyRes.json ?? reqBodyRes.stdout).trim() : '';
    const responseBody = respBodyRes ? unwrapTextPayload(respBodyRes.json ?? respBodyRes.stdout).trim() : '';
    return attachInspect({
      session,
      action: 'show',
      index: idx,
      details,
      requestBody: requestBody || null,
      responseBody: responseBody || null,
      elapsedMs: Date.now() - startedAt,
    }, (self) => {
      const lines = [self.details || `Request #${self.index}`];
      if (self.requestBody) lines.push(`Request Body:\n${self.requestBody}`);
      if (self.responseBody) lines.push(`Response Body:\n${self.responseBody}`);
      return lines.join('\n\n');
    });
  }

  if (action === 'mock') {
    const pattern = String(o.pattern || '').trim();
    if (!pattern) {
      throw new BrowserError('bad-arg', 'Usage: fstack browser network mock <pattern> [-s session] [--status N] [--body text]');
    }
    const args = ['route', pattern];
    if (o.resourceType) args.push(`--resource-type=${o.resourceType}`);
    if (o.abort !== undefined && o.abort !== false) {
      args.push(typeof o.abort === 'string' && o.abort !== 'true' ? `--abort=${o.abort}` : '--abort');
    }
    if (o.status !== undefined && o.status !== '') args.push(`--status=${o.status}`);
    if (o.body !== undefined) {
      const bodyStr = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      args.push(`--body=${bodyStr}`);
    }
    if (o.bodyFile) args.push(`--body-file=${o.bodyFile}`);
    if (o.contentType) args.push(`--content-type=${o.contentType}`);
    const headers = Array.isArray(o.headers) ? o.headers : (o.header ? [o.header] : []);
    for (const h of headers) args.push(`--header=${h}`);
    if (o.removeHeader) args.push(`--remove-header=${o.removeHeader}`);
    if (o.allowOrigin) args.push(`--allow-origin=${o.allowOrigin}`);
    if (o.upstream) args.push(`--upstream=${o.upstream}`);

    const res = await runPlaywrightCli(args, cliOpts, deps);
    return {
      session,
      action: 'mock',
      pattern,
      result: unwrapTextPayload(res.json ?? res.stdout).trim(),
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (action === 'mocks') {
    const res = await runPlaywrightCli(['route-list'], cliOpts, deps);
    return {
      session,
      action: 'mocks',
      result: unwrapTextPayload(res.json ?? res.stdout).trim(),
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (action === 'unmock') {
    const pattern = typeof o.pattern === 'string' ? o.pattern.trim() : '';
    const args = ['unroute', ...(pattern ? [pattern] : [])];
    const res = await runPlaywrightCli(args, cliOpts, deps);
    return {
      session,
      action: 'unmock',
      pattern: pattern || null,
      result: unwrapTextPayload(res.json ?? res.stdout).trim(),
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (action !== 'list') {
    throw new BrowserError('bad-arg', `Unknown network action "${action}"; expected list|show|mock|mocks|unmock`);
  }

  const args = ['requests'];
  if (o.static) args.push('--static');
  if (o.all) args.push('--all');
  if (o.filter) args.push(`--filter=${o.filter}`);
  if (o.clear) args.push('--clear');

  const res = await runPlaywrightCli(args, cliOpts, deps);
  if (o.clear) {
    const pwEnv = buildPlaywrightEnv(ctx.browserConfig, session, { homeDir: ctx.homeDir, env: ctx.env });
    clearCheckBaseline(pwEnv.PLAYWRIGHT_MCP_OUTPUT_DIR);
  }
  const raw = unwrapTextPayload(res.json ?? res.stdout).trim();
  const parsed = parseRequestsList(res.json ?? res.stdout, {
    limit: parsePositiveInt(o.limit, 200),
    failedOnly: Boolean(o.failed),
  });

  return attachInspect({
    session,
    action: 'list',
    count: parsed.length,
    failedCount: parsed.filter((r) => r.failed).length,
    requests: parsed,
    raw,
    elapsedMs: Date.now() - startedAt,
  }, (self) => {
    if (self.requests.length === 0) return self.raw || `(no requests in session "${self.session}")`;
    return self.requests
      .map((r) => `${r.index !== undefined ? `${r.index}. ` : ''}[${r.method}] ${r.url} => [${r.status ?? 'FAILED'}]${r.statusText ? ` ${r.statusText}` : ''}`)
      .join('\n');
  });
}

/**
 * Pass through an arbitrary playwright-cli subcommand with isolated env and URL guards.
 */
export async function browserCmd(sessionOrOpts, subcommandOrArgs, argsOrOpts = {}, maybeOpts = {}, deps = {}) {
  const startedAt = Date.now();
  let sessionArg;
  let cmdArgs;
  let o = {};
  let d = deps;

  if (sessionOrOpts && typeof sessionOrOpts === 'object' && !Array.isArray(sessionOrOpts)) {
    o = { ...sessionOrOpts };
    cmdArgs = Array.isArray(o.args) ? [...o.args] : [o.subcommand, ...(o.cmdArgs || [])].filter(Boolean);
    d = (typeof subcommandOrArgs === 'object' && subcommandOrArgs) ? subcommandOrArgs : d;
  } else if (Array.isArray(subcommandOrArgs)) {
    sessionArg = sessionOrOpts;
    cmdArgs = [...subcommandOrArgs];
    o = argsOrOpts || {};
    d = (typeof maybeOpts === 'object' && maybeOpts && Object.keys(d).length === 0) ? maybeOpts : d;
  } else {
    sessionArg = sessionOrOpts;
    const extra = Array.isArray(argsOrOpts) ? argsOrOpts : [];
    cmdArgs = [subcommandOrArgs, ...extra].filter((v) => v !== undefined && v !== null);
    o = Array.isArray(argsOrOpts) ? (maybeOpts || {}) : (argsOrOpts || {});
  }

  const ctx = prepareContext(o, d);
  if (cmdArgs.length === 0) {
    throw new BrowserError('bad-arg', 'Usage: fstack browser cmd [-s session] <subcommand> [args...]');
  }
  const sub = String(cmdArgs[0]);
  if ((sub === 'open' || sub === 'goto') && cmdArgs[1] && !String(cmdArgs[1]).startsWith('-')) {
    assertBrowserUrl(String(cmdArgs[1]), { allowLocal: ctx.browserConfig.allow_local });
  }

  const wantsHelp = cmdArgs.includes('--help') || cmdArgs.includes('-h');
  const session = sanitizeSession(sessionArg ?? o.session ?? ctx.browserConfig.default_session);
  const res = await runPlaywrightCli(cmdArgs, {
    session,
    browserConfig: ctx.browserConfig,
    timeoutMs: o.timeoutMs,
    env: ctx.env,
    ...(wantsHelp ? { json: false } : {}),
  }, d);

  const out = {
    session,
    command: sub,
    result: res.json ?? res.stdout.trim(),
    elapsedMs: Date.now() - startedAt,
  };
  if (sub === 'requests' && !wantsHelp) {
    out.requests = parseRequestsList(res.json ?? res.stdout, { limit: 500 });
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*                               CLI Dispatcher                               */
/* -------------------------------------------------------------------------- */

function takeFlagValue(argv, index, flagName) {
  const val = argv[index + 1];
  if (val === undefined) throw new BrowserError('bad-arg', `Missing value for ${flagName}`);
  return val;
}

function parseSessionFlag(arg, argv, index) {
  if (arg === '-s' || arg === '--session') {
    return { value: takeFlagValue(argv, index, arg), step: 1 };
  }
  if (arg.startsWith('-s=')) return { value: arg.slice(3), step: 0 };
  if (arg.startsWith('--session=')) return { value: arg.slice(10), step: 0 };
  return null;
}

function parseValueFlag(arg, argv, index, names) {
  for (const name of names) {
    if (arg === name) return { value: takeFlagValue(argv, index, name), step: 1 };
    if (arg.startsWith(`${name}=`)) return { value: arg.slice(name.length + 1), step: 0 };
  }
  return null;
}

function parseCommonFlags(argv, spec) {
  const opts = { json: false };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const sess = parseSessionFlag(a, argv, i);
    if (sess) {
      opts.session = sess.value;
      i += sess.step;
      continue;
    }
    if (a === '--json') { opts.json = true; continue; }
    if (spec.booleans?.includes(a)) {
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      opts[key] = true;
      continue;
    }
    let matchedOptional = false;
    for (const flag of (spec.optionalValues || [])) {
      if (a === flag || a.startsWith(`${flag}=`)) {
        const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        opts[key] = a === flag ? true : a.slice(flag.length + 1);
        matchedOptional = true;
        break;
      }
    }
    if (matchedOptional) continue;
    let matchedMulti = false;
    for (const [key, flagNames] of Object.entries(spec.multiValues || {})) {
      const parsed = parseValueFlag(a, argv, i, flagNames);
      if (parsed) {
        if (!Array.isArray(opts[key])) opts[key] = [];
        opts[key].push(parsed.value);
        i += parsed.step;
        matchedMulti = true;
        break;
      }
    }
    if (matchedMulti) continue;
    let matchedValue = false;
    for (const [key, flagNames] of Object.entries(spec.values || {})) {
      const parsed = parseValueFlag(a, argv, i, flagNames);
      if (parsed) {
        opts[key] = parsed.value;
        i += parsed.step;
        matchedValue = true;
        break;
      }
    }
    if (matchedValue) continue;
    if (a !== '-' && a.startsWith('-')) {
      throw new BrowserError('bad-arg', `Unknown flag: ${a}`);
    }
    positionals.push(a);
  }
  return { opts, positionals };
}

function parseCmdArgs(argv) {
  const opts = { json: false };
  const rest = [];
  let seenCommand = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!seenCommand) {
      const sess = parseSessionFlag(a, argv, i);
      if (sess) { opts.session = sess.value; i += sess.step; continue; }
      if (a === '--json') { opts.json = true; continue; }
      const t = parseValueFlag(a, argv, i, ['--timeout']);
      if (t) { opts.timeoutMs = Number(t.value); i += t.step; continue; }
      if (a.startsWith('-')) throw new BrowserError('bad-arg', `Unknown flag before subcommand: ${a}`);
      seenCommand = true;
    }
    rest.push(a);
  }
  if (rest.length === 0) {
    throw new BrowserError('bad-arg', 'Usage: fstack browser cmd [-s session] <subcommand> [args...]');
  }
  return { opts, args: rest };
}

async function readStdinText(stdinStream = process.stdin) {
  if (typeof stdinStream === 'string') return stdinStream;
  const chunks = [];
  for await (const chunk of stdinStream) chunks.push(chunk);
  return Buffer.concat(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(String(c))))).toString('utf8');
}

const HELP_TEXT = [
  'Usage:',
  '  fstack browser inspect <url> [-s session] [--wait selector] [--wait-text text] [--depth N] [--all] [--max-lines N] [--timeout ms] [--json]',
  '  fstack browser run [-s session] [<code|->] [--file path] [--snapshot] [--check] [--interactive] [--all] [--max-lines N] [--timeout ms] [--json]',
  '  fstack browser open <url> [-s session] [--headed] [--browser chromium|chrome|firefox|webkit|msedge] [--persistent] [--extension] [--json]',
  '  fstack browser snapshot [-s session] [target] [--depth N] [--all] [--find text] [--max-lines N] [--json]',
  '  fstack browser screenshot [-s session] [target] [--filename path] [--full-page] [--json]',
  '  fstack browser network [list|show <idx>|mock <pattern>|mocks|unmock [pattern]] [-s session] [--filter regex] [--failed] [--static] [--clear] [--json]',
  '  fstack browser close [-s session | --all] [--json]',
  '  fstack browser sessions [--all] [--json]',
  '  fstack browser cmd [-s session] <subcommand> [args...] [--json]  (forwards --help to playwright-cli)',
].join('\n');

function printJson(res) {
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
}

function renderInspectText(res) {
  const out = [];
  out.push(`${res.url || '(current page)'} · ${res.title || '(no title)'} [${res.readyState || 'unknown'}] (${res.session}, ${res.elapsedMs}ms)`);
  if (res.textPreview) out.push(`Text: ${res.textPreview}`);
  if (res.snapshot) {
    out.push(`Snapshot (${res.snapshotLines}/${res.snapshotTotalLines} lines${res.snapshotTruncated ? ', truncated' : ''}):`);
    out.push(res.snapshot);
  }
  if (res.snapshotTruncated && res.snapshotFile) {
    out.push(`Full snapshot: ${res.snapshotFile}`);
  }
  out.push(...formatCheckLines(res));
  process.stdout.write(`${out.join('\n')}\n`);
}

/**
 * CLI entrypoint for `fstack browser <action>`.
 */
export async function runBrowserCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }

  const rest = argv.slice(1);
  if (sub !== 'cmd' && (rest.includes('-h') || rest.includes('--help'))) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }
  if (sub === 'cmd' && (rest.length === 0 || rest[0] === '-h' || rest[0] === '--help')) {
    process.stdout.write(`${HELP_TEXT}\n`);
    return 0;
  }

  try {
    if (sub === 'inspect') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--all', '--headed'],
        values: {
          waitSelector: ['--wait'],
          waitText: ['--wait-text'],
          depth: ['--depth'],
          maxLines: ['--max-lines'],
          maxChars: ['--max-chars'],
          timeoutMs: ['--timeout'],
          browser: ['--browser'],
        },
      });
      const url = positionals[0];
      const res = await browserInspect(url, opts, deps);
      if (opts.json) printJson(res);
      else renderInspectText(res);
      return 0;
    }

    if (sub === 'run') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--snapshot', '--check', '--interactive', '--all'],
        values: {
          file: ['--file'],
          depth: ['--depth'],
          maxLines: ['--max-lines'],
          maxChars: ['--max-chars'],
          timeoutMs: ['--timeout'],
        },
      });
      let code = positionals.join(' ');
      if (code === '-' && !opts.file) {
        code = deps.readStdin ? await deps.readStdin() : await readStdinText(deps.stdin);
      }
      const res = await browserRun(opts.session, code, opts, deps);
      if (opts.json) {
        printJson(res);
      } else {
        const formatted = typeof res.result === 'string'
          ? res.result
          : JSON.stringify(res.result, null, 2);
        process.stdout.write(`${formatted ?? 'undefined'}\n`);
        for (const line of formatCheckLines(res, { deltaAware: true })) {
          process.stdout.write(`${line}\n`);
        }
        if (res.snapshot) {
          const snapHead = (res.snapshotLines !== undefined && res.snapshotTotalLines !== undefined)
            ? `Snapshot (${res.snapshotLines}/${res.snapshotTotalLines} lines${res.snapshotTruncated ? ', truncated' : ''}):`
            : 'Snapshot:';
          process.stdout.write(`${snapHead}\n${res.snapshot}\n`);
          if (res.snapshotTruncated && res.snapshotFile) {
            process.stdout.write(`Full snapshot: ${res.snapshotFile}\n`);
          }
        }
      }
      return 0;
    }

    if (sub === 'open') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--headed', '--persistent', '--extension', '--mobile', '--all'],
        values: {
          browser: ['--browser'],
          device: ['--device'],
          profile: ['--profile'],
          timeoutMs: ['--timeout'],
        },
      });
      const res = await browserOpen(positionals[0] || '', opts, deps);
      if (opts.json) {
        printJson(res);
      } else {
        process.stdout.write(`Opened ${res.url} in session "${res.session}"${res.pid ? ` (pid ${res.pid})` : ''} (${res.elapsedMs}ms)\n`);
        if (res.snapshot) process.stdout.write(`${res.snapshot}\n`);
        if (res.snapshotTruncated && res.snapshotFile) process.stdout.write(`Full snapshot: ${res.snapshotFile}\n`);
      }
      return 0;
    }

    if (sub === 'snapshot') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--all'],
        values: {
          depth: ['--depth'],
          find: ['--find'],
          maxLines: ['--max-lines'],
          maxChars: ['--max-chars'],
          timeoutMs: ['--timeout'],
        },
      });
      if (positionals[0]) opts.target = positionals[0];
      const res = await browserSnapshot(opts.session, opts, deps);
      if (opts.json) {
        printJson(res);
      } else {
        if (res.snapshot) process.stdout.write(`${res.snapshot}\n`);
        if (res.snapshotFile) {
          process.stdout.write(`(${res.lines}/${res.totalLines} lines${res.truncated ? ', truncated' : ''}; file: ${res.snapshotFile})\n`);
        }
      }
      return 0;
    }

    if (sub === 'screenshot') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--full-page'],
        values: {
          filename: ['--filename'],
          timeoutMs: ['--timeout'],
        },
      });
      if (positionals[0]) opts.target = positionals[0];
      if (opts.fullPage) opts.fullPage = true;
      const res = await browserScreenshot(opts.session, opts, deps);
      if (opts.json) printJson(res);
      else process.stdout.write(`Saved screenshot: ${res.file} (${res.elapsedMs}ms)\n`);
      return 0;
    }

    if (sub === 'close') {
      const { opts } = parseCommonFlags(rest, {
        booleans: ['--all'],
        values: { timeoutMs: ['--timeout'] },
      });
      const res = await browserClose(opts.session, opts, deps);
      if (opts.json) printJson(res);
      else if (res.all) process.stdout.write(`Closed sessions: ${res.closed.join(', ') || '(none)'}\n`);
      else process.stdout.write(`Session "${res.session}": ${res.status}\n`);
      return 0;
    }

    if (sub === 'sessions') {
      const { opts } = parseCommonFlags(rest, {
        booleans: ['--all'],
        values: { timeoutMs: ['--timeout'] },
      });
      const res = await browserSessions(opts, deps);
      if (opts.json) {
        printJson(res);
      } else if (res.browsers.length === 0) {
        process.stdout.write('(no browser sessions)\n');
      } else {
        for (const b of res.browsers) {
          process.stdout.write(`- ${b.name} (${b.status}, ${b.browserType || 'browser'}${b.headed ? ', headed' : ''})\n`);
        }
      }
      return 0;
    }

    if (sub === 'network') {
      const { opts, positionals } = parseCommonFlags(rest, {
        booleans: ['--static', '--all', '--failed', '--clear'],
        optionalValues: ['--abort'],
        values: {
          filter: ['--filter'],
          limit: ['--limit'],
          status: ['--status'],
          body: ['--body'],
          bodyFile: ['--body-file'],
          contentType: ['--content-type'],
          removeHeader: ['--remove-header'],
          allowOrigin: ['--allow-origin'],
          resourceType: ['--resource-type'],
          upstream: ['--upstream'],
          timeoutMs: ['--timeout'],
        },
        multiValues: {
          headers: ['--header'],
        },
      });
      const first = positionals[0];
      if (!first || first === 'list') {
        opts.action = 'list';
      } else if (first === 'show') {
        opts.action = 'show';
        opts.index = positionals[1];
      } else if (first === 'mock') {
        opts.action = 'mock';
        opts.pattern = positionals[1];
      } else if (first === 'mocks') {
        opts.action = 'mocks';
      } else if (first === 'unmock') {
        opts.action = 'unmock';
        opts.pattern = positionals[1];
      } else if (/^\d+$/.test(first)) {
        opts.action = 'show';
        opts.index = first;
      } else {
        throw new BrowserError('bad-arg', `Unknown network subcommand "${first}"; expected list|show|mock|mocks|unmock`);
      }

      const res = await browserNetwork(opts.session, opts, deps);
      if (opts.json) {
        printJson(res);
      } else if (res.action === 'list') {
        process.stdout.write(`${util.inspect(res)}\n`);
      } else if (res.action === 'show') {
        process.stdout.write(`${util.inspect(res)}\n`);
      } else {
        process.stdout.write(`${res.result}\n`);
      }
      return 0;
    }

    if (sub === 'cmd') {
      const { opts, args } = parseCmdArgs(rest);
      const res = await browserCmd(opts.session, args, opts, deps);
      if (opts.json) {
        printJson(res);
      } else {
        const formatted = typeof res.result === 'string' ? res.result : JSON.stringify(res.result, null, 2);
        process.stdout.write(`${formatted}\n`);
      }
      return 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runBrowserCli();
}
