/**
 * Thin wrapper & multi-agent orchestrator over Paseo CLI (`paseo`).
 * Supports CLI (`fstack paseo ...`) and programmatic SDK (deep-path `import { paseoRun, paseoFanOut, ... } from 'fstack/capabilities/paseo/paseo.mjs'`).
 * Zero runtime third-party deps and zero MCP injection required.
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertCapabilityEnabled, expandHome, isCliMain, loadConfig } from '../core/env.mjs';
import { findExecutable } from '../ops/doctor.mjs';

const execFileAsyncDefault = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_LS_LIMIT = 20;
const DEFAULT_LOG_TAIL = 20;
const DEFAULT_CONCURRENCY = 4;
const MAX_NOTIFY_REPLY_CHARS = 3000;

const PASEO_SUBCOMMANDS = new Set([
  'status', 'providers', 'models', 'ls', 'run', 'send', 'wait',
  'logs', 'inspect', 'stop', 'archive', 'workspaces',
]);

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`paseo ${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

export function resolvePaseoConfig({ homeDir, config, env = process.env } = {}) {
  const cfg = config ?? loadConfig({ homeDir, env });
  const pc = cfg.paseo || {};
  const timeoutRaw = env.FSTACK_PASEO_TIMEOUT_MS ?? pc.timeout_ms ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(Number(timeoutRaw)) && Number(timeoutRaw) > 0
    ? Number(timeoutRaw)
    : DEFAULT_TIMEOUT_MS;
  return {
    command: env.FSTACK_PASEO_BIN || pc.command || 'paseo',
    home: expandHome(env.FSTACK_PASEO_HOME || env.PASEO_HOME || pc.home || '', env),
    host: String(env.FSTACK_PASEO_HOST || env.PASEO_HOST || pc.host || '').trim(),
    defaultProvider: String(pc.default_provider || '').trim(),
    defaultMode: String(pc.default_mode || '').trim(),
    timeoutMs,
  };
}

export function buildPaseoEnv(paseoCfg, env = process.env) {
  const out = { ...env };
  if (paseoCfg.home) out.PASEO_HOME = paseoCfg.home;
  if (paseoCfg.host) out.PASEO_HOST = paseoCfg.host;
  return out;
}

export function buildScopeArgs(paseoCfg) {
  const args = [];
  if (paseoCfg.home) args.push('--home', paseoCfg.home);
  if (paseoCfg.host) args.push('--host', paseoCfg.host);
  return args;
}

/**
 * Parse JSON or trailing JSON block from Paseo CLI stdout.
 */
export function parsePaseoJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw);
    } catch {
      // fall through to trailing block scan
    }
  }
  // Commands like `paseo wait` after `send` may print a status header before JSON
  const idx = raw.search(/^\s*[{\[]/m);
  if (idx >= 0) {
    try {
      return JSON.parse(raw.slice(idx));
    } catch {
      return null;
    }
  }
  return null;
}

function formatCliError(args, error) {
  const parsedErr = parsePaseoJson(error?.stdout) || parsePaseoJson(error?.stderr);
  if (parsedErr && typeof parsedErr === 'object' && parsedErr.message) {
    return `paseo ${args[0] || ''} failed: ${parsedErr.message}`;
  }
  const stderrLines = String(error?.stderr || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('Command failed:'))
    .slice(-4);
  const msg = stderrLines.join(' | ')
    || (error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error));
  return `paseo ${args[0] || ''} failed: ${msg}`;
}

