/**
 * Core environment, config, and path resolution for fstack.
 * Keeps machine-specific state anchored under $FSTACK_HOME (default ~/.fstack).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

const DEFAULT_CONFIG = {
  capabilities: {},
  expose_playbooks: [],
  timezone: '',
  env_file: '',
  web: {
    key_env: 'EXA_API_KEY',
    search: { num_results: 5, text_chars: 800, type: 'auto', timeout_ms: 15000 },
    fetch: { text_chars: 8000, live: false, timeout_ms: 20000 },
  },
  bm: {
    command: 'bm',
    config_dir: '',
    default_domain: 'general',
    domains: {},
    folders: {},
  },
  session: {
    db_path: '',
    sync: {
      sources: [],
      interval_minutes: 5,
      dsh_root: '',
      antigravity_root: '',
    },
  },
  cpr: {
    listen: { host: '127.0.0.1', port: 8744 },
    db_path: '',
    identity_header: 'x-session-id',
    upstream_timeout_ms: 120000,
    cooldown_ms: 60000,
    master_key_env: 'CPR_MASTER_KEY',
    tenants: [],
    backends: [],
    models: [],
  },
  dashboard: {
    listen: { host: '127.0.0.1', port: 8745 },
    cpr_db: '',
    sessions_db: '',
    google_ai: { enabled: false, command: 'agy', name: 'google-ai' },
  },
  events: {
    db_path: '',
  },
  jobs: {
    dir: '',
    exclude: [],
    dsh_bin: 'dsh',
    dsh_home: '',
    dsh_env_file: '',
  },
  paseo: {
    command: 'paseo',
    home: '',
    host: '',
    default_provider: '',
    default_mode: '',
    timeout_ms: 600000,
  },
  wecom: {
    hook_url: '',
    secret_file: '',
  },
  browser: {
    command: 'playwright-cli',
    browser: '',
    headed: false,
    allow_local: true,
    idle_timeout_ms: 1800000,
    timeout_ms: 30000,
    default_session: 'default',
    snapshot: { depth: 6, max_lines: 120, max_chars: 6000 },
  },
  px0: {
    local_url: 'http://127.0.0.1:8423',
    public_url: '',
    timeout_ms: 5000,
  },
};

export function userHomeDir(env = process.env) {
  return env.HOME && env.HOME.trim().length > 0 ? env.HOME.trim() : os.homedir();
}

export function expandHome(targetPath, env = process.env) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return targetPath;
  const home = userHomeDir(env);
  if (targetPath === '~') return home;
  if (targetPath.startsWith('~/') || targetPath.startsWith(`~${path.sep}`)) {
    return path.join(home, targetPath.slice(2));
  }
  return targetPath;
}

/**
 * Resolve $FSTACK_HOME, defaulting to ~/.fstack.
 */
export function resolveHome(env = process.env) {
  const raw = typeof env.FSTACK_HOME === 'string' ? env.FSTACK_HOME.trim() : '';
  if (raw.length > 0) return path.resolve(expandHome(raw, env));
  return path.join(userHomeDir(env), '.fstack');
}

function mergePlain(base, override) {
  if (!override || typeof override !== 'object' || Array.isArray(override)) {
    return structuredClone(base);
  }
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && out[key] !== null
      && typeof out[key] === 'object'
      && !Array.isArray(out[key])
    ) {
      out[key] = mergePlain(out[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Load $FSTACK_HOME/config.json, returning safe defaults when missing.
 */
export function loadConfig({ homeDir, env = process.env } = {}) {
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const configPath = path.join(fstackHome, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ...structuredClone(DEFAULT_CONFIG), _meta: { home: fstackHome, configPath, exists: false } };
    }
    throw new Error(`Failed to read config ${configPath}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${configPath}: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid config object in ${configPath}`);
  }
  const merged = mergePlain(DEFAULT_CONFIG, parsed);
  return { ...merged, _meta: { home: fstackHome, configPath, exists: true } };
}

/**
 * Parse a .env file into target without overwriting existing variables.
 */
export function loadDotEnv(filePath, target = process.env) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0;
    throw error;
  }
  let loaded = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    if (!key) continue;
    let value = cleaned.slice(eq + 1).trim();
    if (
      value.length >= 2
      && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (target[key] === undefined) {
      target[key] = value;
      loaded += 1;
    }
  }
  return loaded;
}

/**
 * Load $FSTACK_HOME/.env and optional config.env_file without overwriting real env vars.
 */
export function loadEnv({ homeDir, config, env = process.env } = {}) {
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const resolvedConfig = config ?? loadConfig({ homeDir: fstackHome, env });
  const primaryEnv = path.join(fstackHome, '.env');
  let loaded = loadDotEnv(primaryEnv, env);
  const extra = typeof resolvedConfig.env_file === 'string' ? resolvedConfig.env_file.trim() : '';
  if (extra.length > 0) {
    const extraPath = path.resolve(expandHome(extra, env));
    if (extraPath !== primaryEnv) {
      loaded += loadDotEnv(extraPath, env);
    }
  }
  return { homeDir: fstackHome, config: resolvedConfig, loaded };
}

