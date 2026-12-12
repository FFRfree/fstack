import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { invokeBm, resolveProject, runBmCliEntry } from '../capabilities/bm/bm.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-bm-test-'));
}

test('resolveProject maps cwd basename using config.bm.domains', () => {
  const bmCfg = {
    defaultDomain: 'general',
    domains: { infra: ['fstack', 'app-b'] },
  };
  assert.equal(resolveProject(bmCfg, '/tmp/projects/fstack'), 'infra');
  assert.equal(resolveProject(bmCfg, '/tmp/projects/other'), 'general');
  assert.equal(resolveProject(bmCfg, '/tmp/projects/other', 'explicit-dom'), 'explicit-dom');
});

test('invokeBm delegates directly to official bm CLI with BASIC_MEMORY_CONFIG_DIR', async () => {
  const dir = makeTmpDir();
  try {
    const bmConfigDir = path.join(dir, 'bm-cfg');
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        capabilities: { bm: true },
        bm: { command: 'bm', config_dir: bmConfigDir, default_domain: 'general' },
      }),
    );

    const calls = [];
    const execStub = (_bin, args, opts) => {
      calls.push({ args, cfg: opts.env.BASIC_MEMORY_CONFIG_DIR });
      if (args[0] === 'tool' && args[1] === 'search-notes') {
        return `Basic Memory initialized ✓\n${JSON.stringify({ results: [{ title: 'Official Hit', permalink: 'notes/official' }] })}`;
      }
      if (args[0] === 'project' && args[1] === 'ls') {
        return 'ops/\nnotes/\n';
      }
      return 'ok';
    };

    const searchRes = await invokeBm('search', { query: 'test', limit: 3 }, { homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(calls[0].cfg, bmConfigDir);
    assert.deepEqual(calls[0].args, ['tool', 'search-notes', 'test', '--project', 'general', '--page-size', '3']);
    assert.equal(searchRes.results[0].title, 'Official Hit');

    const lsRes = await invokeBm('ls', { path: 'ops' }, { homeDir: dir, env: {}, execFileSync: execStub });
    assert.deepEqual(calls[1].args, ['project', 'ls', '--name', 'general', 'ops']);
    assert.equal(lsRes.text, 'ops/\nnotes/');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bmLs filters .git/ internals and bounds output to 50 items by default with --limit/--all/--include-git', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { bm: true } }));

    const noteLines = Array.from({ length: 65 }, (_, i) => `        500 notes/note-${i + 1}.md`);
    const sampleOut = [
      'Files in general (LOCAL):',
      '        118 .git/COMMIT_EDITMSG',
      '         23 .git/HEAD',
      '       1753 .git/objects/01/abcdef',
      '        240 .gitignore',
      ...noteLines,
      '',
      'Total: 69 files',
    ].join('\n');

    const execStub = () => sampleOut;

    // Default: filters .git/ (keeps .gitignore) and caps at 50 items with truncation notice
    const defRes = await invokeBm('ls', {}, { homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(defRes.filteredGit, 3);
    assert.equal(defRes.total, 66);
    assert.equal(defRes.shown, 50);
    assert.equal(defRes.omitted, 16);
    assert.equal(defRes.truncated, true);
    assert.doesNotMatch(defRes.text, /\.git\//);
    assert.match(defRes.text, /\.gitignore/);
    assert.match(defRes.text, /^Files in general \(LOCAL\):/);
    assert.match(defRes.text, /Total: 69 files/);
    assert.match(defRes.text, /16 more items omitted; pass --all or --limit <n>/);
    assert.doesNotMatch(defRes.text, /note-50\.md/);
    assert.match(defRes.text, /note-49\.md/);

    // Explicit limit
    const limRes = await invokeBm('ls', { limit: 5 }, { homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(limRes.shown, 5);
    assert.equal(limRes.omitted, 61);
    assert.match(limRes.text, /61 more items omitted; pass --all or --limit <n>/);

    // --all disables cap (still filters .git/ unless --include-git)
    const allRes = await invokeBm('ls', { all: true }, { homeDir: dir, env: {}, execFileSync: execStub });
    assert.equal(allRes.shown, 66);
    assert.equal(allRes.omitted, 0);
    assert.equal(allRes.truncated, false);
    assert.doesNotMatch(allRes.text, /\.git\//);
    assert.match(allRes.text, /note-65\.md/);
    assert.doesNotMatch(allRes.text, /omitted/);

    // CLI entry supports --limit, --all, --include-git
    const chunks = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (s) => { chunks.push(String(s)); return true; };
    try {
      const code = await runBmCliEntry(['ls', '--limit', '2', '--include-git'], { homeDir: dir, env: {}, execFileSync: execStub });
      assert.equal(code, 0);
      const out = chunks.join('');
      assert.match(out, /\.git\/COMMIT_EDITMSG/);
      assert.match(out, /\.git\/HEAD/);
      assert.doesNotMatch(out, /\.git\/objects/);
      assert.match(out, /67 more items omitted; pass --all or --limit <n>/);

      chunks.length = 0;
      const codeAll = await runBmCliEntry(['ls', '--all'], { homeDir: dir, env: {}, execFileSync: execStub });
      assert.equal(codeAll, 0);
      assert.match(chunks.join(''), /note-65\.md/);
    } finally {
      process.stdout.write = origWrite;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
