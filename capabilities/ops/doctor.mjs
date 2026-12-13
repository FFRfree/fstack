/**
 * Health check and --fix repair tool for fstack.
 * Skips capabilities not enabled in $FSTACK_HOME/config.json.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  expandHome,
  isCapabilityEnabled,
  isCliMain,
  loadConfig,
  loadEnv,
  resolveHome,
  userHomeDir,
} from '../core/env.mjs';
import { inspectLink, syncLinks } from './link.mjs';

export function findExecutable(command, env = process.env) {
  if (!command) return null;
  if (command.includes('/') || command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const home = userHomeDir(env);
  const dirs = [...(env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin')];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // continue searching
    }
  }
  return null;
}

function defaultRunCmd(bin, args, timeoutMs = 5000) {
  try {
    const stdout = execFileSync(bin, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, stdout, stderr: '', code: 0 };
  } catch (error) {
    return {
      ok: false,
      stdout: typeof error?.stdout === 'string' ? error.stdout : '',
      stderr: typeof error?.stderr === 'string' ? error.stderr : (error?.message || String(error)),
      code: typeof error?.status === 'number' ? error.status : 1,
    };
  }
}

async function defaultCheckHttp(urlStr, timeoutMs = 2000) {
  try {
    const res = await fetch(urlStr, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.status >= 200 && res.status < 400, status: res.status };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function ensureScaffold(fstackHome) {
  const created = [];
  for (const dir of [fstackHome, path.join(fstackHome, 'data')]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(dir);
    }
  }
  const configPath = path.join(fstackHome, 'config.json');
  if (!fs.existsSync(configPath)) {
    const minimal = {
      capabilities: {},
      expose_playbooks: ['doctor'],
    };
    fs.writeFileSync(configPath, `${JSON.stringify(minimal, null, 2)}\n`);
    created.push(configPath);
  }
  return created;
}

function ensureCliLink(env, repoRoot, fix, fixed) {
  const localBinFstack = path.join(userHomeDir(env), '.local', 'bin', 'fstack');
  const expectedCliTarget = path.join(repoRoot, 'bin', 'fstack.mjs');
  const state = inspectLink(localBinFstack, expectedCliTarget);
  if (!fix || state.status === 'ok' || state.status === 'conflict') {
    return { localBinFstack, expectedCliTarget, status: state.status, action: null };
  }
  fs.mkdirSync(path.dirname(localBinFstack), { recursive: true });
  if (state.status === 'broken' || state.status === 'drift') {
    fs.unlinkSync(localBinFstack);
  }
  fs.symlinkSync(expectedCliTarget, localBinFstack);
  fixed.push(localBinFstack);
  return {
    localBinFstack,
    expectedCliTarget,
    status: 'ok',
    action: state.status === 'missing' ? 'created' : 'repaired',
  };
}

function skipDetail(config, dotPath) {
  const caps = config?.capabilities;
  if (caps && typeof caps === 'object') {
    let current = caps;
    for (const part of dotPath.split('.')) {
      if (current === undefined || current === null || typeof current !== 'object') {
        return 'not configured in config.json';
      }
      current = current[part];
      if (current === false) return 'disabled in config';
    }
  }
  return 'not configured in config.json';
}

function skipCheck(config, name) {
  return { name, status: 'SKIP', detail: skipDetail(config, name) };
}

export async function runDoctor({
  homeDir,
  env = process.env,
  fix = false,
  repoRoot = REPO_ROOT,
  deps = {},
} = {}) {
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const runCmd = deps.runCmd ?? defaultRunCmd;
  const checkHttp = deps.checkHttp ?? defaultCheckHttp;
  const findBin = deps.findExecutable ?? findExecutable;
  const fetchOpenSqlite = deps.openSqliteReadOnly ?? (async (dbPath) => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='source_sessions'").get();
      if (!row) throw new Error('missing source_sessions table');
      const count = db.prepare('SELECT COUNT(*) AS n FROM source_sessions').get();
      return { sessions: Number(count?.n ?? 0) };
    } finally {
      db.close();
    }
  });

  const checks = [];
  const fixed = fix ? ensureScaffold(fstackHome) : [];

  // 1. Node runtime (>= 22.18.0 required for unflagged .ts job imports)
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  const nodeOk = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 18);
  checks.push({
    name: 'node',
    status: nodeOk ? 'OK' : 'FAIL',
    detail: nodeOk ? `v${process.versions.node}` : `v${process.versions.node} (requires >=22.18.0 for .ts jobs)`,
  });

  // 1b. fstack CLI in PATH (~/.local/bin/fstack)
  const cliLink = ensureCliLink(env, repoRoot, fix, fixed);
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const fstackInPath = pathDirs.some((d) => {
    try {
      const p = path.join(d, 'fstack');
      fs.accessSync(p, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (cliLink.status === 'conflict') {
    checks.push({
      name: 'fstack-cli',
      status: 'WARN',
      detail: `${cliLink.localBinFstack} exists and is not a symlink (remove or rename it manually, then run with --fix to link ${cliLink.expectedCliTarget})`,
    });
  } else if (cliLink.status === 'broken' || cliLink.status === 'drift') {
    checks.push({
      name: 'fstack-cli',
      status: 'WARN',
      detail: `${cliLink.localBinFstack} symlink ${cliLink.status} (run with --fix to repair)`,
    });
  } else if (fstackInPath) {
    checks.push({
      name: 'fstack-cli',
      status: 'OK',
      detail: cliLink.action
        ? `fstack available in PATH (${cliLink.localBinFstack} ${cliLink.action})`
        : 'fstack available in PATH',
    });
  } else if (cliLink.status === 'ok') {
    checks.push({
      name: 'fstack-cli',
      status: 'WARN',
      detail: cliLink.action
        ? `${cliLink.localBinFstack} ${cliLink.action} -> ${cliLink.expectedCliTarget}, add ${path.dirname(cliLink.localBinFstack)} to PATH`
        : `${cliLink.localBinFstack} exists but ~/.local/bin is not in PATH`,
    });
  } else {
    checks.push({
      name: 'fstack-cli',
      status: 'WARN',
      detail: 'fstack not found in PATH (run with --fix to link ~/.local/bin/fstack)',
    });
  }

  // 2. Home & config
  let config;
  let configError = null;
  try {
    const envCopy = { ...env };
    const loaded = loadEnv({ homeDir: fstackHome, env: envCopy });
    config = loaded.config;
    env = envCopy;
  } catch (error) {
    configError = error.message;
    config = loadConfig({ homeDir: fstackHome, env: {} });
  }

  if (configError) {
    checks.push({ name: 'home', status: 'FAIL', detail: configError });
  } else if (!config._meta.exists) {
    checks.push({
      name: 'home',
      status: 'WARN',
      detail: `${fstackHome}/config.json not found (using safe defaults; run with --fix to initialize)`,
    });
  } else {
    checks.push({ name: 'home', status: 'OK', detail: `${fstackHome} (config.json loaded)` });
  }

  // 3. Harness symlinks
  const linkRes = syncLinks({
    homeDir: fstackHome,
    env,
    check: !fix,
    repoRoot,
  });
  if (linkRes.errors.length > 0) {
    checks.push({ name: 'links', status: 'FAIL', detail: linkRes.errors.join('; ') });
  } else if (linkRes.harnesses.length === 0) {
    checks.push({ name: 'links', status: 'OK', detail: '0 harness directories detected' });
  } else if (linkRes.hasIssues) {
    const bad = linkRes.actions.filter((a) => a.status !== 'ok').map((a) => `${a.harness}/${a.linkName}:${a.status}`);
    const hasFixable = linkRes.actions.some((a) => a.status !== 'ok' && a.status !== 'conflict');
    const hasConflict = linkRes.actions.some((a) => a.status === 'conflict');
    const hints = [];
    if (hasFixable) hints.push('run with --fix');
    if (hasConflict) hints.push('resolve conflict manually');
    checks.push({ name: 'links', status: 'FAIL', detail: `${bad.join(', ')}${hints.length ? ` (${hints.join('; ')})` : ''}` });
  } else {
    const repaired = linkRes.actions.filter((a) => a.status === 'created' || a.status === 'repaired').length;
    const summary = `${linkRes.actions.length} links ok across ${linkRes.harnesses.map((h) => h.name).join(', ')}${repaired > 0 ? ` (${repaired} updated)` : ''}`;
    checks.push({ name: 'links', status: 'OK', detail: summary });
  }

  // 4. web.exa
  if (!isCapabilityEnabled(config, 'web.exa', false)) {
    checks.push(skipCheck(config, 'web.exa'));
  } else {
    const keyEnv = config.web?.key_env || 'EXA_API_KEY';
    const hasKey = typeof env[keyEnv] === 'string' && env[keyEnv].trim().length > 0;
    checks.push({
      name: 'web.exa',
      status: hasKey ? 'OK' : 'FAIL',
      detail: hasKey ? `${keyEnv} is set` : `${keyEnv} missing (set in ${fstackHome}/.env or env)`,
    });
  }

  // 5. web.opencli
  if (!isCapabilityEnabled(config, 'web.opencli', false)) {
    checks.push(skipCheck(config, 'web.opencli'));
  } else {
    const opencliBin = findBin('opencli', env);
    if (!opencliBin) {
      checks.push({
        name: 'web.opencli',
        status: 'FAIL',
        detail: 'opencli not found in PATH (install opencli or set capabilities.web.opencli=false)',
      });
    } else {
      const res = runCmd(opencliBin, ['doctor'], 6000);
      const connected = res.ok && /connected/i.test(res.stdout);
      checks.push({
        name: 'web.opencli',
        status: res.ok ? 'OK' : 'FAIL',
        detail: res.ok
          ? (connected ? `${opencliBin} (connected)` : `${opencliBin} (doctor ok)`)
          : `opencli doctor failed (exit ${res.code}; run "opencli doctor" to inspect)`,
      });
    }
  }

  // 6. bm
  if (!isCapabilityEnabled(config, 'bm', false)) {
    checks.push(skipCheck(config, 'bm'));
  } else {
    const cmd = config.bm?.command || 'bm';
    const bmBin = findBin(cmd, env);
    checks.push(
      bmBin
        ? { name: 'bm', status: 'OK', detail: `bin=${bmBin}` }
        : { name: 'bm', status: 'FAIL', detail: `"${cmd}" binary not found (install "${cmd}" or check bm.command in config.json)` },
    );
  }

  // 7. session
  if (!isCapabilityEnabled(config, 'session', false)) {
    checks.push(skipCheck(config, 'session'));
  } else {
    const dbPath = typeof config.session?.db_path === 'string' && config.session.db_path.trim()
      ? expandHome(config.session.db_path.trim(), env)
      : path.join(fstackHome, 'data', 'sessions.db');
    if (!fs.existsSync(dbPath)) {
      checks.push({
        name: 'session',
        status: 'FAIL',
        detail: `sessions.db not found at ${dbPath} (check session.db_path in config.json)`,
      });
    } else {
      try {
        const info = await fetchOpenSqlite(dbPath);
        checks.push({ name: 'session', status: 'OK', detail: `${dbPath} (${info.sessions} sessions)` });
      } catch (error) {
        checks.push({ name: 'session', status: 'FAIL', detail: `cannot read ${dbPath}: ${error.message}` });
      }
    }
  }

  // 8. wecom
  if (!isCapabilityEnabled(config, 'wecom', false)) {
    checks.push(skipCheck(config, 'wecom'));
  } else {
    const hookUrl = config.wecom?.hook_url || '';
    if (!hookUrl) {
      checks.push({
        name: 'wecom',
        status: 'FAIL',
        detail: 'wecom.hook_url not configured in config.json (set wecom.hook_url or set capabilities.wecom=false)',
      });
    } else {
      const httpRes = await checkHttp(hookUrl);
      if (httpRes.ok) {
        const secretPath = config.wecom?.secret_file ? expandHome(config.wecom.secret_file, env) : '';
        const secretNote = secretPath && !fs.existsSync(secretPath) ? ' (warning: secret_file missing)' : '';
        checks.push({ name: 'wecom', status: 'OK', detail: `${hookUrl} (HTTP ${httpRes.status})${secretNote}` });
      } else {
        checks.push({
          name: 'wecom',
          status: 'FAIL',
          detail: `${hookUrl} unreachable: ${httpRes.error || `HTTP ${httpRes.status}`} (check webhook service at ${hookUrl} or set capabilities.wecom=false)`,
        });
      }
    }
  }

  // 9. cpr
  if (!isCapabilityEnabled(config, 'cpr', false)) {
    checks.push(skipCheck(config, 'cpr'));
  } else {
    const host = config.cpr?.listen?.host || '127.0.0.1';
    const port = Number(config.cpr?.listen?.port ?? 8744);
    const httpRes = await checkHttp(`http://${host}:${port}/health`);
    checks.push({
      name: 'cpr',
      status: httpRes.ok ? 'OK' : 'FAIL',
      detail: httpRes.ok
        ? `http://${host}:${port}/health (HTTP ${httpRes.status})`
        : `http://${host}:${port}/health unreachable: ${httpRes.error || `HTTP ${httpRes.status}`} (start with: fstack cpr serve)`,
    });
  }

  // 10. dashboard
  if (!isCapabilityEnabled(config, 'dashboard', false)) {
    checks.push(skipCheck(config, 'dashboard'));
  } else {
    const host = config.dashboard?.listen?.host || '127.0.0.1';
    const port = Number(config.dashboard?.listen?.port ?? 8745);
    const httpRes = await checkHttp(`http://${host}:${port}/api/health`);
    checks.push({
      name: 'dashboard',
      status: httpRes.ok ? 'OK' : 'FAIL',
      detail: httpRes.ok
        ? `http://${host}:${port}/api/health (HTTP ${httpRes.status})`
        : `http://${host}:${port}/api/health unreachable: ${httpRes.error || `HTTP ${httpRes.status}`} (start with: fstack dashboard)`,
    });
  }

  // 11. events
  if (!isCapabilityEnabled(config, 'events', false)) {
    checks.push(skipCheck(config, 'events'));
  } else {
    const dbPath = config.events?.db_path ? expandHome(config.events.db_path, env) : path.join(fstackHome, 'data', 'events.db');
    checks.push({
      name: 'events',
      status: fs.existsSync(dbPath) ? 'OK' : 'WARN',
      detail: fs.existsSync(dbPath) ? `${dbPath} ready` : `${dbPath} not created yet`,
    });
  }

  // 12. jobs
  if (!isCapabilityEnabled(config, 'jobs', false)) {
    checks.push(skipCheck(config, 'jobs'));
  } else {
    const jobsDir = config.jobs?.dir ? expandHome(config.jobs.dir, env) : path.join(fstackHome, 'jobs');
    checks.push({
      name: 'jobs',
      status: fs.existsSync(jobsDir) ? 'OK' : 'FAIL',
      detail: fs.existsSync(jobsDir)
        ? `${jobsDir} ready`
        : `${jobsDir} missing (create directory or check jobs.dir in config.json)`,
    });
  }

  // 13. paseo
  if (!isCapabilityEnabled(config, 'paseo', false)) {
    checks.push(skipCheck(config, 'paseo'));
  } else {
    const cmd = config.paseo?.command || 'paseo';
    const paseoBin = findBin(cmd, env);
    if (!paseoBin) {
      checks.push({
        name: 'paseo',
        status: 'FAIL',
        detail: `"${cmd}" binary not found (install paseo or set capabilities.paseo=false)`,
      });
    } else {
      const statusArgs = ['status', '--json'];
      const paseoHome = config.paseo?.home ? expandHome(config.paseo.home, env) : '';
      const paseoHost = typeof config.paseo?.host === 'string' ? config.paseo.host.trim() : '';
      if (paseoHome) statusArgs.push('--home', paseoHome);
      if (paseoHost) statusArgs.push('--host', paseoHost);
      const res = runCmd(paseoBin, statusArgs, 4000);
      let info = null;
      try { info = JSON.parse(res.stdout); } catch {}
      const reachable = Boolean(res.ok && info && (info.connectedDaemon === 'reachable' || info.localDaemon === 'running'));
      checks.push({
        name: 'paseo',
        status: reachable ? 'OK' : 'FAIL',
        detail: reachable
          ? `${paseoBin} (${info.listen || info.connectedDaemon || 'reachable'})`
          : `paseo daemon unreachable (${res.stderr.trim() || `exit ${res.code}`}; start with: paseo start)`,
      });
    }
  }

  // 14. browser
  if (!isCapabilityEnabled(config, 'browser', false)) {
    checks.push(skipCheck(config, 'browser'));
  } else {
    const cmd = config.browser?.command || 'playwright-cli';
    const browserBin = findBin(cmd, env);
    if (!browserBin) {
      checks.push({
        name: 'browser',
        status: 'FAIL',
        detail: `"${cmd}" not found in PATH (npm install -g @playwright/cli or set capabilities.browser=false)`,
      });
    } else {
      const res = runCmd(browserBin, ['--version'], 5000);
      if (!res.ok) {
        checks.push({
          name: 'browser',
          status: 'FAIL',
          detail: `${cmd} --version failed (${res.stderr.trim() || `exit ${res.code}`})`,
        });
      } else {
        const rawVer = res.stdout.trim().split(/\r?\n/).pop() || '';
        const verLabel = rawVer ? `v${rawVer.replace(/^v/i, '')}` : 'ok';
        const engine = config.browser?.browser || 'auto';
        const rootNote = typeof process.getuid === 'function' && process.getuid() === 0 ? ', root no-sandbox' : '';
        checks.push({
          name: 'browser',
          status: 'OK',
          detail: `${browserBin} (${verLabel}, ${engine}${rootNote})`,
        });
      }
    }
  }

  // 15. px0
  if (!isCapabilityEnabled(config, 'px0', false)) {
    checks.push(skipCheck(config, 'px0'));
  } else {
    const localUrl = String(config.px0?.local_url || 'http://127.0.0.1:8423').trim().replace(/\/+$/, '');
    const publicUrl = String(config.px0?.public_url || '').trim().replace(/\/+$/, '');
    const httpRes = await checkHttp(`${localUrl}/api/wb/state`);
    checks.push({
      name: 'px0',
      status: httpRes.ok ? 'OK' : 'FAIL',
      detail: httpRes.ok
        ? `${localUrl}/api/wb/state (HTTP ${httpRes.status}${publicUrl ? `, public=${publicUrl}` : ''})`
        : `${localUrl}/api/wb/state unreachable: ${httpRes.error || `HTTP ${httpRes.status}`} (check px0 service or set capabilities.px0=false)`,
    });
  }

  const ok = !checks.some((c) => c.status === 'FAIL');
  return { ok, home: fstackHome, fixed, checks };
}

export async function runDoctorCli(argv = process.argv.slice(2), deps = {}) {
  let fix = false;
  let json = false;
  for (const arg of argv) {
    if (arg === '--fix') fix = true;
    else if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') {
      process.stdout.write('Usage: fstack doctor [--fix] [--json]\n');
      return 0;
    } else {
      process.stderr.write(`Unknown flag: ${arg}\n`);
      return 2;
    }
  }

  const report = await runDoctor({
    homeDir: deps.homeDir,
    env: deps.env ?? process.env,
    fix,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
    deps: deps.innerDeps,
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  process.stdout.write(`fstack doctor (${report.home})\n`);
  if (report.fixed.length > 0) {
    process.stdout.write(`Initialized: ${report.fixed.join(', ')}\n`);
  }
  for (const c of report.checks) {
    process.stdout.write(`  [${c.status.padEnd(4)}] ${c.name.padEnd(12)} ${c.detail}\n`);
  }
  return report.ok ? 0 : 1;
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runDoctorCli();
}