/**
 * Resolve effective IANA timezone (config.timezone -> FSTACK_TIMEZONE -> TZ -> system local).
 */
export function resolveTimeZone({ config, env = process.env, timeZone } = {}) {
  const candidates = [
    timeZone,
    config?.timezone,
    env?.FSTACK_TIMEZONE,
    env?.TZ,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      try {
        new Intl.DateTimeFormat('en-CA', { timeZone: c.trim() });
        return c.trim();
      } catch {
        // Ignore invalid timezone string and continue fallback chain
      }
    }
  }
  return 'UTC';
}

function tzParts(ts, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
  const m = {};
  for (const p of fmt.formatToParts(new Date(Number(ts || 0)))) m[p.type] = p.value;
  return m;
}

function parseOffsetMs(tzName = '') {
  const match = /([+-])(\d{2}):(\d{2})/.exec(tzName);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3])) * 60_000;
}

/**
 * Format epoch ms in the configured/local timezone with explicit UTC offset.
 */
export function formatTimestamp(ts, { timeZone, withYear = false } = {}) {
  const tz = resolveTimeZone({ timeZone });
  const p = tzParts(ts, tz);
  const offset = (p.timeZoneName || 'GMT+00:00').replace(/^GMT/, '') || '+00:00';
  const base = `${p.month}-${p.day} ${p.hour}:${p.minute}`;
  return `${withYear ? `${p.year}-${base}` : base} ${offset}`;
}

/**
 * Return YYYY-MM-DD for epoch ms in the configured/local timezone.
 */
export function dayInTimeZone(ts, { timeZone } = {}) {
  const tz = resolveTimeZone({ timeZone });
  const p = tzParts(ts, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * Compute epoch ms of midnight (00:00:00.000) for the given timestamp in the configured/local timezone.
 */
export function startOfDayInTimeZone(ts, { timeZone } = {}) {
  const tz = resolveTimeZone({ timeZone });
  const n = Number(ts || 0);
  const p = tzParts(n, tz);
  const msInDay = ((Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second)) * 1000) + (((n % 1000) + 1000) % 1000);
  const approxMidnight = n - msInDay;
  // Adjust for DST transitions occurring between midnight and ts on the same calendar date
  const offsetAtTs = parseOffsetMs(p.timeZoneName);
  const offsetAtMid = parseOffsetMs(tzParts(approxMidnight, tz).timeZoneName);
  return approxMidnight + (offsetAtTs - offsetAtMid);
}

/**
 * Check whether the current module is executed directly as a CLI entrypoint,
 * resolving symlinks on both argv[1] and import.meta.filename.
 */
export function isCliMain(metaFilename, argv1 = process.argv[1]) {
  if (!argv1 || !metaFilename) return false;
  try {
    return fs.realpathSync(path.resolve(argv1)) === fs.realpathSync(path.resolve(metaFilename));
  } catch {
    return path.resolve(argv1) === path.resolve(metaFilename);
  }
}

/**
 * Resolve a path inside the fstack repository root.
 */
export function resolveRepoPath(...segments) {
  return path.join(REPO_ROOT, ...segments);
}

const DURATION_UNITS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * Parse compact duration strings such as 500ms, 30s, 2m, 1h, or 7d into milliseconds.
 */
export function parseDurationMs(expr) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(String(expr || '').trim());
  if (!m) throw new Error(`Invalid duration "${expr}" (expected e.g. 500ms, 30s, 2m, 1h, 7d)`);
  return Math.round(Number(m[1]) * DURATION_UNITS[m[2].toLowerCase()]);
}

/**
 * Check whether a capability is enabled in config.capabilities (supports boolean or nested objects).
 */
export function isCapabilityEnabled(config, dotPath, fallback = false) {
  const caps = config?.capabilities;
  if (!caps || typeof caps !== 'object') return fallback;
  const parts = dotPath.split('.');
  let current = caps;
  for (const part of parts) {
    if (current === undefined || current === null) return fallback;
    if (typeof current === 'boolean') return current;
    if (typeof current !== 'object') return fallback;
    current = current[part];
  }
  if (typeof current === 'boolean') return current;
  if (current && typeof current === 'object') {
    return Object.values(current).some(Boolean);
  }
  return fallback;
}

/**
 * Throw an explicit error when a capability is disabled in config.capabilities (opt-in by default).
 */
export function assertCapabilityEnabled(config, dotPath, fallback = false) {
  if (!isCapabilityEnabled(config, dotPath, fallback)) {
    throw new Error(`Capability "${dotPath}" is disabled in config.json`);
  }
}