export function runPaseoCliSync(paseoCfg, args, { env = process.env, timeoutMs, execFileSync: execImpl = execFileSync } = {}) {
  const bin = findExecutable(paseoCfg.command, env) || paseoCfg.command;
  const fullArgs = [...args, ...buildScopeArgs(paseoCfg)];
  try {
    return execImpl(bin, fullArgs, {
      encoding: 'utf8',
      env: buildPaseoEnv(paseoCfg, env),
      timeout: timeoutMs ?? paseoCfg.timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new Error(formatCliError(args, error));
  }
}

export async function runPaseoCliAsync(paseoCfg, args, { env = process.env, timeoutMs, execFileAsync = execFileAsyncDefault } = {}) {
  const bin = findExecutable(paseoCfg.command, env) || paseoCfg.command;
  const fullArgs = [...args, ...buildScopeArgs(paseoCfg)];
  try {
    const res = await execFileAsync(bin, fullArgs, {
      encoding: 'utf8',
      env: buildPaseoEnv(paseoCfg, env),
      timeout: timeoutMs ?? paseoCfg.timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    return typeof res === 'string' ? res : (res?.stdout ?? '');
  } catch (error) {
    throw new Error(formatCliError(args, error));
  }
}

function preparePaseoContext(deps = {}) {
  const env = deps.env ?? process.env;
  const config = deps.config ?? loadConfig({ homeDir: deps.homeDir, env });
  assertCapabilityEnabled(config, 'paseo', false);
  const paseoCfg = resolvePaseoConfig({ homeDir: deps.homeDir, config, env });
  const execImpl = deps.execFileAsync ?? (
    deps.execFileSync
      ? async (bin, args, opts) => deps.execFileSync(bin, args, opts)
      : execFileAsyncDefault
  );
  return { env, config, paseoCfg, execFileAsync: execImpl };
}

function buildDurationFlag(timeoutMs) {
  if (timeoutMs === undefined || timeoutMs === null || timeoutMs === '') return null;
  if (typeof timeoutMs === 'string') return timeoutMs.trim();
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return `${Math.max(1, Math.ceil(ms / 1000))}s`;
}

export function extractLastAssistantReply(logsRes) {
  const items = Array.isArray(logsRes?.items) ? logsRes.items : [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item && item.type === 'assistant_message' && typeof item.text === 'string' && item.text.trim()) {
      return item.text.trim();
    }
  }
  return null;
}

export function buildRunArgs(params, paseoCfg, env = process.env) {
  const prompt = assertNonEmptyString(params.prompt, 'prompt');
  const args = ['run', '--json'];

  const provider = params.provider || paseoCfg.defaultProvider;
  if (provider) args.push('--provider', String(provider));
  if (params.model) args.push('--model', String(params.model));
  const mode = params.mode || paseoCfg.defaultMode;
  if (mode) args.push('--mode', String(mode));
  if (params.thinking) args.push('--thinking', String(params.thinking));
  if (params.title) args.push('--title', String(params.title));

  // Guard against Paseo silently ignoring --cwd inside an agent-scoped session
  let newWorkspace = params.newWorkspace || (params.worktree ? 'worktree' : (params.isolated ? 'local' : null));
  if (!params.workspace && !newWorkspace && params.cwd && env.PASEO_AGENT_ID) {
    const parentCwd = env.PASEO_AGENT_CWD ? path.resolve(env.PASEO_AGENT_CWD) : null;
    if (!parentCwd || path.resolve(params.cwd) !== parentCwd) {
      newWorkspace = 'local';
    }
  }
  if (params.workspace) args.push('--workspace', String(params.workspace));
  if (newWorkspace) args.push('--new-workspace', String(newWorkspace));
  if (params.cwd) args.push('--cwd', String(params.cwd));

  if (params.worktreeMode) args.push('--worktree-mode', String(params.worktreeMode));
  if (params.worktreeSlug) args.push('--worktree-slug', String(params.worktreeSlug));
  if (params.newBranch) args.push('--new-branch', String(params.newBranch));
  if (params.base) args.push('--base', String(params.base));
  if (params.branch) args.push('--branch', String(params.branch));

  if (params.outputSchema) {
    const schemaVal = typeof params.outputSchema === 'string'
      ? params.outputSchema
      : JSON.stringify(params.outputSchema);
    args.push('--output-schema', schemaVal);
  }
  for (const img of params.images || []) args.push('--image', String(img));
  for (const [k, v] of Object.entries(params.env || {})) args.push('--env', `${k}=${v}`);
  for (const [k, v] of Object.entries(params.labels || {})) args.push('--label', `${k}=${v}`);

  if (params.noWait) {
    args.push('--no-wait');
  } else {
    const waitFlag = buildDurationFlag(params.waitTimeout ?? params.timeout);
    if (waitFlag) args.push('--wait-timeout', waitFlag);
  }

  args.push(prompt);
  return args;
}

export async function paseoStatus(params = {}, deps = {}) {
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['status', '--json'], { env, execFileAsync });
  return parsePaseoJson(out) ?? { text: out.trim() };
}

export async function paseoProviders(params = {}, deps = {}) {
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['provider', 'ls', '--json'], { env, execFileAsync });
  const rows = parsePaseoJson(out);
  return Array.isArray(rows) ? { providers: rows } : (rows ?? { text: out.trim() });
}

export async function paseoModels(params = {}, deps = {}) {
  const provider = assertNonEmptyString(params.provider, 'provider');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['provider', 'models', provider, '--json'], { env, execFileAsync });
  const rows = parsePaseoJson(out);
  return Array.isArray(rows) ? { provider, models: rows } : (rows ?? { provider, text: out.trim() });
}

