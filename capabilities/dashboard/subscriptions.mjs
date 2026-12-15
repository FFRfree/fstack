/**
 * Upstream subscription & quota fetcher for fstack dashboard.
 * Supports OpenCode Zen Go (ocg), CommandCode (ccg), and display-only
 * Google AI / Antigravity (`agy usage --json`) without proxying traffic.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome, formatTimestamp } from '../core/env.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 8000;
const AGY_TIMEOUT_MS = 12_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const FIVE_HOUR_MS = 5 * 3600_000;
const WEEK_MS = 7 * 86_400_000;
const MONTH_MS = 30 * 86_400_000;
const EXPIRING_SOON_MS = 3 * 86_400_000;
const BROWSER_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const INACTIVE_STATUSES = new Set([
  'canceled',
  'cancelled',
  'expired',
  'incomplete_expired',
  'unpaid',
  'inactive',
  'disabled',
]);

function asObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function asNum(v) {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseTsMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? v : v * 1000;
  }
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v);
    if (Number.isFinite(num)) return num > 1e12 ? num : num * 1000;
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function clampPct(v) {
  if (v === null) return null;
  return Math.max(0, Math.min(100, v));
}

function computeTimePct(startMs, endMs, durationMs, now) {
  if (startMs !== null && endMs !== null && endMs > startMs) {
    return clampPct(((now - startMs) / (endMs - startMs)) * 100);
  }
  if (endMs !== null && durationMs > 0) {
    return clampPct((1 - (endMs - now) / durationMs) * 100);
  }
  return null;
}

function extractErrorMessage(text, status) {
  const raw = String(text || '').trim();
  if (!raw) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(raw);
    const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 180);
  } catch {
    // non-JSON response body
  }
  return raw.replace(/\s+/g, ' ').slice(0, 180);
}

function isUnrenewedHttpStatus(status, message = '') {
  if (status === 401 || status === 402 || status === 403 || status === 404) return true;
  return /\b(expired|inactive|cancel(?:ed|led)?|unpaid|no active subscription|subscription)\b/i.test(message);
}

async function fetchJsonWithStatus(fetchImpl, url, headers, timeoutMs) {
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      json,
      error: extractErrorMessage(text, res.status),
    };
  }
  return { ok: true, status: res.status, json, error: null };
}

function buildWindow({ label, used, cap, unit, resetAtMs, startMs, durationMs, now, status = null, exceeded = false }) {
  const pct = used !== null && cap !== null && cap > 0 ? clampPct((used / cap) * 100) : null;
  return {
    label,
    used,
    cap,
    unit,
    percent: pct,
    timePercent: computeTimePct(startMs, resetAtMs, durationMs, now),
    resetAt: resetAtMs,
    status,
    exceeded: Boolean(exceeded || (pct !== null && pct >= 100)),
  };
}

function formatPeriodMeta(periodEndMs, now, timeZone) {
  if (periodEndMs === null) return { periodEnd: null, periodEndFormatted: null, remainingMs: null };
  return {
    periodEnd: periodEndMs,
    periodEndFormatted: formatTimestamp(periodEndMs, { timeZone, withYear: true }),
    remainingMs: periodEndMs - now,
  };
}

export function parseOpenCodeSubscription(backend, result, { now = Date.now(), timeZone } = {}) {
  const base = {
    name: backend.name,
    family: backend.family || 'ocg',
    familyLabel: 'OpenCode Go',
    plan: 'Go',
    enabled: backend.enabled !== false,
    autoRenew: null,
    fetchedAt: now,
  };

  if (!result.ok) {
    const expired = isUnrenewedHttpStatus(result.status, result.error);
    return {
      ...base,
      routed: true,
      note: null,
      state: expired ? 'expired' : 'error',
      stateLabel: expired ? '未续费 / 已失效' : '查询失败',
      error: `HTTP ${result.status}: ${result.error}`,
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const usage = asObj(asObj(result.json).usage);
  const rolling = asObj(usage.rolling);
  const weekly = asObj(usage.weekly);
  const monthly = asObj(usage.monthly);

  const rollingPct = asNum(rolling.percent);
  const weeklyPct = asNum(weekly.percent);
  const monthlyPct = asNum(monthly.percent);

  const rollingReset = parseTsMs(rolling.resetsAt);
  const weeklyReset = parseTsMs(weekly.resetsAt);
  const monthlyReset = parseTsMs(monthly.resetsAt);

  const statuses = [rolling.status, weekly.status, monthly.status]
    .filter((s) => typeof s === 'string')
    .map((s) => s.toLowerCase());
  const statusInactive = statuses.some((s) => INACTIVE_STATUSES.has(s));
  const missingData = rollingPct === null && weeklyPct === null && monthlyPct === null;
  const pastPeriod = monthlyReset !== null && monthlyReset <= now;

  let state = 'active';
  let stateLabel = '正常';
  let error = null;

  if (statusInactive || missingData || pastPeriod) {
    state = 'expired';
    stateLabel = '已过期 / 未续费';
    if (missingData) error = '上游未返回有效订阅额度';
    else if (statusInactive) error = `订阅状态异常: ${statuses.join(', ')}`;
  } else if (monthlyReset !== null && monthlyReset - now <= EXPIRING_SOON_MS) {
    state = 'expiring';
    stateLabel = '即将到期';
  }

  const windows = [
    buildWindow({
      label: '5 小时',
      used: rollingPct,
      cap: 100,
      unit: '%',
      resetAtMs: rollingReset,
      startMs: null,
      durationMs: FIVE_HOUR_MS,
      now,
      status: rolling.status || null,
    }),
    buildWindow({
      label: '每周',
      used: weeklyPct,
      cap: 100,
      unit: '%',
      resetAtMs: weeklyReset,
      startMs: null,
      durationMs: WEEK_MS,
      now,
      status: weekly.status || null,
    }),
    buildWindow({
      label: '每月',
      used: monthlyPct,
      cap: 100,
      unit: '%',
      resetAtMs: monthlyReset,
      startMs: null,
      durationMs: MONTH_MS,
      now,
      status: monthly.status || null,
    }),
  ];

  return {
    ...base,
    routed: true,
    note: null,
    state,
    stateLabel,
    error,
    windows,
    monthlyRemaining: null,
    ...formatPeriodMeta(monthlyReset, now, timeZone),
  };
}

export function parseCommandCodeSubscription(backend, results, { now = Date.now(), timeZone } = {}) {
  const { subRes, creditsRes, usageRes } = results;
  const base = {
    name: backend.name,
    family: backend.family || 'ccg',
    familyLabel: 'CommandCode',
    plan: null,
    enabled: backend.enabled !== false,
    autoRenew: null,
    fetchedAt: now,
  };

  // All 3 failed with auth/payment/not-found -> definitively unrenewed or invalid
  const allFailed = !subRes.ok && !creditsRes.ok && !usageRes.ok;
  if (allFailed) {
    const expired = [subRes, creditsRes, usageRes].some((r) => isUnrenewedHttpStatus(r.status, r.error));
    return {
      ...base,
      routed: true,
      note: null,
      state: expired ? 'expired' : 'error',
      stateLabel: expired ? '未续费 / 已失效' : '查询失败',
      error: `HTTP ${subRes.status}: ${subRes.error}`,
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const subRaw = subRes.ok ? asObj(subRes.json) : {};
  const subData = subRaw.data === null ? null : asObj(subRaw.data ?? subRaw);
  const creditsRaw = creditsRes.ok ? asObj(creditsRes.json) : {};
  const credits = asObj(creditsRaw.credits ?? creditsRaw);
  const winLimits = asObj(creditsRaw.windowLimits ?? credits.windows ?? creditsRaw);
  const usage = usageRes.ok ? asObj(usageRes.json) : {};

  const subStatus = subData && typeof subData.status === 'string' ? subData.status.toLowerCase() : null;
  const planId = subData && typeof subData.planId === 'string' ? subData.planId : null;
  const periodStartMs = subData ? parseTsMs(subData.currentPeriodStart ?? subData.periodStart ?? subData.startAt) : null;
  const periodEndMs = subData ? parseTsMs(subData.currentPeriodEnd ?? subData.periodEnd ?? subData.endAt) : null;
  const endedAtMs = subData ? parseTsMs(subData.endedAt) : null;
  const cancelAtMs = subData ? parseTsMs(subData.cancelAt) : null;
  const cancelAtPeriodEnd = subData ? subData.cancelAtPeriodEnd === true : false;
  const autoRenew = subData && typeof subData.cancelAtPeriodEnd === 'boolean' ? !subData.cancelAtPeriodEnd : null;

  const monthlyRemaining = asNum(credits.monthlyCredits ?? credits.monthlyRemaining);
  const spent = asNum(usage.totalCost ?? usage.total_cost);
  const monthlyCap =
    monthlyRemaining !== null && spent !== null
      ? monthlyRemaining + spent
      : asNum(credits.monthlyCap);

  const fiveRaw = asObj(winLimits.fiveHour);
  const weekRaw = asObj(winLimits.weekly);

  const subMissing =
    (subRes.ok && subData === null) ||
    (!subRes.ok && isUnrenewedHttpStatus(subRes.status, subRes.error));
  const subInactive = subStatus !== null && INACTIVE_STATUSES.has(subStatus);
  const pastPeriod = (periodEndMs !== null && periodEndMs <= now) || (endedAtMs !== null && endedAtMs <= now);

  let state = 'active';
  let stateLabel = '正常';
  let error = null;

  if (subMissing || subInactive || pastPeriod) {
    state = 'expired';
    stateLabel = '已过期 / 未续费';
    if (!subRes.ok) error = `HTTP ${subRes.status}: ${subRes.error}`;
    else if (subMissing) error = '无有效订阅记录';
    else if (subInactive) error = `订阅状态: ${subStatus}`;
  } else if (subStatus === 'past_due' || subStatus === 'paused') {
    state = 'past_due';
    stateLabel = subStatus === 'past_due' ? '待扣费 / 逾期' : '已暂停';
  } else if (cancelAtPeriodEnd || cancelAtMs !== null) {
    state = 'canceling';
    stateLabel = '已取消续费';
  } else if (periodEndMs !== null && periodEndMs - now <= EXPIRING_SOON_MS) {
    state = 'expiring';
    stateLabel = '即将到期';
  } else if (!subRes.ok) {
    state = 'degraded';
    stateLabel = '部分信息缺失';
    error = `订阅接口 HTTP ${subRes.status}`;
  }

  const windows = [
    buildWindow({
      label: '5 小时',
      used: asNum(fiveRaw.used ?? fiveRaw.usedAmount),
      cap: asNum(fiveRaw.cap ?? fiveRaw.limit),
      unit: '$',
      resetAtMs: parseTsMs(fiveRaw.resetAt ?? fiveRaw.resetsAt),
      startMs: null,
      durationMs: FIVE_HOUR_MS,
      now,
      exceeded: fiveRaw.exceeded === true,
    }),
    buildWindow({
      label: '每周',
      used: asNum(weekRaw.used ?? weekRaw.usedAmount),
      cap: asNum(weekRaw.cap ?? weekRaw.limit),
      unit: '$',
      resetAtMs: parseTsMs(weekRaw.resetAt ?? weekRaw.resetsAt),
      startMs: null,
      durationMs: WEEK_MS,
      now,
      exceeded: weekRaw.exceeded === true,
    }),
    buildWindow({
      label: '每月',
      used: spent,
      cap: monthlyCap,
      unit: '$',
      resetAtMs: periodEndMs,
      startMs: periodStartMs,
      durationMs: MONTH_MS,
      now,
    }),
  ];

  return {
    ...base,
    routed: true,
    note: null,
    plan: planId,
    autoRenew,
    subStatus,
    state,
    stateLabel,
    error,
    windows,
    monthlyRemaining,
    ...formatPeriodMeta(periodEndMs, now, timeZone),
  };
}

function shortGroupLabel(name = '') {
  const lower = String(name).toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') || lower.includes('gpt')) return 'Claude/GPT';
  return name || 'Quota';
}

function resolveAgyBinary(command, env) {
  const configured = String(command || 'agy').trim() || 'agy';
  const expanded = expandHome(configured, env);
  if (expanded.includes(path.sep)) return expanded;
  const fallback = expandHome('~/.local/bin/agy', env);
  if (fs.existsSync(fallback)) return fallback;
  return expanded;
}

async function defaultRunAgyUsage(command, env, timeoutMs = AGY_TIMEOUT_MS) {
  const home = (env?.HOME && env.HOME.trim()) || os.homedir() || '/root';
  const childEnv = { ...env, HOME: home };
  const bin = resolveAgyBinary(command, childEnv);
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['usage', '--json'], {
      env: childEnv,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    });
    const text = String(stdout || '').trim();
    const idx = text.indexOf('{');
    const json = idx >= 0 ? JSON.parse(text.slice(idx)) : null;
    if (!json) {
      return { ok: false, json: null, error: String(stderr || 'empty agy output').trim() || 'empty output' };
    }
    return { ok: true, json, error: null };
  } catch (err) {
    const msg = String(err?.stderr || err?.stdout || err?.message || err).replace(/\s+/g, ' ').trim();
    return { ok: false, json: null, error: msg.slice(0, 200) };
  }
}

export function parseAntigravitySubscription(cfg = {}, result = {}, { now = Date.now(), timeZone } = {}) {
  const name = cfg.name || 'google-ai';
  const base = {
    name,
    family: 'google_ai',
    familyLabel: 'Google AI (Antigravity)',
    plan: null,
    enabled: cfg.enabled !== false,
    routed: false,
    autoRenew: null,
    note: '仅调用本地 agy CLI 展示用量，不经过 CPR 反代',
    fetchedAt: now,
  };

  if (!result.ok || (result.json && result.json.status && String(result.json.status).toUpperCase() !== 'SUCCESS')) {
    const msg = result.error || result.json?.response || `status=${result.json?.status || 'unknown'}`;
    const lower = String(msg).toLowerCase();
    const unauth = /\b(not logged in|login|logged out|unauthenticated|unauthorized|401)\b/i.test(lower);
    const expired = /\b(expired|subscription|ineligible|forbidden|403|quota.*unavailable|no access)\b/i.test(lower);
    return {
      ...base,
      state: unauth || expired ? 'expired' : 'error',
      stateLabel: unauth ? '未登录 / 已登出' : expired ? '未续费 / 无权限' : '查询失败',
      error: String(msg).slice(0, 180),
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const groups = Array.isArray(result.json?.command?.data?.groups) ? result.json.command.data.groups : [];
  if (groups.length === 0) {
    return {
      ...base,
      state: 'expired',
      stateLabel: '无可用额度',
      error: 'agy usage 未返回任何配额分组',
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const windows = [];
  for (const group of groups) {
    const gLabel = shortGroupLabel(group?.name);
    const buckets = Array.isArray(group?.buckets) ? [...group.buckets] : [];
    const rank = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);
    buckets.sort((a, b) => rank(a?.window) - rank(b?.window));
    for (const b of buckets) {
      const rem = asNum(b?.remaining_fraction);
      const usedPct = rem !== null ? clampPct((1 - rem) * 100) : null;
      const winType = String(b?.window || '').toLowerCase();
      const is5h = winType === '5h';
      const isWeekly = winType === 'weekly';
      const durationMs = is5h ? FIVE_HOUR_MS : isWeekly ? WEEK_MS : 0;
      const winLabel = `${gLabel} · ${is5h ? '5 小时' : isWeekly ? '每周' : (b?.name || winType || '配额')}`;
      windows.push(buildWindow({
        label: winLabel,
        used: usedPct,
        cap: 100,
        unit: '%',
        resetAtMs: parseTsMs(b?.reset_time),
        startMs: null,
        durationMs,
        now,
        exceeded: usedPct !== null && usedPct >= 100,
      }));
    }
  }

  const allExhausted = windows.length > 0 && windows.every((w) => w.exceeded);
  return {
    ...base,
    state: allExhausted ? 'degraded' : 'active',
    stateLabel: allExhausted ? '配额已用尽' : '正常',
    error: null,
    windows,
    monthlyRemaining: null,
    ...formatPeriodMeta(null, now, timeZone),
  };
}

async function fetchBackendSubscription(backend, { env, fetchImpl, timeoutMs, now, timeZone }) {
  const family = String(backend.family || '').toLowerCase();
  if (backend.enabled === false) {
    return {
      name: backend.name,
      family: family || 'unknown',
      familyLabel: family === 'ocg' ? 'OpenCode Go' : family === 'ccg' ? 'CommandCode' : (backend.family || 'Backend'),
      plan: null,
      enabled: false,
      autoRenew: null,
      fetchedAt: now,
      state: 'disabled',
      stateLabel: '已停用',
      error: '已在配置中停用 (enabled: false)',
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const apiKey = backend.key_env ? env?.[backend.key_env] : undefined;
  if (backend.key_env && !(typeof apiKey === 'string' && apiKey.trim().length > 0)) {
    return {
      name: backend.name,
      family: family || 'unknown',
      familyLabel: family === 'ocg' ? 'OpenCode Go' : family === 'ccg' ? 'CommandCode' : (backend.family || 'Backend'),
      plan: null,
      enabled: true,
      autoRenew: null,
      fetchedAt: now,
      state: 'missing_key',
      stateLabel: '未配置密钥',
      error: `缺少环境变量 ${backend.key_env}`,
      windows: [],
      monthlyRemaining: null,
      ...formatPeriodMeta(null, now, timeZone),
    };
  }

  const headers = {
    accept: 'application/json',
    'user-agent': BROWSER_UA,
  };
  if (apiKey) headers.authorization = `Bearer ${apiKey.trim()}`;

  if (family === 'ocg') {
    const base = String(backend.base_url || 'https://opencode.ai/zen/go/v1').replace(/\/+$/, '');
    try {
      const res = await fetchJsonWithStatus(fetchImpl, `${base}/usage`, headers, timeoutMs);
      return parseOpenCodeSubscription(backend, res, { now, timeZone });
    } catch (err) {
      return {
        name: backend.name,
        family: 'ocg',
        familyLabel: 'OpenCode Go',
        plan: 'Go',
        enabled: true,
        autoRenew: null,
        fetchedAt: now,
        state: 'error',
        stateLabel: '网络异常',
        error: err?.message || String(err),
        windows: [],
        monthlyRemaining: null,
        ...formatPeriodMeta(null, now, timeZone),
      };
    }
  }

  if (family === 'ccg') {
    let root;
    try {
      const base = backend.usage_base_url || new URL(backend.base_url || 'https://api.commandcode.ai/provider/v1').origin;
      root = `${String(base).replace(/\/+$/, '')}/alpha`;
    } catch {
      root = 'https://api.commandcode.ai/alpha';
    }
    const safeGet = async (url) => {
      try {
        return await fetchJsonWithStatus(fetchImpl, url, headers, timeoutMs);
      } catch (err) {
        return { ok: false, status: 0, json: null, error: err?.message || String(err) };
      }
    };
    const [subRes, creditsRes, usageRes] = await Promise.all([
      safeGet(`${root}/billing/subscriptions`),
      safeGet(`${root}/billing/credits`),
      safeGet(`${root}/usage/summary`),
    ]);
    return parseCommandCodeSubscription(backend, { subRes, creditsRes, usageRes }, { now, timeZone });
  }

  return {
    name: backend.name,
    family: family || 'unknown',
    familyLabel: backend.family || 'Custom',
    plan: null,
    enabled: true,
    autoRenew: null,
    fetchedAt: now,
    state: 'unsupported',
    stateLabel: '无额度接口',
    error: null,
    windows: [],
    monthlyRemaining: null,
    ...formatPeriodMeta(null, now, timeZone),
  };
}

function computeConfigKey(backends, googleAi) {
  return JSON.stringify({
    backends: backends.map((b) => [b.name, b.family, b.base_url, b.usage_base_url, b.key_env, b.enabled !== false]),
    googleAi: googleAi ? [Boolean(googleAi.enabled), googleAi.name || 'google-ai', googleAi.command || 'agy'] : null,
  });
}

function loadDiskCache(cachePath, configKey) {
  if (!cachePath) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!raw || raw.configKey !== configKey || !Array.isArray(raw.subscriptions)) return null;
    return {
      fetched_at: Number(raw.fetched_at) || 0,
      timezone: raw.timezone || null,
      subscriptions: raw.subscriptions,
    };
  } catch {
    return null;
  }
}

function saveDiskCache(cachePath, configKey, payload) {
  if (!cachePath || !payload) return;
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ configKey, ...payload }), 'utf8');
    fs.renameSync(tmp, cachePath);
  } catch {
    // Cache persistence is best-effort only
  }
}

/**
 * Create a cached upstream subscription reader (SWR) for dashboard APIs.
 */
