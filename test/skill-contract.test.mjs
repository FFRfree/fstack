import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { CAPABILITY_SPECS, inspectApi, inspectCapabilities } from '../capabilities/ops/introspect.mjs';

const execFileAsync = promisify(execFile);
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'fstack.mjs');

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  return m ? m[1] : '';
}

function collectMarkdownFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectMarkdownFiles(full));
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

test('SKILL.md enforces strict context budget and concise frontmatter', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  const bytes = Buffer.byteLength(skillMd, 'utf8');
  const lines = skillMd.trimEnd().split(/\r?\n/).length;
  assert.ok(bytes <= 4500, `SKILL.md bloated to ${bytes} bytes (budget <= 4500)`);
  assert.ok(lines <= 60, `SKILL.md bloated to ${lines} lines (budget <= 60)`);

  const fm = parseFrontmatter(skillMd);
  const descMatch = /^description:\s*(.+)$/m.exec(fm);
  assert.ok(descMatch, 'SKILL.md frontmatter must have description');
  assert.ok(descMatch[1].trim().length <= 280, `frontmatter description too long: ${descMatch[1].trim().length}`);
});

test('markdown links and fstack/capabilities/*.mjs references resolve to real files', () => {
  const docFiles = [
    path.join(REPO_ROOT, 'SKILL.md'),
    path.join(REPO_ROOT, 'README.md'),
    ...collectMarkdownFiles(path.join(REPO_ROOT, 'capabilities')),
    ...collectMarkdownFiles(path.join(REPO_ROOT, 'playbooks')),
  ];

  const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
  const modRe = /fstack\/(capabilities\/[a-zA-Z0-9_./-]+\.mjs)/g;

  for (const file of docFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const dir = path.dirname(file);

    for (const match of text.matchAll(linkRe)) {
      const target = match[1].split('#')[0].trim();
      if (!target || /^(https?:|mailto:|file:)/.test(target)) continue;
      const resolved = path.resolve(dir, target);
      assert.equal(fs.existsSync(resolved), true, `Broken markdown link in ${path.relative(REPO_ROOT, file)}: ${match[1]}`);
    }

    for (const match of text.matchAll(modRe)) {
      const rel = match[1];
      if (rel.includes('<')) continue;
      const resolved = path.join(REPO_ROOT, rel);
      assert.equal(fs.existsSync(resolved), true, `Stale module path in ${path.relative(REPO_ROOT, file)}: ${rel}`);
    }
  }
});

test('capability specs, SKILL.md index, and playbooks stay synchronized with disk', () => {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');

  const capDirs = fs.readdirSync(path.join(REPO_ROOT, 'capabilities'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'core' && d.name !== 'omp')
    .map((d) => d.name)
    .sort();
  const specNames = CAPABILITY_SPECS.map((c) => c.name).sort();
  assert.deepEqual(specNames, capDirs, 'CAPABILITY_SPECS must cover every non-core capability directory');

  for (const spec of CAPABILITY_SPECS) {
    assert.ok(skillMd.includes(spec.name), `SKILL.md must index capability "${spec.name}"`);
    assert.equal(fs.existsSync(path.join(REPO_ROOT, spec.readme)), true, `Missing README for ${spec.name}`);
    for (const mod of spec.modules) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, mod)), true, `Missing module ${mod} for ${spec.name}`);
    }
  }

  const playbooks = fs.readdirSync(path.join(REPO_ROOT, 'playbooks'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(REPO_ROOT, 'playbooks', d.name, 'SKILL.md')))
    .map((d) => d.name);
  for (const pb of playbooks) {
    assert.ok(skillMd.includes(pb), `SKILL.md must index playbook "${pb}"`);
  }
});

test('fstack caps, fstack api, and every CLI --help work deterministically', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-introspect-'));
  try {
    const emptyCaps = inspectCapabilities({ homeDir: tmpHome, env: {} });
    assert.equal(emptyCaps.configExists, false);
    assert.equal(emptyCaps.capabilities.find((c) => c.name === 'ops').enabled, true);
    assert.equal(emptyCaps.capabilities.find((c) => c.name === 'session').enabled, false);

    fs.writeFileSync(path.join(tmpHome, 'config.json'), JSON.stringify({ capabilities: { session: true, web: { exa: true } } }));
    const env = { ...process.env, FSTACK_HOME: tmpHome };

    const { stdout: capsOut } = await execFileAsync(BIN_PATH, ['caps', '--json'], { env, encoding: 'utf8' });
    const capsJson = JSON.parse(capsOut);
    assert.equal(capsJson.capabilities.find((c) => c.name === 'session').enabled, true);
    assert.equal(capsJson.capabilities.find((c) => c.name === 'web').enabled, true);
    assert.equal(capsJson.capabilities.find((c) => c.name === 'cpr').enabled, false);

    const apiSession = await inspectApi('session', { homeDir: tmpHome, env });
    assert.equal(apiSession.enabled, true);
    const exportNames = apiSession.modules[0].exports.map((e) => e.name);
    assert.ok(exportNames.includes('withSessionDb'));
    assert.ok(exportNames.includes('searchSessions'));
    const parseTimeSig = apiSession.modules[0].exports.find((e) => e.name === 'parseTimeBound')?.signature || '';
    assert.ok(parseTimeSig.endsWith(')'), `signature must keep balanced parens: ${parseTimeSig}`);

    const { stdout: apiOut } = await execFileAsync(BIN_PATH, ['api', 'session', '--json'], { env, encoding: 'utf8' });
    assert.equal(JSON.parse(apiOut).name, 'session');

    await assert.rejects(
      () => execFileAsync(BIN_PATH, ['api', 'nonexistent-cap'], { env, encoding: 'utf8' }),
      (err) => err.code === 2 && /Unknown capability/.test(err.stderr),
    );

    const cmds = ['doctor', 'link', 'caps', 'api', 'bm', 'session', 'web', 'browser', 'px0', 'wecom', 'events', 'jobs', 'cpr', 'dashboard', 'paseo'];
    await Promise.all(cmds.map(async (cmd) => {
      const { stdout } = await execFileAsync(BIN_PATH, [cmd, '--help'], { env, encoding: 'utf8' });
      assert.match(stdout, /Usage:/i, `fstack ${cmd} --help must print Usage`);
    }));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
