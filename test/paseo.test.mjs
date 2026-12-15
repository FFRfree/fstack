import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../capabilities/core/env.mjs';
import { runDoctor } from '../capabilities/ops/doctor.mjs';
import {
  buildRunArgs,
  extractLastAssistantReply,
  notifyParentOnFinish,
  parsePaseoJson,
  paseoFanOut,
  paseoLs,
  paseoRun,
  paseoSend,
  resolvePaseoConfig,
  runPaseoCli,
} from '../capabilities/paseo/paseo.mjs';
import { paseoProviders, paseoStatus } from '../capabilities/paseo/paseo.mjs';

const execFileAsync = promisify(execFile);

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-paseo-test-'));
}

test('buildRunArgs guards cwd against PASEO_AGENT_ID parent workspace inheritance', () => {
  const cfg = { defaultProvider: 'provider-a/model-fast', defaultMode: 'full-access' };
  const parentRepo = path.join(os.tmpdir(), 'fstack-parent-repo');
  const otherRepo = path.join(os.tmpdir(), 'fstack-other-repo');

  // Inside agent-scoped session with a different cwd -> auto-adds --new-workspace local
  const scopedDiff = buildRunArgs(
    { prompt: 'check repo', cwd: otherRepo },
    cfg,
    { PASEO_AGENT_ID: 'parent-1', PASEO_AGENT_CWD: parentRepo },
  );
  assert.equal(scopedDiff.includes('--new-workspace'), true);
  assert.equal(scopedDiff[scopedDiff.indexOf('--new-workspace') + 1], 'local');
  assert.equal(scopedDiff[scopedDiff.indexOf('--cwd') + 1], otherRepo);

  // Inside agent-scoped session with same cwd -> inherits parent workspace
  const scopedSame = buildRunArgs(
    { prompt: 'check parent', cwd: parentRepo },
    cfg,
    { PASEO_AGENT_ID: 'parent-1', PASEO_AGENT_CWD: parentRepo },
  );
  assert.equal(scopedSame.includes('--new-workspace'), false);

  // Explicit worktree + schema object
  const wt = buildRunArgs(
    {
      prompt: 'fix bug',
      provider: 'provider-b/model-pro',
      worktree: true,
      newBranch: 'fix-x',
      outputSchema: { type: 'object' },
      noWait: true,
    },
    cfg,
    {},
  );
  assert.equal(wt[wt.indexOf('--provider') + 1], 'provider-b/model-pro');
  assert.equal(wt[wt.indexOf('--new-workspace') + 1], 'worktree');
  assert.equal(wt[wt.indexOf('--new-branch') + 1], 'fix-x');
  assert.equal(wt[wt.indexOf('--output-schema') + 1], '{"type":"object"}');
  assert.equal(wt.includes('--no-wait'), true);
});

test('parsePaseoJson handles table prefix before JSON and extractLastAssistantReply picks latest assistant message', () => {
  const sendWaitOut = [
    'AGENT ID                              STATUS        MESSAGE',
    '8f96311b-ccf6-4520-b84f-fa8db98c5068  completed     Agent completed',
    '{',
    '  "agentId": "8f96311b-ccf6-4520-b84f-fa8db98c5068",',
    '  "status": "idle"',
    '}',
  ].join('\n');
  const parsed = parsePaseoJson(sendWaitOut);
  assert.equal(parsed.agentId, '8f96311b-ccf6-4520-b84f-fa8db98c5068');
  assert.equal(parsed.status, 'idle');

  const reply = extractLastAssistantReply({
    items: [
      { type: 'reasoning', text: 'internal thought' },
      { type: 'assistant_message', text: 'first answer' },
      { type: 'assistant_message', text: 'final answer' },
    ],
  });
  assert.equal(reply, 'final answer');
});

