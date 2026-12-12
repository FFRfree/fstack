import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dispatchEvents, emitEvent, listEvents, matchEventType, parseDurationMs } from '../capabilities/events/events.mjs';
import {
  MANAGED_HEADER,
  cronToOnCalendar,
  execJob,
  fireJobTrigger,
  loadJobs,
  removeJob,
  setJobDisabled,
  syncJobUnits,
} from '../capabilities/jobs/jobs.mjs';

test('events emit, list, wildcard match, debounce, cooldown, gate, and execute job with unified triggers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-events-jobs-test-'));
  try {
    const dbPath = path.join(dir, 'events.db');
    const jobsDir = path.join(dir, 'jobs');
    const jobDir = path.join(jobsDir, 'sample-job');
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        capabilities: { events: true, jobs: true, session: true },
        timezone: 'Asia/Shanghai',
        session: { sync: { sources: ['dsh'], interval_minutes: 5 } },
      }),
    );
    fs.writeFileSync(
      path.join(jobDir, 'job.mjs'),
      `export default {
        name: 'sample-job',
        triggers: [
          { type: 'cron', cron: '0 4 * * 1' },
          {
            type: 'event',
            event: 'bm.mutated',
            subject: 'general',
            debounce: '2m',
            cooldown: '5m',
            filter: (ev) => String(ev.data?.detail || '').includes('ops/friction'),
            gate: ({ batchedEvents }) => ({ fire: batchedEvents.length >= 1, reason: 'ok', context: { count: batchedEvents.length } }),
          },
        ],
        command: 'echo "ran ok"',
        report: 'stdout',
        deliver: 'none',
        enabled: true,
      };`,
    );

    assert.equal(parseDurationMs('2m'), 120_000);
    assert.equal(matchEventType('bm.*', 'bm.mutated'), true);
    assert.equal(cronToOnCalendar('0 4 * * 1'), 'Mon *-*-* 04:00:00');
    assert.equal(cronToOnCalendar('0 4 * * 1', 'Asia/Shanghai'), 'Mon *-*-* 04:00:00 Asia/Shanghai');

    const loaded = await loadJobs({ homeDir: dir, jobsDir });
    assert.equal(loaded.length, 1);

    const t0 = 1_700_000_000_000;
    const ev = emitEvent(
      { type: 'bm.mutated', source: 'fstack:bm', subject: 'general', ts: t0, data: { detail: 'ops/friction +1' } },
      { dbPath, homeDir: dir },
    );
    assert.equal(listEvents({ dbPath, homeDir: dir }).length, 1);
    assert.equal(ev.type, 'bm.mutated');

    // Before debounce window expires: should not fire yet
    const early = await dispatchEvents({ dbPath, homeDir: dir, jobsDir, now: t0 + 30_000, env: {} });
    assert.equal(early.scannedEvents, 1);
    assert.equal(early.maturedBuckets, 0);

    // After debounce window (2m): fires sample-job
    const ready = await dispatchEvents({ dbPath, homeDir: dir, jobsDir, now: t0 + 130_000, env: {} });
    assert.equal(ready.maturedBuckets, 1);
    assert.equal(ready.actions.length, 1);
    assert.equal(ready.actions[0].verdict, 'fired');
    assert.equal(ready.actions[0].exitCode, 0);

    // Direct execJob + unit sync (includes built-in event-dispatch and sync-sessions units)
    const direct = await execJob('sample-job', { homeDir: dir, jobsDir, env: {} });
    assert.equal(direct.code, 0);

    const unitOut = path.join(dir, 'units');
    const systemctlCalls = [];
    const runSystemctl = (args) => {
      systemctlCalls.push(args);
      return { ok: true, stdout: '', stderr: '', code: 0 };
    };
    const synced = await syncJobUnits({ homeDir: dir, jobsDir, unitDir: unitOut, activate: true, runSystemctl });
    assert.equal(synced.jobs.includes('sample-job'), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.service')), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.timer')), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-event-dispatch.service')), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-event-dispatch.timer')), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-sync-sessions.service')), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-sync-sessions.timer')), true);
    assert.match(fs.readFileSync(path.join(unitOut, 'fstack-job-sample-job.timer'), 'utf8'), /Mon \*-\*-\* 04:00:00 Asia\/Shanghai/);
    assert.match(fs.readFileSync(path.join(unitOut, 'fstack-job-sample-job.service'), 'utf8'), new RegExp(MANAGED_HEADER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(systemctlCalls.some((a) => a[0] === 'daemon-reload'), true);
    assert.equal(systemctlCalls.some((a) => a[0] === 'enable' && a[2] === 'fstack-event-dispatch.timer'), true);

    // Unrelated user unit is never touched by reconcile
    const customUnit = path.join(unitOut, 'custom-user.service');
    fs.writeFileSync(customUnit, '[Unit]\nDescription=custom\n');

    // Disable recycles systemd units but keeps job directory intact
    const dis = await setJobDisabled('sample-job', true, { homeDir: dir, jobsDir, unitDir: unitOut, activate: true, runSystemctl });
    assert.equal(dis.enabled, false);
    assert.equal(fs.existsSync(jobDir), true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.service')), false);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.timer')), false);
    assert.equal(systemctlCalls.some((a) => a[0] === 'stop' && a[1] === 'fstack-job-sample-job.timer'), true);
    assert.equal(systemctlCalls.some((a) => a[0] === 'disable' && a[1] === 'fstack-job-sample-job.timer'), true);
    assert.equal(fs.existsSync(customUnit), true);

    // Re-enable restores systemd units
    const en = await setJobDisabled('sample-job', false, { homeDir: dir, jobsDir, unitDir: unitOut, activate: true, runSystemctl });
    assert.equal(en.enabled, true);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.timer')), true);

    // Remove requires --yes, then deletes directory and recycles units
    await assert.rejects(() => removeJob('sample-job', { homeDir: dir, jobsDir, unitDir: unitOut }), /--yes/);
    const rem = await removeJob('sample-job', { homeDir: dir, jobsDir, unitDir: unitOut, yes: true, activate: true, runSystemctl });
    assert.equal(fs.existsSync(jobDir), false);
    assert.equal(fs.existsSync(path.join(unitOut, 'fstack-job-sample-job.service')), false);
    assert.equal(rem.sync.removed.some((p) => p.endsWith('fstack-job-sample-job.timer')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cron/every triggers support inline gate via fireJobTrigger without -tick.service', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-fire-test-'));
  try {
    const jobsDir = path.join(dir, 'jobs');
    const jobDir = path.join(jobsDir, 'gated-job');
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { events: true, jobs: true } }));
    fs.writeFileSync(
      path.join(jobDir, 'job.mjs'),
      `export default {
        name: 'gated-job',
        triggers: [
          { type: 'every', every: '5m', mode: 'single', gate: ({ env }) => ({ fire: env.ALLOW_FIRE === '1', reason: env.ALLOW_FIRE === '1' ? 'allowed' : 'blocked' }) },
        ],
        command: 'echo "fired"',
        report: 'stdout',
      };`,
    );

    const blocked = await fireJobTrigger('gated-job', 0, { homeDir: dir, jobsDir, env: { ALLOW_FIRE: '0' } });
    assert.equal(blocked.verdict, 'rejected');
    assert.equal(fs.existsSync(path.join(jobDir, 'runs')), false);

    const allowed = await fireJobTrigger('gated-job', 0, { homeDir: dir, jobsDir, env: { ALLOW_FIRE: '1' } });
    assert.equal(allowed.verdict, 'fired');
    assert.equal(allowed.code, 0);

    const unitOut = path.join(dir, 'units');
    await syncJobUnits({ homeDir: dir, jobsDir, unitDir: unitOut, activate: false });
    const timerTxt = fs.readFileSync(path.join(unitOut, 'fstack-job-gated-job.timer'), 'utf8');
    const fireSvcTxt = fs.readFileSync(path.join(unitOut, 'fstack-job-gated-job-t0.service'), 'utf8');
    assert.match(timerTxt, /OnUnitActiveSec=300s/);
    assert.match(timerTxt, /Unit=fstack-job-gated-job-t0\.service/);
    assert.match(fireSvcTxt, /_fire gated-job 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