export async function paseoWorkspaces(params = {}, deps = {}) {
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = ['workspace', 'ls', '--json'];
  if (params.background) args.push('--background');
  const out = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  const rows = parsePaseoJson(out);
  return Array.isArray(rows) ? { workspaces: rows } : (rows ?? { text: out.trim() });
}

export async function paseoLs(params = {}, deps = {}) {
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = ['ls', '--json'];
  if (params.all) args.push('--all');
  if (params.global) args.push('--global');
  if (params.background) args.push('--background');
  if (params.thinking) args.push('--thinking', String(params.thinking));
  for (const l of params.labels || []) args.push('--label', String(l));

  const out = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  const parsed = parsePaseoJson(out);
  if (!Array.isArray(parsed)) return parsed ?? { agents: [], total: 0, shown: 0, omitted: 0 };

  const limit = params.all ? parsed.length : Math.max(1, Number(params.limit ?? DEFAULT_LS_LIMIT));
  const shown = parsed.slice(0, limit);
  const omitted = Math.max(0, parsed.length - shown.length);
  return {
    total: parsed.length,
    shown: shown.length,
    omitted,
    truncated: omitted > 0,
    agents: shown,
  };
}

export async function paseoInspect(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['inspect', id, '--json'], { env, execFileAsync });
  return parsePaseoJson(out) ?? { id, text: out.trim() };
}

export async function paseoLogs(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = ['logs', id, '--json'];
  if (!params.full) {
    args.push('--tail', String(params.tail ?? DEFAULT_LOG_TAIL));
  }
  if (params.filter) args.push('--filter', String(params.filter));
  if (params.since) args.push('--since', String(params.since));
  const out = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  return parsePaseoJson(out) ?? { agentId: id, text: out.trim() };
}

export async function paseoWait(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = ['wait', id, '--json'];
  const timeoutStr = buildDurationFlag(params.timeout);
  if (timeoutStr) args.push('--timeout', timeoutStr);
  const out = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  const res = parsePaseoJson(out) ?? { agentId: id, text: out.trim() };

  if (params.withReply !== false) {
    try {
      const logs = await paseoLogs({ id, tail: 10, filter: 'text' }, { ...deps, env, execFileAsync });
      const reply = extractLastAssistantReply(logs);
      if (reply) res.reply = reply;
    } catch {
      // Best-effort reply hydration
    }
  }
  return res;
}

export async function paseoSend(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const prompt = assertNonEmptyString(params.prompt, 'prompt');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = ['send', id, prompt, '--json', '--no-wait'];
  if (params.behavior) args.push('--behavior', String(params.behavior));
  for (const img of params.images || []) args.push('--image', String(img));

  const sendOut = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  const parsed = parsePaseoJson(sendOut) ?? { agentId: id, status: 'sent' };

  if (params.noWait) return parsed;

  const waitRes = await paseoWait(
    { id, timeout: params.timeout, withReply: params.withReply !== false },
    { ...deps, env, execFileAsync },
  );
  return { ...parsed, ...waitRes };
}

export async function paseoStop(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['stop', id, '--json'], { env, execFileAsync });
  return parsePaseoJson(out) ?? { agentId: id, status: 'stopped' };
}

export async function paseoArchive(params = {}, deps = {}) {
  const id = assertNonEmptyString(params.id, 'id');
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const out = await runPaseoCliAsync(paseoCfg, ['archive', id, '--json'], { env, execFileAsync });
  return parsePaseoJson(out) ?? { agentId: id, status: 'archived' };
}

export function spawnParentNotifier({ childId, parentId, timeout, homeDir, env = process.env, spawnImpl = spawn } = {}) {
  const args = [import.meta.filename, '_notify', childId, parentId];
  if (timeout) args.push(String(timeout));
  const childEnv = { ...env };
  if (homeDir) childEnv.FSTACK_HOME = homeDir;
  const child = spawnImpl(process.execPath, args, {
    detached: true,
    stdio: 'ignore',
    env: childEnv,
  });
  child.unref?.();
  return { pid: child.pid ?? null, childId, parentId };
}

export async function notifyParentOnFinish(childId, parentId, { timeout, ...deps } = {}) {
  let summary;
  try {
    const waited = await paseoWait({ id: childId, timeout, withReply: true }, deps);
    const body = (waited.reply || waited.message || '').trim().slice(0, MAX_NOTIFY_REPLY_CHARS);
    summary = `[subagent ${childId.slice(0, 7)} status=${waited.status || 'idle'}]\n${body || '(no reply text)'}`;
  } catch (error) {
    summary = `[subagent ${childId.slice(0, 7)} status=error]\n${error instanceof Error ? error.message : String(error)}`;
  }
  return paseoSend(
    { id: parentId, prompt: summary, behavior: 'queue', noWait: true },
    deps,
  );
}