test('paseoRun, paseoSend, paseoLs, and paseoFanOut orchestrate agents and bound list output', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      capabilities: { paseo: true },
      paseo: { command: 'paseo', home: path.join(dir, 'paseo-home') },
    }));

    let runIdx = 0;
    const archived = [];
    const calls = [];
    const execStub = async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'run') {
        runIdx += 1;
        const prompt = args[args.indexOf('--home') - 1];
        if (prompt.includes('FAIL_ME')) {
          throw Object.assign(new Error('boom'), { stderr: 'provider crashed' });
        }
        return JSON.stringify({
          agentId: `agent-${runIdx}`,
          status: 'completed',
          provider: 'provider-a',
          cwd: '/tmp/repo',
          title: `job-${runIdx}`,
        });
      }
      if (args[0] === 'logs') {
        const id = args[1];
        return JSON.stringify({
          agentId: id,
          items: [{ type: 'assistant_message', text: `reply-from-${id}` }],
        });
      }
      if (args[0] === 'send') {
        return JSON.stringify({ agentId: args[1], status: 'completed' });
      }
      if (args[0] === 'wait') {
        return JSON.stringify({ agentId: args[1], status: 'idle', message: 'idle ok' });
      }
      if (args[0] === 'archive') {
        archived.push(args[1]);
        return JSON.stringify({ agentId: args[1], status: 'archived' });
      }
      if (args[0] === 'ls') {
        const rows = Array.from({ length: 25 }, (_, i) => ({
          id: `id-${i + 1}`,
          shortId: `s-${i + 1}`,
          status: 'idle',
          provider: 'provider-a/model-fast',
          name: `Agent ${i + 1}`,
        }));
        return JSON.stringify(rows);
      }
      return '{}';
    };

    // Run hydrates reply from logs
    const runRes = await paseoRun(
      { prompt: 'hello', provider: 'provider-a/model-fast' },
      { homeDir: dir, env: {}, execFileAsync: execStub },
    );
    assert.equal(runRes.agentId, 'agent-1');
    assert.equal(runRes.reply, 'reply-from-agent-1');

    // Send triggers wait + reply hydration
    const sendRes = await paseoSend(
      { id: 'agent-1', prompt: 'follow up', behavior: 'queue' },
      { homeDir: dir, env: {}, execFileAsync: execStub },
    );
    assert.equal(sendRes.status, 'idle');
    assert.equal(sendRes.reply, 'reply-from-agent-1');

    // ls caps at 20 by default and shows all with all:true
    const lsDef = await paseoLs({}, { homeDir: dir, env: {}, execFileAsync: execStub });
    assert.equal(lsDef.total, 25);
    assert.equal(lsDef.shown, 20);
    assert.equal(lsDef.omitted, 5);
    assert.equal(lsDef.truncated, true);

    const lsAll = await paseoLs({ all: true }, { homeDir: dir, env: {}, execFileAsync: execStub });
    assert.equal(lsAll.shown, 25);
    assert.equal(lsAll.truncated, false);

    // fanOut runs in parallel, isolates failures, and archives succeeded ones when archive:true
    const fanRes = await paseoFanOut(
      [
        { title: 'ok-1', prompt: 'task one' },
        { title: 'bad-2', prompt: 'FAIL_ME' },
        { title: 'ok-3', prompt: 'task three' },
      ],
      { provider: 'provider-a/model-fast', concurrency: 2, archive: true },
      { homeDir: dir, env: {}, execFileAsync: execStub },
    );
    assert.equal(fanRes.length, 3);
    assert.equal(fanRes[0].ok, true);
    assert.equal(fanRes[0].reply, 'reply-from-agent-2');
    assert.equal(fanRes[1].ok, false);
    assert.match(fanRes[1].error, /provider crashed/);
    assert.equal(fanRes[2].ok, true);
    assert.deepEqual(archived, ['agent-2', 'agent-4']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('notifyParent flow spawns detached watcher on --no-wait and wakes parent via queue', async () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capabilities: { paseo: true } }));

    let spawned = null;
    const sentToParent = [];
    const execStub = async (_bin, args) => {
      if (args[0] === 'run') return JSON.stringify({ agentId: 'child-99', status: 'running' });
      if (args[0] === 'wait') return JSON.stringify({ agentId: args[1], status: 'idle' });
      if (args[0] === 'logs') return JSON.stringify({ items: [{ type: 'assistant_message', text: 'all green' }] });
      if (args[0] === 'send') {
        sentToParent.push(args);
        return JSON.stringify({ agentId: args[1], status: 'queued' });
      }
      return '{}';
    };

    const asyncRun = await paseoRun(
      { prompt: 'bg task', noWait: true, notifyParent: true },
      {
        homeDir: dir,
        env: { PASEO_AGENT_ID: 'parent-77' },
        execFileAsync: execStub,
        spawnNotifier: (opts) => {
          spawned = opts;
          return { pid: 4242, childId: opts.childId, parentId: opts.parentId };
        },
      },
    );
    assert.equal(asyncRun.agentId, 'child-99');
    assert.equal(asyncRun.notifyingParent.pid, 4242);
    assert.equal(spawned.parentId, 'parent-77');

    await notifyParentOnFinish('child-99', 'parent-77', {
      homeDir: dir,
      env: {},
      execFileAsync: execStub,
    });
    assert.equal(sentToParent.length, 1);
    assert.equal(sentToParent[0][1], 'parent-77');
    assert.match(sentToParent[0][2], /\[subagent child-9 status=idle\]/);
    assert.match(sentToParent[0][2], /all green/);
    assert.equal(sentToParent[0].includes('--behavior'), true);
    assert.equal(sentToParent[0][sentToParent[0].indexOf('--behavior') + 1], 'queue');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fstack paseo CLI, fstack run import, and doctor work end-to-end against isolated $FSTACK_HOME', async () => {
  const root = makeTmpDir();
  const fstackHome = path.join(root, 'fstack');
  const binDir = path.join(root, 'bin');
  const fakePaseo = path.join(binDir, 'paseo');
  fs.mkdirSync(fstackHome, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Fake paseo CLI binary for isolated CLI + fstack run + doctor verification
  fs.writeFileSync(fakePaseo, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'status') {
  console.log(JSON.stringify({ listen: '127.0.0.1:6767', localDaemon: 'running', connectedDaemon: 'reachable' }));
} else if (args[0] === 'provider' && args[1] === 'ls') {
  console.log(JSON.stringify([{ provider: 'provider-a', status: 'available' }]));
} else if (args[0] === 'run') {
  console.log(JSON.stringify({ agentId: 'ag-cli-1', status: 'completed', provider: 'provider-a', cwd: '/tmp', title: 'smoke' }));
} else if (args[0] === 'logs') {
  console.log(JSON.stringify({ agentId: args[1], items: [{ type: 'assistant_message', text: 'fake paseo reply' }] }));
} else {
  console.log('{}');
}
`, { mode: 0o755 });

  fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({
    capabilities: { paseo: true },
    paseo: { command: fakePaseo },
  }));

  try {
    const fstackBin = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
    const env = { ...process.env, HOME: root, FSTACK_HOME: fstackHome };

    // 1. CLI subcommand
    const { stdout: cliOut } = await execFileAsync(
      fstackBin,
      ['paseo', 'run', '--provider', 'provider-a/model-fast', '--json', 'hi'],
      { cwd: root, env, encoding: 'utf8' },
    );
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.agentId, 'ag-cli-1');
    assert.equal(cliJson.reply, 'fake paseo reply');

    // 2. `fstack -e` with deep-path capability imports
    const evalCode = `
      import { paseoProviders, resolvePaseoConfig } from 'fstack/capabilities/paseo/paseo.mjs';
      const provs = await paseoProviders();
      const cfg = resolvePaseoConfig();
      console.log(JSON.stringify({ count: provs.providers.length, cmd: cfg.command }));
    `;
    const { stdout: evalOut } = await execFileAsync(
      fstackBin,
      ['-e', evalCode],
      { cwd: root, env, encoding: 'utf8' },
    );
    assert.deepEqual(JSON.parse(evalOut), { count: 1, cmd: fakePaseo });

    // 3. Doctor reports OK when enabled and SKIP when disabled
    const docOk = await runDoctor({ homeDir: fstackHome, env });
    const paseoCheck = docOk.checks.find((c) => c.name === 'paseo');
    assert.equal(paseoCheck.status, 'OK');
    assert.match(paseoCheck.detail, /127\.0\.0\.1:6767/);

    fs.writeFileSync(path.join(fstackHome, 'config.json'), JSON.stringify({ capabilities: { paseo: false } }));
    const docSkip = await runDoctor({ homeDir: fstackHome, env });
    assert.equal(docSkip.checks.find((c) => c.name === 'paseo').status, 'SKIP');

    // 4. Disabled capability throws clear error
    await assert.rejects(
      () => paseoStatus({}, { homeDir: fstackHome, env }),
      /Capability "paseo" is disabled/,
    );

    // 5. CLI help and usage error exit codes
    assert.equal(await runPaseoCli(['--help']), 0);
    assert.equal(await runPaseoCli(['unknown-cmd']), 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
