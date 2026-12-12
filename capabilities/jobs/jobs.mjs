/**
 * Scheduled & event-driven job runner for fstack (capabilities/jobs).
 * Manages declarative job triggers (cron, every, event), systemd unit reconciliation/pruning,
 * run isolation, log rotation, and optional WeCom delivery.
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertCapabilityEnabled,
  expandHome,
  isCapabilityEnabled,
  isCliMain,
  loadConfig,
  loadDotEnv,
  parseDurationMs,
  resolveHome,
  resolveTimeZone,
  userHomeDir,
} from '../core/env.mjs';
import { emitEvent, evaluateBucket, openEventsDb, resolveEventsDbPath } from '../events/events.mjs';
import { WECOM_MAX_BYTES, pushWecom, truncateUtf8Bytes } from '../wecom/send.mjs';

const DOW_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const FIELDS = { minute: [0, 59], hour: [0, 23], dom: [1, 31], month: [1, 12], dow: [0, 7] };
const KEEP_RUNS = 10;
export const MANAGED_HEADER = '# Managed by fstack (do not edit manually)';

function expandCronField(field, [min, max]) {
  const out = new Set();
  for (const part of field.split(',')) {
    if (part === '*') {
      for (let v = min; v <= max; v += 1) out.add(v);
      continue;
    }
    const stepM = /^(?:\*|(\d+)-(\d+))\/(\d+)$/.exec(part);
    if (stepM) {
      const lo = stepM[1] !== undefined ? Number(stepM[1]) : min;
      const hi = stepM[2] !== undefined ? Number(stepM[2]) : max;
      const step = Number(stepM[3]);
      for (let v = lo; v <= hi && v <= max; v += step) out.add(v);
      continue;
    }
    const rangeM = /^(\d+)-(\d+)$/.exec(part);
    if (rangeM) {
      for (let v = Number(rangeM[1]); v <= Number(rangeM[2]); v += 1) out.add(v);
      continue;
    }
    if (/^\d+$/.test(part)) out.add(Number(part));
    else throw new Error(`Invalid cron field "${part}"`);
  }
  return [...out].sort((a, b) => a - b);
}

export function cronToOnCalendar(cron, timeZone = '') {
  const fields = String(cron || '').trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Expected 5 cron fields: "${cron}"`);
  const [m, h, dom, mon, dow] = fields;
  const mins = expandCronField(m, FIELDS.minute);
  const hrs = expandCronField(h, FIELDS.hour);
  const doms = expandCronField(dom, FIELDS.dom);
  const mons = expandCronField(mon, FIELDS.month);
  const dows = dow === '*' ? [] : [...new Set(expandCronField(dow, FIELDS.dow).map((v) => v % 7))].sort((a, b) => a - b);
  const pad = (n) => String(n).padStart(2, '0');
  const minStr = mins.length === 60 ? '*' : mins.map(pad).join(',');
  const hrStr = hrs.length === 24 ? '*' : hrs.map(pad).join(',');
  const monStr = mons.length === 12 ? '*' : mons.map(pad).join(',');
  const domStr = doms.length === 31 ? '*' : doms.map(pad).join(',');
  const dowStr = dows.length ? `${dows.map((v) => DOW_NAMES[v]).join(',')} ` : '';
  const tzSuffix = typeof timeZone === 'string' && timeZone.trim() ? ` ${timeZone.trim()}` : '';
  return `${dowStr}*-${monStr}-${domStr} ${hrStr}:${minStr}:00${tzSuffix}`;
}

export function resolveDefaultUnitDir(env = process.env) {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    return '/etc/systemd/system';
  }
  return path.join(userHomeDir(env), '.config', 'systemd', 'user');
}

export function resolveJobsConfig({ homeDir, config, env = process.env, jobsDir } = {}) {
  const fstackHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const cfg = config ?? loadConfig({ homeDir: fstackHome, env });
  const jc = cfg.jobs || {};
  const dir = jobsDir || env.FSTACK_JOBS_DIR || jc.dir || path.join(fstackHome, 'jobs');
  return {
    homeDir: fstackHome,
    config: cfg,
    dir: path.resolve(expandHome(dir, env)),
    exclude: new Set(Array.isArray(jc.exclude) ? jc.exclude : []),
    dshBin: expandHome(jc.dsh_bin || env.FSTACK_DSH_BIN || 'dsh', env),
    dshHome: expandHome(jc.dsh_home || env.FSTACK_DSH_HOME || '', env),
    dshEnvFile: expandHome(jc.dsh_env_file || env.FSTACK_DSH_ENV_FILE || '', env),
  };
}

export async function loadJobs(opts = {}) {
  const jc = resolveJobsConfig(opts);
  assertCapabilityEnabled(jc.config, 'jobs', false);
  if (!fs.existsSync(jc.dir)) return [];
  const dirs = fs.readdirSync(jc.dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'runs' && !jc.exclude.has(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  const jobs = [];
  for (const entry of dirs) {
    const dir = path.join(jc.dir, entry.name);
    const file = ['job.mjs', 'job.ts'].map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
    if (!file) continue;
    const disabledByMarker = fs.existsSync(path.join(dir, '.disabled'));
    try {
      const mod = await import(`${pathToFileURL(file).href}?ts=${fs.statSync(file).mtimeMs}`);
      const decl = mod.default ?? mod;
      const enabled = !disabledByMarker && decl?.enabled !== false;
      jobs.push({ name: entry.name, dir, decl, enabled, disabledByMarker });
    } catch (error) {
      jobs.push({ name: entry.name, dir, decl: null, enabled: false, disabledByMarker, error: error.message });
    }
  }
  return jobs;
}

export function composeJobPrompt(runner, { jobName, jobDir, runId, runDir, eventContext }) {
  let base;
  if (typeof runner.prompt === 'string' && runner.prompt.trim()) {
    base = runner.prompt.trimEnd();
  } else {
    const rel = runner.promptFile || 'prompt.md';
    const file = path.isAbsolute(rel) ? rel : path.join(jobDir, rel);
    base = fs.readFileSync(file, 'utf8').trimEnd();
  }
  const lines = [
    base,
    '',
    '## Run Context (fstack)',
    `- job: ${jobName}`,
    `- run_id: ${runId}`,
    `- run_dir: ${runDir}`,
    `- report_path: ${path.join(runDir, 'report.md')}`,
    `- workdir: ${jobDir}`,
  ];
  if (eventContext?.event) {
    lines.push(
      `- trigger_event: ${eventContext.event.type} (id=${eventContext.event.id}, subject=${eventContext.event.subject || '-'})`,
      `- event_file: ${path.join(runDir, 'event.json')}`,
    );
    if (eventContext.batchedEvents?.length > 1) {
      lines.push(`- batched_events: ${eventContext.batchedEvents.length}`);
    }
    const preview = eventContext.gateContext ?? eventContext.event.data;
    if (preview && Object.keys(preview).length > 0) {
      lines.push(`- trigger_summary: ${JSON.stringify(preview).slice(0, 1500)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function runSubprocess({ bin, args, cwd, env, stdin, logFile, timeoutMs }) {
  return new Promise((resolve) => {
    const logStream = fs.createWriteStream(logFile, { flags: 'a' });
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => logStream.write(chunk));
    child.stderr.on('data', (chunk) => logStream.write(chunk));
    if (stdin) child.stdin.write(stdin);
    child.stdin.end();

    child.on('close', (code) => {
      clearTimeout(timer);
      logStream.end(() => resolve({ code: timedOut ? 124 : (code ?? 1), timedOut }));
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      logStream.write(`\nspawn error: ${err.message}\n`);
      logStream.end(() => resolve({ code: 1, timedOut: false }));
    });
  });
}

export function rotateRuns(runsDir, keep = KEEP_RUNS) {
  try {
    const entries = fs.readdirSync(runsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    while (entries.length > keep) {
      const oldest = entries.shift();
      fs.rmSync(path.join(runsDir, oldest), { recursive: true, force: true });
    }
  } catch {}
}

export async function execJob(jobName, opts = {}) {
  const env = { ...(opts.env ?? process.env) };
  const jc = resolveJobsConfig({ ...opts, env });
  const jobs = await loadJobs({ ...opts, env });
  const job = jobs.find((j) => j.name === jobName);
  if (!job || !job.decl) {
    throw new Error(job?.error ? `Job "${jobName}" invalid: ${job.error}` : `Job "${jobName}" not found under ${jc.dir}`);
  }
  const decl = job.decl;
  const runId = opts.runId || `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const runsDir = path.join(job.dir, 'runs');
  const runDir = path.join(runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const logFile = path.join(runDir, 'output.log');
  const reportFile = path.join(runDir, 'report.md');

  if (opts.eventContext) {
    fs.writeFileSync(path.join(runDir, 'event.json'), `${JSON.stringify(opts.eventContext, null, 2)}\n`);
  }

  const workdir = decl.workdir ? expandHome(decl.workdir, env) : job.dir;
  const jobEnv = {
    ...env,
    FSTACK_HOME: jc.homeDir,
    FSTACK_RUN_ID: runId,
    FSTACK_RUN_DIR: runDir,
    PATH: `${path.dirname(process.execPath)}${path.delimiter}${path.join(userHomeDir(env), '.local', 'bin')}${path.delimiter}${env.PATH || ''}`,
  };

  let spec;
  if (decl.command) {
    spec = process.platform === 'win32'
      ? { bin: 'cmd.exe', args: ['/d', '/s', '/c', decl.command], stdin: undefined, env: jobEnv }
      : { bin: 'sh', args: ['-c', decl.command], stdin: undefined, env: jobEnv };
  } else if (decl.runner) {
    const prompt = composeJobPrompt(decl.runner, { jobName, jobDir: job.dir, runId, runDir, eventContext: opts.eventContext });
    if (decl.runner.driver === 'dsh') {
      if (jc.dshEnvFile && fs.existsSync(jc.dshEnvFile)) loadDotEnv(jc.dshEnvFile, jobEnv);
      if (jc.dshHome) jobEnv.DSH_HOME = decl.runner.dshHome || jc.dshHome;
      const perm = decl.runner.permissionMode || (decl.runner.mode === 'plan' ? 'read-only' : decl.runner.mode === 'auto' ? 'danger-full-access' : 'workspace-write');
      spec = {
        bin: decl.runner.bin || jc.dshBin,
        args: ['--profile', decl.runner.profile || 'headless', '--json', '--permission-mode', perm, '--approval-policy', decl.runner.approvalPolicy || 'never', '-'],
        stdin: prompt,
        env: jobEnv,
      };
    } else if (decl.runner.driver === 'agy') {
      const args = ['--print', '--output-format', 'stream-json'];
      if (decl.runner.mode) args.push('--mode', decl.runner.mode);
      args.push(prompt);
      spec = { bin: decl.runner.bin || 'agy', args, stdin: undefined, env: jobEnv };
    } else {
      throw new Error(`Unsupported runner driver: ${decl.runner.driver}`);
    }
  } else {
    throw new Error(`Job "${jobName}" missing command or runner`);
  }

  const timeoutMs = decl.timeout
    ? parseDurationMs(String(decl.timeout).replace(/min$/i, 'm'))
    : 30 * 60_000;
  const startedAt = Date.now();
  const res = await runSubprocess({ ...spec, cwd: workdir, logFile, timeoutMs });
  const elapsedMs = Date.now() - startedAt;

  if (decl.report === 'stdout' && res.code === 0 && !fs.existsSync(reportFile) && fs.existsSync(logFile)) {
    const outText = fs.readFileSync(logFile, 'utf8').trim();
    if (outText) fs.writeFileSync(reportFile, `${outText}\n`);
  }

  let reportText = '';
  try { reportText = fs.readFileSync(reportFile, 'utf8').trim(); } catch {}

  if (res.code === 0 && typeof decl.onSuccess === 'function') {
    await decl.onSuccess({ runId, runDir, jobDir: job.dir, env: jobEnv, reportText });
  }

  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const summary = res.code === 0
    ? (reportText ? reportText.split('\n')[0].slice(0, 120) : 'ok (silent)')
    : `FAILED (exit=${res.code})`;
  fs.appendFileSync(path.join(job.dir, 'WORKLOG.md'), `- ${stamp} · \`${runId}\` · ${summary} (${elapsedMs}ms)\n`);

  if (decl.deliver === 'wecom') {
    if (res.code !== 0) {
      const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-600) : '';
      const msg = truncateUtf8Bytes(`[job:${jobName}] FAILED exit=${res.code}\n${tail}`, WECOM_MAX_BYTES);
      await pushWecom(msg, { homeDir: jc.homeDir, config: jc.config, env });
    } else if (reportText) {
      const msg = truncateUtf8Bytes(reportText, WECOM_MAX_BYTES);
      await pushWecom(msg, { homeDir: jc.homeDir, config: jc.config, env });
    }
  }

  rotateRuns(runsDir);
  return { jobName, runId, runDir, code: res.code, elapsedMs, reportBytes: reportText.length };
}

export async function fireJobTrigger(jobName, triggerIndex, opts = {}) {
  const env = { ...(opts.env ?? process.env) };
  const jc = resolveJobsConfig({ ...opts, env });
  const jobs = await loadJobs({ ...opts, env });
  const job = jobs.find((j) => j.name === jobName);
  if (!job || !job.decl) {
    throw new Error(job?.error ? `Job "${jobName}" invalid: ${job.error}` : `Job "${jobName}" not found under ${jc.dir}`);
  }
  const idx = Number(triggerIndex);
  const trigger = Array.isArray(job.decl.triggers) ? job.decl.triggers[idx] : undefined;
  if (!trigger) {
    throw new Error(`Trigger #${triggerIndex} not found on job "${jobName}"`);
  }

  const needsFunnel = Boolean(trigger.gate || trigger.cooldown || trigger.maxPerDay !== undefined || trigger.mode === 'single');
  if (!needsFunnel || !isCapabilityEnabled(jc.config, 'events', false)) {
    return execJob(jobName, { ...opts, env });
  }

  const now = opts.now ?? Date.now();
  const timeZone = resolveTimeZone({ config: jc.config, env });
  const resolvedDb = resolveEventsDbPath({ homeDir: jc.homeDir, config: jc.config, env });
  openEventsDb(resolvedDb).close();
  const ev = emitEvent(
    {
      type: `job.tick.${trigger.type || 'time'}`,
      source: `timer:${jobName}`,
      subject: trigger.subject || jobName,
      ts: now,
      data: { triggerIndex: idx, triggerType: trigger.type },
    },
    { homeDir: jc.homeDir, config: jc.config, env },
  );

  const bucket = {
    job,
    trigger,
    ruleIndex: idx,
    ruleKey: `${trigger.type}:${idx}`,
    batchedEvents: [ev],
    primaryEvent: ev,
  };
  const outcome = await evaluateBucket(resolvedDb, bucket, {
    dryRun: Boolean(opts.dryRun),
    now,
    env,
    timeZone,
    runner: (name, runOpts) => execJob(name, { ...opts, env, ...runOpts }),
  });
  return { jobName, triggerIndex: idx, ...outcome, code: outcome.exitCode ?? 0 };
}

function systemdQuote(value) {
  const s = String(value);
  return /[\s"'\\]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
}

function buildDesiredUnits({ jc, jobs, env }) {
  const eventsScript = path.resolve(import.meta.dirname, '..', 'events', 'events.mjs');
  const sessionImportScript = path.resolve(import.meta.dirname, '..', 'session', 'import.mjs');
  const jobsScript = path.resolve(import.meta.filename);
  const nodeBin = process.execPath;
  const configTz = typeof jc.config.timezone === 'string' ? jc.config.timezone.trim() : '';
  const desired = new Map();

  for (const job of jobs) {
    if (!job.decl || !job.enabled) continue;
    const decl = job.decl;
    const svcName = `fstack-job-${job.name}.service`;
    desired.set(svcName, `${MANAGED_HEADER}
[Unit]
Description=fstack job: ${job.name}
OnFailure=fstack-job-fail@%n.service

[Service]
Type=oneshot
WorkingDirectory=${decl.workdir ? expandHome(decl.workdir, env) : job.dir}
Environment=FSTACK_HOME=${jc.homeDir}
ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(jobsScript)} _exec ${job.name}
TimeoutStartSec=${decl.timeout || '30m'}
`);

    const triggers = Array.isArray(decl.triggers) ? decl.triggers : [];
    const timeEntries = triggers
      .map((t, idx) => ({ t, idx }))
      .filter(({ t }) => t && (t.type === 'cron' || t.type === 'every'));

    let timeOrdinal = 0;
    for (const { t, idx } of timeEntries) {
      const needsFire = Boolean(t.gate || t.cooldown || t.maxPerDay !== undefined || t.mode === 'single') || timeEntries.length > 1;
      let targetSvc = svcName;
      if (needsFire) {
        const fireSvcName = `fstack-job-${job.name}-t${idx}.service`;
        desired.set(fireSvcName, `${MANAGED_HEADER}
[Unit]
Description=fstack job trigger (${t.type}): ${job.name}#${idx}
OnFailure=fstack-job-fail@%n.service

[Service]
Type=oneshot
WorkingDirectory=${decl.workdir ? expandHome(decl.workdir, env) : job.dir}
Environment=FSTACK_HOME=${jc.homeDir}
ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(jobsScript)} _fire ${job.name} ${idx}
TimeoutStartSec=${decl.timeout || '30m'}
`);
        targetSvc = fireSvcName;
      }

      const timerName = timeOrdinal === 0
        ? `fstack-job-${job.name}.timer`
        : `fstack-job-${job.name}-t${idx}.timer`;
      timeOrdinal += 1;

      const timerSpecLines = t.type === 'cron'
        ? [
          `OnCalendar=${cronToOnCalendar(t.cron, t.timezone ?? configTz)}`,
          'Persistent=true',
        ]
        : [
          `OnBootSec=${t.bootDelay ? Math.max(1, Math.round(parseDurationMs(t.bootDelay) / 1000)) : 90}`,
          `OnUnitActiveSec=${Math.max(1, Math.round(parseDurationMs(t.every) / 1000))}s`,
          `AccuracySec=${t.accuracy ? Math.max(1, Math.round(parseDurationMs(t.accuracy) / 1000)) : 15}`,
          'Persistent=true',
        ];

      desired.set(timerName, `${MANAGED_HEADER}
[Unit]
Description=fstack job timer: ${job.name} (${t.type})

[Timer]
${timerSpecLines.join('\n')}
Unit=${targetSvc}

[Install]
WantedBy=timers.target
`);
    }
  }

  if (isCapabilityEnabled(jc.config, 'events', false)) {
    desired.set('fstack-event-dispatch.service', `${MANAGED_HEADER}
[Unit]
Description=fstack event bus dispatcher

[Service]
Type=oneshot
Environment=FSTACK_HOME=${jc.homeDir}
ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(eventsScript)} dispatch
Nice=10
IOSchedulingClass=idle
`);
    desired.set('fstack-event-dispatch.timer', `${MANAGED_HEADER}
[Unit]
Description=fstack event bus dispatch timer (every 60s)

[Timer]
OnBootSec=90
OnUnitActiveSec=60
AccuracySec=15
Persistent=true
Unit=fstack-event-dispatch.service

[Install]
WantedBy=timers.target
`);
  }

  const syncCfg = jc.config.session?.sync || {};
  if (
    isCapabilityEnabled(jc.config, 'session', false)
    && Array.isArray(syncCfg.sources)
    && syncCfg.sources.length > 0
    && Number(syncCfg.interval_minutes ?? 5) > 0
  ) {
    desired.set('fstack-sync-sessions.service', `${MANAGED_HEADER}
[Unit]
Description=fstack session ledger sync

[Service]
Type=oneshot
Environment=FSTACK_HOME=${jc.homeDir}
Environment=FSTACK_SESSION_SYNC_TIMER=1
ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(sessionImportScript)}
Nice=10
IOSchedulingClass=idle
`);
    desired.set('fstack-sync-sessions.timer', `${MANAGED_HEADER}
[Unit]
Description=fstack session ledger sync timer

[Timer]
OnBootSec=90
OnUnitActiveSec=60
AccuracySec=15
Persistent=true
Unit=fstack-sync-sessions.service

[Install]
WantedBy=timers.target
`);
  }

  if (desired.size > 0) {
    desired.set('fstack-job-fail@.service', `${MANAGED_HEADER}
[Unit]
Description=fstack job failure notice (%i)

[Service]
Type=oneshot
Environment=FSTACK_HOME=${jc.homeDir}
ExecStart=${systemdQuote(nodeBin)} ${systemdQuote(jobsScript)} _notify %i
`);
  }

  return desired;
}

function defaultRunSystemctl(args, { userMode = false } = {}) {
  const fullArgs = userMode ? ['--user', ...args] : args;
  try {
    const stdout = execFileSync('systemctl', fullArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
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

function isLegacyManagedName(name) {
  return (
    (name.startsWith('fstack-job-') && (name.endsWith('.service') || name.endsWith('.timer')))
    || name === 'fstack-event-dispatch.service'
    || name === 'fstack-event-dispatch.timer'
    || name === 'fstack-sync-sessions.service'
    || name === 'fstack-sync-sessions.timer'
  );
}

function collectExistingManagedUnits(unitDir, manifestPath) {
  const existing = new Set();
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (raw?.unitDir === path.resolve(unitDir) && Array.isArray(raw.units)) {
      for (const name of raw.units) {
        if (fs.existsSync(path.join(unitDir, name))) existing.add(name);
      }
    }
  } catch {}
  if (!fs.existsSync(unitDir)) return existing;
  for (const entry of fs.readdirSync(unitDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith('fstack-')) continue;
    if (existing.has(entry.name)) continue;
    const p = path.join(unitDir, entry.name);
    try {
      const content = fs.readFileSync(p, 'utf8');
      if (content.includes(MANAGED_HEADER) || isLegacyManagedName(entry.name)) {
        existing.add(entry.name);
      }
    } catch {}
  }
  return existing;
}

export async function syncJobUnits({
  homeDir,
  config,
  env = process.env,
  jobsDir,
  unitDir,
  dryRun = false,
  activate,
  runSystemctl,
} = {}) {
  const jc = resolveJobsConfig({ homeDir, config, env, jobsDir });
  const targetUnitDir = path.resolve(expandHome(unitDir || resolveDefaultUnitDir(env), env));
  if (!dryRun && !unitDir && process.platform !== 'linux') {
    throw new Error('fstack jobs sync requires Linux systemd (pass --dry-run to preview units or use "fstack jobs run <name>")');
  }

  const jobs = await loadJobs({ homeDir, config, env, jobsDir });
  const desired = buildDesiredUnits({ jc, jobs, env });
  const manifestPath = path.join(jc.homeDir, 'data', 'managed-units.json');
  const existing = collectExistingManagedUnits(targetUnitDir, manifestPath);

  const created = [];
  const updated = [];
  const unchanged = [];
  const removed = [];

  for (const [name, content] of desired.entries()) {
    const filePath = path.join(targetUnitDir, name);
    if (!fs.existsSync(filePath)) {
      created.push(filePath);
    } else {
      const prev = fs.readFileSync(filePath, 'utf8');
      if (prev === content) unchanged.push(filePath);
      else updated.push(filePath);
    }
  }

  for (const name of [...existing].sort()) {
    if (!desired.has(name)) {
      removed.push(path.join(targetUnitDir, name));
    }
  }

  const shouldActivate = !dryRun && (activate ?? (!unitDir && process.platform === 'linux'));
  const userMode = targetUnitDir === path.resolve(path.join(userHomeDir(env), '.config', 'systemd', 'user'));
  const systemctl = runSystemctl ?? ((args) => defaultRunSystemctl(args, { userMode }));
  const systemdActions = [];

  if (!dryRun) {
    if (shouldActivate) {
      for (const filePath of removed) {
        const unit = path.basename(filePath);
        if (!unit.includes('@.')) {
          systemctl(['stop', unit]);
          systemctl(['disable', unit]);
          systemdActions.push(`stop+disable:${unit}`);
        }
      }
    }

    for (const filePath of removed) {
      try { fs.unlinkSync(filePath); } catch {}
    }

    if (created.length > 0 || updated.length > 0) {
      fs.mkdirSync(targetUnitDir, { recursive: true });
      for (const filePath of [...created, ...updated]) {
        const name = path.basename(filePath);
        fs.writeFileSync(filePath, desired.get(name));
      }
    }

    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, `${JSON.stringify({ unitDir: targetUnitDir, units: [...desired.keys()].sort() }, null, 2)}\n`);

    if (shouldActivate && (created.length > 0 || updated.length > 0 || removed.length > 0)) {
      systemctl(['daemon-reload']);
      systemdActions.push('daemon-reload');
      for (const name of desired.keys()) {
        if (name.endsWith('.timer')) {
          systemctl(['enable', '--now', name]);
          systemdActions.push(`enable:${name}`);
        }
      }
    }
  }

  const written = [...created, ...updated, ...unchanged];
  return {
    unitDir: targetUnitDir,
    dryRun,
    jobs: jobs.filter((j) => j.decl && j.enabled).map((j) => j.name),
    written,
    created,
    updated,
    unchanged,
    removed,
    systemdActions,
  };
}

export async function setJobDisabled(jobName, disabled, opts = {}) {
  const jc = resolveJobsConfig(opts);
  assertCapabilityEnabled(jc.config, 'jobs', false);
  const jobDir = path.join(jc.dir, jobName);
  if (!fs.existsSync(jobDir)) {
    throw new Error(`Job "${jobName}" not found under ${jc.dir}`);
  }
  const marker = path.join(jobDir, '.disabled');
  if (disabled) {
    fs.writeFileSync(marker, `disabled at ${new Date().toISOString()}\n`);
  } else if (fs.existsSync(marker)) {
    fs.unlinkSync(marker);
  }
  const syncRes = await syncJobUnits(opts);
  const jobs = await loadJobs(opts);
  const updatedJob = jobs.find((j) => j.name === jobName);
  return {
    jobName,
    enabled: Boolean(updatedJob?.enabled),
    hardcodedDisabled: !disabled && updatedJob?.decl?.enabled === false,
    sync: syncRes,
  };
}

export async function removeJob(jobName, opts = {}) {
  const jc = resolveJobsConfig(opts);
  assertCapabilityEnabled(jc.config, 'jobs', false);
  const jobDir = path.join(jc.dir, jobName);
  if (!fs.existsSync(jobDir)) {
    throw new Error(`Job "${jobName}" not found under ${jc.dir}`);
  }
  if (!opts.yes) {
    throw new Error(`Refusing to delete ${jobDir} without --yes (use "fstack jobs disable ${jobName}" to keep files and recycle systemd units only)`);
  }
  if (!opts.dryRun) {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
  const syncRes = await syncJobUnits(opts);
  return { jobName, removedDir: jobDir, dryRun: Boolean(opts.dryRun), sync: syncRes };
}

function summarizeTriggers(decl) {
  const triggers = Array.isArray(decl?.triggers) ? decl.triggers : [];
  return triggers.map((t) => {
    if (!t || typeof t !== 'object') return 'invalid';
    if (t.type === 'cron') return `cron(${t.cron}${t.gate ? '+gate' : ''})`;
    if (t.type === 'every') return `every(${t.every}${t.gate ? '+gate' : ''})`;
    if (t.type === 'event') return `event(${t.event}${t.debounce ? `,debounce=${t.debounce}` : ''})`;
    return String(t.type || 'unknown');
  });
}

export async function runJobsCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage:',
      '  fstack jobs list [--jobs-dir dir] [--json]',
      '  fstack jobs status [--jobs-dir dir] [--unit-dir dir] [--json]',
      '  fstack jobs run <name> [--jobs-dir dir] [--json]',
      '  fstack jobs sync [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--no-activate] [--json]',
      '  fstack jobs disable <name> [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]',
      '  fstack jobs enable <name> [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]',
      '  fstack jobs remove <name> --yes [--unit-dir dir] [--jobs-dir dir] [--dry-run] [--json]',
    ].join('\n') + '\n');
    return 0;
  }

  const flags = { _: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--dry-run' || a === '--yes' || a === '--no-activate') flags[a.slice(2)] = true;
    else if (a === '--unit-dir' || a === '--jobs-dir') flags[a.slice(2)] = argv[++i];
    else if (a.startsWith('-')) { process.stderr.write(`Unknown flag: ${a}\n`); return 2; }
    else flags._.push(a);
  }

  const env = deps.env ?? process.env;
  const baseOpts = {
    homeDir: deps.homeDir,
    env,
    jobsDir: flags['jobs-dir'],
    unitDir: flags['unit-dir'],
    dryRun: Boolean(flags['dry-run']),
    activate: flags['no-activate'] ? false : deps.activate,
    runSystemctl: deps.runSystemctl,
  };

  try {
    if (sub === 'list' || sub === 'status') {
      const jobs = await loadJobs(baseOpts);
      const rows = jobs.map((j) => ({
        name: j.name,
        enabled: j.enabled,
        disabledByMarker: j.disabledByMarker,
        triggers: summarizeTriggers(j.decl),
        error: j.error ?? null,
      }));
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ jobs: rows }, null, 2)}\n`);
      } else {
        for (const r of rows) {
          const state = r.enabled ? 'enabled' : (r.disabledByMarker ? 'disabled(marker)' : 'disabled');
          process.stdout.write(`- ${r.name} · ${state} · ${r.triggers.join(', ') || r.error || '-'}\n`);
        }
      }
      return 0;
    }

    if (sub === 'run' || sub === '_exec') {
      const name = flags._[0];
      if (!name) { process.stderr.write('Usage: fstack jobs run <name>\n'); return 2; }
      const res = await execJob(name, baseOpts);
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`Job ${res.jobName} (${res.runId}) exit=${res.code} (${res.elapsedMs}ms, report=${res.reportBytes}B)\n`);
      return res.code === 0 ? 0 : 1;
    }

    if (sub === '_fire') {
      const [name, idxRaw] = flags._;
      if (!name || idxRaw === undefined) { process.stderr.write('Usage: fstack jobs _fire <name> <triggerIndex>\n'); return 2; }
      const res = await fireJobTrigger(name, Number(idxRaw), baseOpts);
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.code === 0 ? 0 : 1;
    }

    if (sub === '_notify') {
      const unit = flags._[0] || 'unknown';
      await pushWecom(`[fstack] systemd unit failed: ${unit}`, baseOpts);
      return 0;
    }

    if (sub === 'sync') {
      const res = await syncJobUnits(baseOpts);
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        process.stdout.write(`${res.dryRun ? '[dry-run] ' : ''}Sync (${res.unitDir}): ${res.created.length} created, ${res.updated.length} updated, ${res.unchanged.length} unchanged, ${res.removed.length} removed\n`);
        for (const f of res.created) process.stdout.write(`  + ${f}\n`);
        for (const f of res.updated) process.stdout.write(`  ~ ${f}\n`);
        for (const f of res.removed) process.stdout.write(`  - ${f}\n`);
      }
      return 0;
    }

    if (sub === 'disable' || sub === 'enable') {
      const name = flags._[0];
      if (!name) { process.stderr.write(`Usage: fstack jobs ${sub} <name>\n`); return 2; }
      const res = await setJobDisabled(name, sub === 'disable', baseOpts);
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else {
        process.stdout.write(`Job ${name}: ${res.enabled ? 'enabled' : 'disabled'} (sync: +${res.sync.created.length}/-${res.sync.removed.length})\n`);
        if (res.hardcodedDisabled) process.stdout.write(`Note: ${name}/job.* still sets enabled: false\n`);
      }
      return 0;
    }

    if (sub === 'remove') {
      const name = flags._[0];
      if (!name) { process.stderr.write('Usage: fstack jobs remove <name> --yes\n'); return 2; }
      const res = await removeJob(name, { ...baseOpts, yes: Boolean(flags.yes) });
      if (flags.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`${res.dryRun ? '[dry-run] Would remove' : 'Removed'} ${res.removedDir} (units removed: ${res.sync.removed.length})\n`);
      return 0;
    }

    process.stderr.write(`Unknown subcommand: ${sub}\n`);
    return 2;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runJobsCli();
}