export async function paseoRun(params = {}, deps = {}) {
  const { env, paseoCfg, execFileAsync } = preparePaseoContext(deps);
  const args = buildRunArgs(params, paseoCfg, env);
  const out = await runPaseoCliAsync(paseoCfg, args, { env, execFileAsync });
  const result = parsePaseoJson(out) ?? { text: out.trim() };

  const childId = result.agentId;
  if (params.noWait) {
    const parentId = params.parentId || env.PASEO_AGENT_ID || '';
    if (params.notifyParent && childId && parentId) {
      result.notifyingParent = (deps.spawnNotifier ?? spawnParentNotifier)({
        childId,
        parentId,
        timeout: params.waitTimeout ?? params.timeout,
        homeDir: deps.homeDir,
        env,
      });
    }
    return result;
  }

  if (childId && params.withReply !== false) {
    try {
      const logs = await paseoLogs({ id: childId, tail: 10, filter: 'text' }, { ...deps, env, execFileAsync });
      const reply = extractLastAssistantReply(logs);
      if (reply) result.reply = reply;
    } catch {
      // Keep base run result even if log hydration fails
    }
  }

  if (childId && params.archive) {
    try {
      await paseoArchive({ id: childId }, { ...deps, env, execFileAsync });
      result.archived = true;
    } catch {
      result.archived = false;
    }
  }
  return result;
}

