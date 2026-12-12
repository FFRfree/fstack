import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REPO_ROOT,
  dayInTimeZone,
  expandHome,
  formatTimestamp,
  isCapabilityEnabled,
  isCliMain,
  loadConfig,
  loadDotEnv,
  loadEnv,
  parseDurationMs,
  resolveHome,
  resolveTimeZone,
  startOfDayInTimeZone,
} from '../capabilities/core/env.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-env-test-'));
}

test('resolveHome respects FSTACK_HOME and falls back to ~/.fstack', () => {
  assert.equal(
    resolveHome({ HOME: '/tmp/u1' }),
    path.join('/tmp/u1', '.fstack'),
  );
  assert.equal(
    resolveHome({ HOME: '/tmp/u1', FSTACK_HOME: '/tmp/custom-fstack' }),
    path.resolve('/tmp/custom-fstack'),
  );
  assert.equal(
    resolveHome({ HOME: '/tmp/u1', FSTACK_HOME: '~/my-fstack' }),
    path.join('/tmp/u1', 'my-fstack'),
  );
});

test('expandHome expands tilde paths using provided HOME', () => {
  assert.equal(expandHome('~/.config/foo', { HOME: '/tmp/alice' }), path.join('/tmp/alice', '.config/foo'));
  assert.equal(expandHome('~', { HOME: '/tmp/alice' }), '/tmp/alice');
  assert.equal(expandHome('/var/log/app.log', { HOME: '/tmp/alice' }), '/var/log/app.log');
});

test('loadConfig returns safe defaults when config.json does not exist', () => {
  const dir = makeTmpDir();
  try {
    const cfg = loadConfig({ homeDir: dir });
    assert.equal(cfg._meta.exists, false);
    assert.deepEqual(cfg.expose_playbooks, []);
    assert.equal(cfg.web.key_env, 'EXA_API_KEY');
    assert.equal(cfg.bm.default_domain, 'general');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig merges user config.json with defaults and throws on invalid JSON', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        capabilities: { web: { exa: true, opencli: false }, wecom: false },
        expose_playbooks: ['doctor'],
        web: { search: { num_results: 8 } },
      }),
    );
    const cfg = loadConfig({ homeDir: dir });
    assert.equal(cfg._meta.exists, true);
    assert.equal(cfg.capabilities.web.exa, true);
    assert.equal(cfg.capabilities.wecom, false);
    assert.equal(cfg.web.search.num_results, 8);
    assert.equal(cfg.web.search.type, 'auto');
    assert.deepEqual(cfg.expose_playbooks, ['doctor']);

    fs.writeFileSync(path.join(dir, 'config.json'), '{bad-json');
    assert.throws(() => loadConfig({ homeDir: dir }), /Invalid JSON/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadEnv parses .env and config.env_file without overwriting existing env vars', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(
      path.join(dir, '.env'),
      [
        '# comment',
        'PRIMARY_KEY="from-primary"',
        "SINGLE_QUOTED='hello world'",
        'OVERRIDE_TEST=from-dotenv',
        'export EXPORTED_KEY=exp123',
      ].join('\n'),
    );
    const extraEnv = path.join(dir, 'extra.env');
    fs.writeFileSync(extraEnv, 'PRIMARY_KEY=from-extra\nEXTRA_ONLY=extra-val\n');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ env_file: extraEnv }));

    const targetEnv = { HOME: dir, FSTACK_HOME: dir, OVERRIDE_TEST: 'real-env-value' };
    const res = loadEnv({ env: targetEnv });
    assert.equal(res.loaded, 4);
    assert.equal(targetEnv.OVERRIDE_TEST, 'real-env-value');
    assert.equal(targetEnv.PRIMARY_KEY, 'from-primary');
    assert.equal(targetEnv.SINGLE_QUOTED, 'hello world');
    assert.equal(targetEnv.EXPORTED_KEY, 'exp123');
    assert.equal(targetEnv.EXTRA_ONLY, 'extra-val');
    assert.equal(loadDotEnv(path.join(dir, 'nonexistent.env'), targetEnv), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('timezone and duration helpers honor explicit config/IANA timezones', () => {
  assert.equal(resolveTimeZone({ config: { timezone: 'Asia/Shanghai' }, env: {} }), 'Asia/Shanghai');
  assert.equal(resolveTimeZone({ config: { timezone: '' }, env: { FSTACK_TIMEZONE: 'America/New_York' } }), 'America/New_York');
  assert.equal(resolveTimeZone({ config: { timezone: 'Invalid/Zone' }, env: { TZ: 'UTC' } }), 'UTC');

  // 2026-12-12T17:00:00Z == 2026-12-13 01:00 +08:00
  const ts = Date.UTC(2026, 11, 12, 17, 0, 0);
  assert.equal(formatTimestamp(ts, { timeZone: 'Asia/Shanghai', withYear: true }), '2026-12-13 01:00 +08:00');
  assert.equal(formatTimestamp(ts, { timeZone: 'UTC', withYear: true }), '2026-12-12 17:00 +00:00');
  assert.equal(dayInTimeZone(ts, { timeZone: 'Asia/Shanghai' }), '2026-12-13');
  assert.equal(dayInTimeZone(ts, { timeZone: 'UTC' }), '2026-12-12');
  assert.equal(startOfDayInTimeZone(ts, { timeZone: 'Asia/Shanghai' }), Date.UTC(2026, 11, 12, 16, 0, 0));
  assert.equal(startOfDayInTimeZone(ts, { timeZone: 'UTC' }), Date.UTC(2026, 11, 12, 0, 0, 0));

  assert.equal(parseDurationMs('500ms'), 500);
  assert.equal(parseDurationMs('2m'), 120_000);
  assert.throws(() => parseDurationMs('bad'), /Invalid duration/);
});

test('isCapabilityEnabled handles booleans and nested capability objects', () => {
  const cfg = {
    capabilities: {
      web: { exa: true, opencli: false },
      bm: true,
      wecom: false,
    },
  };
  assert.equal(isCapabilityEnabled(cfg, 'web.exa'), true);
  assert.equal(isCapabilityEnabled(cfg, 'web.opencli'), false);
  assert.equal(isCapabilityEnabled(cfg, 'web'), true);
  assert.equal(isCapabilityEnabled(cfg, 'bm'), true);
  assert.equal(isCapabilityEnabled(cfg, 'wecom'), false);
  assert.equal(isCapabilityEnabled(cfg, 'session'), false);
});

test('isCliMain resolves symlinks on argv[1] and target file', () => {
  const dir = makeTmpDir();
  try {
    const target = path.join(dir, 'real.mjs');
    const link = path.join(dir, 'alias.mjs');
    fs.writeFileSync(target, '// entry');
    fs.symlinkSync(target, link);

    assert.equal(isCliMain(target, link), true);
    assert.equal(isCliMain(target, target), true);
    assert.equal(isCliMain(target, path.join(dir, 'other.mjs')), false);
    assert.equal(isCliMain(target, undefined), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