export function createSubscriptionFetcher({
  backends = [],
  googleAi = null,
  env = process.env,
  timeZone,
  fetchImpl = fetch,
  runAgyUsage = null,
  now = Date.now,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  cachePath = null,
} = {}) {
  const configKey = computeConfigKey(backends, googleAi);
  let cached = loadDiskCache(cachePath, configKey);
  let inflight = null;

  const isTransient = (entry) => entry && entry.state === 'error';

  async function refresh() {
    const ts = now();
    const tasks = backends.map((b) => fetchBackendSubscription(b, { env, fetchImpl, timeoutMs, now: ts, timeZone }));
    if (googleAi && googleAi.enabled === true) {
      const agyRunner = runAgyUsage ?? ((cmd) => defaultRunAgyUsage(cmd, env, Math.max(timeoutMs, AGY_TIMEOUT_MS)));
      tasks.push(
        Promise.resolve()
          .then(() => agyRunner(googleAi.command || 'agy'))
          .then((res) => parseAntigravitySubscription(googleAi, res, { now: ts, timeZone }))
          .catch((err) => parseAntigravitySubscription(googleAi, { ok: false, error: err?.message || String(err) }, { now: ts, timeZone })),
      );
    }
    const fresh = await Promise.all(tasks);
    const prevByName = new Map((cached?.subscriptions || []).map((s) => [s.name, s]));
    const merged = fresh.map((item) => {
      const prev = prevByName.get(item.name);
      if (isTransient(item) && prev && !isTransient(prev) && prev.state !== 'disabled' && prev.state !== 'missing_key') {
        return {
          ...prev,
          stale: true,
          staleError: item.error,
        };
      }
      return { ...item, stale: false, staleError: null };
    });
    cached = {
      fetched_at: ts,
      timezone: timeZone || null,
      subscriptions: merged,
    };
    saveDiskCache(cachePath, configKey, cached);
    return cached;
  }

  function startRefresh() {
    if (!inflight) {
      inflight = refresh().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  return {
    async get({ force = false, wait = false } = {}) {
      const ts = now();
      if (force) {
        const fresh = await startRefresh();
        return { ...fresh, revalidating: false };
      }
      if (cached) {
        const isFresh = ts - cached.fetched_at < cacheTtlMs;
        if (isFresh) {
          if (wait && inflight) {
            const fresh = await inflight;
            return { ...fresh, revalidating: false };
          }
          return { ...cached, revalidating: Boolean(inflight) };
        }
        const pending = startRefresh();
        if (wait) {
          const fresh = await pending;
          return { ...fresh, revalidating: false };
        }
        pending.catch(() => {});
        return { ...cached, revalidating: true };
      }
      const fresh = await startRefresh();
      return { ...fresh, revalidating: false };
    },
  };
}