export async function paseoFanOut(tasks, opts = {}, deps = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('paseoFanOut requires a non-empty array of task specs');
  }
  const concurrency = Math.max(1, Number(opts.concurrency ?? DEFAULT_CONCURRENCY));
  const results = new Array(tasks.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= tasks.length) return;

      const rawTask = tasks[idx];
      const spec = typeof rawTask === 'string' ? { prompt: rawTask } : { ...rawTask };
      const merged = {
        provider: opts.provider,
        model: opts.model,
        mode: opts.mode,
        thinking: opts.thinking,
        cwd: opts.cwd,
        archive: opts.archive,
        waitTimeout: opts.waitTimeout ?? opts.timeout,
        ...spec,
        noWait: false,
      };
      try {
        const res = await paseoRun(merged, deps);
        results[idx] = { ok: true, index: idx, ...res };
      } catch (error) {
        results[idx] = {
          ok: false,
          index: idx,
          title: merged.title ?? null,
          provider: merged.provider ?? null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  const workerCount = Math.min(concurrency, tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

const PASEO_ACTIONS = {
  status: paseoStatus,
  providers: paseoProviders,
  models: paseoModels,
  workspaces: paseoWorkspaces,
  ls: paseoLs,
  inspect: paseoInspect,
  logs: paseoLogs,
  wait: paseoWait,
  send: paseoSend,
  stop: paseoStop,
  archive: paseoArchive,
  run: paseoRun,
};

export async function invokePaseo(action, params = {}, deps = {}) {
  const fn = PASEO_ACTIONS[action];
  if (!fn) throw new Error(`Unknown paseo subcommand: ${action}`);
  return fn(params, deps);
}

const VALUE_FLAGS = new Set([
  '--provider', '--model', '--mode', '--thinking', '--title',
  '--cwd', '--workspace', '--new-workspace', '--worktree-mode', '--worktree-slug',
  '--new-branch', '--base', '--branch', '--output-schema',
  '--timeout', '--wait-timeout', '--behavior', '--tail', '--filter',
  '--since', '--limit',
]);

const BOOL_FLAGS = new Set([
  '--json', '--all', '--global', '--background', '--no-wait',
  '--notify-parent', '--archive', '--worktree', '--isolated', '--full',
]);

function parsePaseoFlags(argv) {
  const flags = { _: [], image: [], label: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) {
      flags[a.slice(2)] = true;
    } else if (a === '--image') {
      flags.image.push(argv[++i]);
    } else if (a === '--label') {
      flags.label.push(argv[++i]);
    } else if (VALUE_FLAGS.has(a)) {
      const val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for ${a}`);
      flags[a.slice(2)] = val;
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

function parseLabelPairs(pairs) {
  const out = {};
  for (const item of pairs || []) {
    const eq = String(item).indexOf('=');
    if (eq > 0) out[item.slice(0, eq)] = item.slice(eq + 1);
  }
  return out;
}

function printPaseoHelp() {
  process.stdout.write([
    'Usage: fstack paseo <subcommand> [options]',
    '  status | providers | models <provider> | workspaces [--background]',
    '  ls [--all] [--limit 20] | inspect <id> | logs <id> [--tail 20|--full] [--filter text|tools|errors]',
    '  run "<prompt>" [--provider p/m] [--cwd dir] [--new-workspace local|worktree] [--no-wait] [--notify-parent] [--archive]',
    '  send <id> "<prompt>" [--behavior queue|steer|interrupt] [--no-wait] | wait <id> | stop <id> | archive <id>',
  ].join('\n') + '\n');
}

export async function runPaseoCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    printPaseoHelp();
    return 0;
  }

  if (sub === '_notify') {
    const [, childId, parentId, timeout] = argv;
    if (!childId || !parentId) return 2;
    await notifyParentOnFinish(childId, parentId, { timeout, ...deps });
    return 0;
  }

  if (!PASEO_SUBCOMMANDS.has(sub)) {
    process.stderr.write(`Unknown paseo subcommand: ${sub}\n`);
    return 2;
  }

  let flags;
  try {
    flags = parsePaseoFlags(argv.slice(1));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  let params = {};
  try {
    if (sub === 'models') {
      params = { provider: flags._[0] || '' };
      if (!params.provider) throw new Error('Usage: fstack paseo models <provider>');
    } else if (sub === 'workspaces') {
      params = { background: Boolean(flags.background) };
    } else if (sub === 'ls') {
      params = {
        all: Boolean(flags.all),
        global: Boolean(flags.global),
        background: Boolean(flags.background),
        thinking: flags.thinking,
        labels: flags.label,
        limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
      };
    } else if (['inspect', 'wait', 'stop', 'archive'].includes(sub)) {
      params = { id: flags._[0] || '', timeout: flags.timeout };
      if (!params.id) throw new Error(`Usage: fstack paseo ${sub} <agent-id>`);
    } else if (sub === 'logs') {
      params = {
        id: flags._[0] || '',
        tail: flags.tail !== undefined ? Number(flags.tail) : undefined,
        full: Boolean(flags.full),
        filter: flags.filter,
        since: flags.since,
      };
      if (!params.id) throw new Error('Usage: fstack paseo logs <agent-id>');
    } else if (sub === 'send') {
      const id = flags._[0] || '';
      const prompt = flags._.slice(1).join(' ').trim();
      if (!id || !prompt) throw new Error('Usage: fstack paseo send <agent-id> "<prompt>"');
      params = {
        id,
        prompt,
        behavior: flags.behavior,
        noWait: Boolean(flags['no-wait']),
        timeout: flags.timeout,
        images: flags.image,
      };
    } else if (sub === 'run') {
      const prompt = flags._.join(' ').trim();
      if (!prompt) throw new Error('Usage: fstack paseo run "<prompt>" [--provider provider/model]');
      params = {
        prompt,
        provider: flags.provider,
        model: flags.model,
        mode: flags.mode,
        thinking: flags.thinking,
        title: flags.title,
        cwd: flags.cwd,
        workspace: flags.workspace,
        newWorkspace: flags['new-workspace'],
        worktree: Boolean(flags.worktree),
        isolated: Boolean(flags.isolated),
        worktreeMode: flags['worktree-mode'],
        worktreeSlug: flags['worktree-slug'],
        newBranch: flags['new-branch'],
        base: flags.base,
        branch: flags.branch,
        outputSchema: flags['output-schema'],
        noWait: Boolean(flags['no-wait']),
        notifyParent: Boolean(flags['notify-parent']),
        archive: Boolean(flags.archive),
        waitTimeout: flags['wait-timeout'] ?? flags.timeout,
        images: flags.image,
        labels: parseLabelPairs(flags.label),
      };
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  try {
    const res = await invokePaseo(sub, params, deps);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === 'ls' && Array.isArray(res.agents)) {
      if (res.agents.length === 0) {
        process.stdout.write('No agents found.\n');
        return 0;
      }
      for (const a of res.agents) {
        process.stdout.write(`${a.shortId || a.id}  ${String(a.status || '').padEnd(8)}  ${String(a.provider || '').padEnd(28)}  ${a.name || ''}\n`);
      }
      if (res.omitted > 0) {
        process.stdout.write(`... (${res.omitted} more omitted; pass --all or --limit <n>)\n`);
      }
      return 0;
    }
    if (sub === 'run' || sub === 'send' || sub === 'wait') {
      const id = res.agentId || params.id || '';
      const header = `${id}  status=${res.status || 'unknown'}${res.provider ? `  provider=${res.provider}` : ''}`;
      process.stdout.write(`${header}\n`);
      if (res.reply) process.stdout.write(`${res.reply}\n`);
      else if (res.message) process.stdout.write(`${res.message}\n`);
      return 0;
    }
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runPaseoCli();
}
