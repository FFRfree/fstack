import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { runDoctor } from '../capabilities/ops/doctor.mjs';
import { syncLinks } from '../capabilities/ops/link.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-ops-test-'));
}

test('syncLinks detects existing harnesses, ignores missing ones, and preserves unrelated symlinks', () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  try {
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(
      path.join(fstackHome, 'config.json'),
      JSON.stringify({ expose_playbooks: ['doctor'] }),
    );

    // Existing unrelated skill symlink must remain untouched
    const existingTarget = path.join(root, 'existing-skill');
    fs.mkdirSync(existingTarget, { recursive: true });
    const unrelatedLink = path.join(home, '.agents', 'skills', 'keep-me');
    fs.symlinkSync(existingTarget, unrelatedLink, 'dir');

    const env = { HOME: home, FSTACK_HOME: fstackHome };

    const dry = syncLinks({ env, dryRun: true });
    assert.deepEqual(dry.harnesses.map((h) => h.name), ['agents', 'gemini']);
    assert.equal(dry.actions.every((a) => a.status === 'missing'), true);
    assert.equal(fs.existsSync(path.join(home, '.agents', 'skills', 'fstack')), false);

    const checkBefore = syncLinks({ env, check: true });
    assert.equal(checkBefore.hasIssues, true);

    const applied = syncLinks({ env });
    assert.equal(applied.hasIssues, false);
    assert.equal(fs.realpathSync(path.join(home, '.agents', 'skills', 'fstack')), REPO_ROOT);
    assert.equal(
      fs.realpathSync(path.join(home, '.gemini', 'config', 'skills', 'fstack-doctor')),
      path.join(REPO_ROOT, 'playbooks', 'doctor'),
    );
    assert.equal(fs.lstatSync(unrelatedLink).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(unrelatedLink), existingTarget);

    // Idempotent check after apply
    const checkAfter = syncLinks({ env, check: true });
    assert.equal(checkAfter.hasIssues, false);
    assert.equal(checkAfter.actions.every((a) => a.status === 'ok'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncLinks repairs broken and drifted symlinks', () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  try {
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({ expose_playbooks: [] }));

    const wrongTarget = path.join(root, 'wrong');
    fs.mkdirSync(wrongTarget, { recursive: true });
    const linkPath = path.join(home, '.claude', 'skills', 'fstack');
    fs.symlinkSync(wrongTarget, linkPath, 'dir');

    const env = { HOME: home, FSTACK_HOME: fstackHome };
    assert.equal(syncLinks({ env, check: true }).hasIssues, true);

    const repaired = syncLinks({ env });
    assert.equal(repaired.hasIssues, false);
    assert.equal(repaired.actions[0].status, 'repaired');
    assert.equal(fs.realpathSync(linkPath), REPO_ROOT);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runDoctor passes cleanly in minimal unconfigured $FSTACK_HOME (all optional capabilities skipped)', async () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'empty-fstack');
  try {
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    const env = { HOME: home, FSTACK_HOME: fstackHome, PATH: process.env.PATH };

    const report = await runDoctor({ env, fix: false });
    assert.equal(report.checks.find((c) => c.name === 'home').status, 'WARN');
    assert.equal(report.checks.find((c) => c.name === 'links').status, 'FAIL');
    for (const cap of ['web.exa', 'web.opencli', 'bm', 'session', 'wecom', 'browser']) {
      assert.equal(report.checks.find((c) => c.name === cap).status, 'SKIP');
    }

    const fixedReport = await runDoctor({ env, fix: true });
    assert.equal(fixedReport.ok, true);
    assert.equal(fixedReport.checks.find((c) => c.name === 'home').status, 'OK');
    assert.equal(fixedReport.checks.find((c) => c.name === 'links').status, 'OK');
    for (const cap of ['web.exa', 'web.opencli', 'bm', 'session', 'wecom', 'browser']) {
      assert.equal(fixedReport.checks.find((c) => c.name === cap).status, 'SKIP');
    }

    // Re-running without --fix must now be completely green and idempotent
    const secondCheck = await runDoctor({ env, fix: false });
    assert.equal(secondCheck.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runDoctor checks enabled capabilities with mocked external dependencies', async () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  try {
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    const dbPath = path.join(fstackHome, 'sessions.db');
    fs.writeFileSync(dbPath, 'placeholder');
    const fakeBm = path.join(root, 'bm');
    fs.writeFileSync(fakeBm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(fstackHome, '.env'), 'EXA_API_KEY=test-key-123456\n');
    fs.writeFileSync(
      path.join(fstackHome, 'config.json'),
      JSON.stringify({
        capabilities: { web: { exa: true, opencli: true }, bm: true, session: true, wecom: true, browser: true },
        expose_playbooks: ['doctor'],
        bm: { command: fakeBm },
        session: { db_path: dbPath },
        wecom: { hook_url: 'http://127.0.0.1:18640/' },
      }),
    );

    const report = await runDoctor({
      env: { HOME: home, FSTACK_HOME: fstackHome, PATH: process.env.PATH },
      fix: true,
      deps: {
        findExecutable: (cmd) => (cmd === 'opencli' ? '/usr/bin/opencli' : (cmd === 'playwright-cli' ? '/usr/bin/playwright-cli' : (cmd === fakeBm ? fakeBm : null))),
        runCmd: (_cmd, args) => (args?.[0] === '--version'
          ? { ok: true, stdout: '0.1.26\n', stderr: '', code: 0 }
          : { ok: true, stdout: '[OK] Connectivity: connected', stderr: '', code: 0 }),
        openSqliteReadOnly: async () => ({ sessions: 42 }),
        checkHttp: async () => ({ ok: true, status: 200 }),
      },
    });
    assert.equal(report.ok, true);
    for (const name of ['node', 'home', 'links', 'web.exa', 'web.opencli', 'bm', 'session', 'wecom', 'browser']) {
      assert.equal(report.checks.find((c) => c.name === name).status, 'OK', `${name} should be OK`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runDoctor --fix creates and repairs ~/.local/bin/fstack symlink without overwriting conflicts', async () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  const localBinDir = path.join(home, '.local', 'bin');
  const cliLink = path.join(localBinDir, 'fstack');
  const expectedTarget = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
  try {
    fs.mkdirSync(home, { recursive: true });
    // Case 1: missing ~/.local/bin/fstack with ~/.local/bin in PATH -> --fix creates symlink and reports OK
    const envWithLocalBin = { HOME: home, FSTACK_HOME: fstackHome, PATH: `${localBinDir}${path.delimiter}/usr/bin` };
    const before = await runDoctor({ env: envWithLocalBin, fix: false });
    const cliBefore = before.checks.find((c) => c.name === 'fstack-cli');
    assert.equal(cliBefore.status, 'WARN');
    assert.match(cliBefore.detail, /--fix/);

    const afterFix = await runDoctor({ env: envWithLocalBin, fix: true });
    assert.equal(afterFix.fixed.includes(cliLink), true);
    assert.equal(fs.lstatSync(cliLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(cliLink), expectedTarget);
    const cliAfter = afterFix.checks.find((c) => c.name === 'fstack-cli');
    assert.equal(cliAfter.status, 'OK');
    assert.match(cliAfter.detail, /created/);

    // Case 2: drifted symlink gets repaired by --fix
    fs.unlinkSync(cliLink);
    fs.symlinkSync(path.join(root, 'nonexistent-target'), cliLink);
    const drifted = await runDoctor({ env: envWithLocalBin, fix: false });
    assert.equal(drifted.checks.find((c) => c.name === 'fstack-cli').status, 'WARN');
    assert.match(drifted.checks.find((c) => c.name === 'fstack-cli').detail, /broken/);

    const repaired = await runDoctor({ env: envWithLocalBin, fix: true });
    assert.equal(repaired.fixed.includes(cliLink), true);
    assert.equal(fs.realpathSync(cliLink), expectedTarget);
    assert.equal(repaired.checks.find((c) => c.name === 'fstack-cli').status, 'OK');
    assert.match(repaired.checks.find((c) => c.name === 'fstack-cli').detail, /repaired/);

    // Case 3: non-symlink conflict is left untouched and reported with actionable hint
    fs.unlinkSync(cliLink);
    fs.writeFileSync(cliLink, '#!/bin/sh\necho custom\n', { mode: 0o755 });
    const conflictReport = await runDoctor({ env: envWithLocalBin, fix: true });
    assert.equal(conflictReport.fixed.includes(cliLink), false);
    assert.equal(fs.lstatSync(cliLink).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(cliLink, 'utf8'), '#!/bin/sh\necho custom\n');
    const cliConflict = conflictReport.checks.find((c) => c.name === 'fstack-cli');
    assert.equal(cliConflict.status, 'WARN');
    assert.match(cliConflict.detail, /not a symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runDoctor gives actionable FAIL hints and distinguishes disabled vs not configured SKIP checks', async () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(
      path.join(fstackHome, 'config.json'),
      JSON.stringify({
        capabilities: {
          web: { exa: false },
          bm: false,
          wecom: true,
          cpr: true,
          dashboard: true,
          jobs: true,
        },
        wecom: { hook_url: 'http://127.0.0.1:18640/' },
      }),
    );

    const report = await runDoctor({
      env: { HOME: home, FSTACK_HOME: fstackHome, PATH: '/usr/bin' },
      fix: false,
      deps: {
        checkHttp: async () => ({ ok: false, error: 'connect ECONNREFUSED' }),
      },
    });
    assert.equal(report.ok, false);

    const wecom = report.checks.find((c) => c.name === 'wecom');
    assert.equal(wecom.status, 'FAIL');
    assert.match(wecom.detail, /capabilities\.wecom=false/);

    const cpr = report.checks.find((c) => c.name === 'cpr');
    assert.equal(cpr.status, 'FAIL');
    assert.match(cpr.detail, /fstack cpr serve/);

    const dashboard = report.checks.find((c) => c.name === 'dashboard');
    assert.equal(dashboard.status, 'FAIL');
    assert.match(dashboard.detail, /fstack dashboard/);

    const jobs = report.checks.find((c) => c.name === 'jobs');
    assert.equal(jobs.status, 'FAIL');
    assert.match(jobs.detail, /jobs\.dir in config\.json/);

    // Explicitly false vs omitted in config.capabilities
    const exa = report.checks.find((c) => c.name === 'web.exa');
    assert.equal(exa.status, 'SKIP');
    assert.match(exa.detail, /disabled in config/);

    const bm = report.checks.find((c) => c.name === 'bm');
    assert.equal(bm.status, 'SKIP');
    assert.match(bm.detail, /disabled in config/);

    const opencli = report.checks.find((c) => c.name === 'web.opencli');
    assert.equal(opencli.status, 'SKIP');
    assert.match(opencli.detail, /not configured in config\.json/);

    const session = report.checks.find((c) => c.name === 'session');
    assert.equal(session.status, 'SKIP');
    assert.match(session.detail, /not configured in config\.json/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncLinks supports codex and hermes harness targets', () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack');
  try {
    fs.mkdirSync(path.join(home, '.codex', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(home, '.hermes', 'skills'), { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({ expose_playbooks: ['doctor'] }));

    const applied = syncLinks({ env: { HOME: home, FSTACK_HOME: fstackHome } });
    assert.equal(applied.hasIssues, false);
    assert.deepEqual(applied.harnesses.map((h) => h.name), ['codex', 'hermes']);
    assert.equal(fs.realpathSync(path.join(home, '.codex', 'skills', 'fstack')), REPO_ROOT);
    assert.equal(fs.realpathSync(path.join(home, '.hermes', 'skills', 'fstack-doctor')), path.join(REPO_ROOT, 'playbooks', 'doctor'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('syncLinks treats self-hosted repoRoot inside a harness skills dir as ok rather than conflict', () => {
  const root = makeTmpDir();
  const home = path.join(root, 'home');
  const fstackHome = path.join(root, 'fstack-home');
  const selfRepo = path.join(home, '.agents', 'skills', 'fstack');
  try {
    fs.mkdirSync(selfRepo, { recursive: true });
    fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
    fs.mkdirSync(fstackHome, { recursive: true });
    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({ expose_playbooks: [] }));

    const env = { HOME: home, FSTACK_HOME: fstackHome };
    const applied = syncLinks({ env, repoRoot: selfRepo });
    assert.equal(applied.hasIssues, false);
    assert.equal(applied.actions.find((a) => a.harness === 'agents')?.status, 'ok');
    assert.equal(applied.actions.find((a) => a.harness === 'claude')?.status, 'created');
    assert.equal(fs.realpathSync(path.join(home, '.claude', 'skills', 'fstack')), fs.realpathSync(selfRepo));

    const checked = syncLinks({ env, check: true, repoRoot: selfRepo });
    assert.equal(checked.hasIssues, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
