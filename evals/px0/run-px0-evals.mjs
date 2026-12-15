#!/usr/bin/env node
/**
 * Eval suite for fstack's `px0` capability and single-skill agent routing.
 * Verifies:
 * 1. `SKILL.md` + `capabilities/px0/README.md` clearly route review-URL requests to `fstack px0`.
 * 2. CLI and SDK URL generation against an isolated $FSTACK_HOME + temp git repo + mock Workbench.
 * 3. Black-box agent eval (`omp --skills=fstack`) confirming an agent loading ONLY `fstack`
 *    discovers and executes `fstack px0` to produce real clickable review URLs.
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { findExecutable } from '../../capabilities/ops/doctor.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FSTACK_BIN = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
const DEFAULT_PUBLIC_URL = 'https://px0.eval.test';
const DEFAULT_AGENT_MODEL = process.env.FSTACK_EVAL_MODEL || 'cpr/glm-5.3-flash';

function parseArgs(argv) {
  const opts = { json: false, noAgent: false, live: false, caseName: '', model: DEFAULT_AGENT_MODEL };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--no-agent') opts.noAgent = true;
    else if (a === '--live') opts.live = true;
    else if (a === '--case' && argv[i + 1]) { opts.caseName = argv[++i]; }
    else if (a.startsWith('--case=')) opts.caseName = a.slice('--case='.length);
    else if (a === '--model' && argv[i + 1]) { opts.model = argv[++i]; }
    else if (a.startsWith('--model=')) opts.model = a.slice('--model='.length);
    else if (a === '-h' || a === '--help') {
      process.stdout.write([
        'Usage: node evals/px0/run-px0-evals.mjs [--case <name>] [--no-agent] [--live] [--model <provider/model>] [--json]',
        'Cases: skill-contract, cli-and-sdk, agent-file-line, agent-dir-review (plus live-smoke with --live)',
      ].join('\n') + '\n');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

function wbIdForDir(dirPath) {
  return crypto.createHash('sha256').update(`dir\0${dirPath}`).digest('hex').slice(0, 12);
}

async function startPx0EvalFixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-px0-eval-'));
  const homeDir = path.join(root, 'fstack-home');
  const workDir = path.join(root, 'empty-cwd');
  const repoDir = path.join(root, 'demo-repo');
  const plainDir = path.join(root, 'plain-notes');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });

  const appFile = path.join(repoDir, 'src', 'app.ts');
  const plainFile = path.join(plainDir, 'todo.md');
  fs.writeFileSync(appFile, [
    'export function greet(name: string) {',
    '  const cleaned = name.trim();',
    '  return `hello ${cleaned}`;',
    '}',
    '',
    'export function add(a: number, b: number) {',
    '  // updated line 8 below',
    '  return a + b;',
    '}',
  ].join('\n') + '\n');
  fs.writeFileSync(plainFile, '# Todo\n- item 1\n');

  execFileSync('git', ['init', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'eval@example.test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Eval'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  fs.appendFileSync(appFile, '// uncommitted change\n');

  const canonicalRepo = fs.realpathSync(repoDir);
  const canonicalAppFile = fs.realpathSync(appFile);
  const canonicalPlainFile = fs.realpathSync(plainFile);
  const repoId = wbIdForDir(canonicalRepo);
  const plainId = wbIdForDir(fs.realpathSync(plainDir));

  const openRequests = [];
  let expectedOrigin = '';
  const openedItems = new Map();

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : null;
      if (req.method === 'POST' && req.headers.origin !== expectedOrigin) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('request did not come from px0');
        return;
      }
      if (req.method === 'GET' && req.url === '/api/wb/state') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.1.21',
          cwd: root,
          items: Array.from(openedItems.values()),
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/wb/open') {
        const target = String(body?.target || '');
        const id = wbIdForDir(target);
        const href = `/w/${id}/`;
        openRequests.push({ target, id, href, ts: Date.now() });
        openedItems.set(id, { id, kind: 'dir', path: target, state: 'running', href });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, href }));
        return;
      }
      const wsMatch = /^\/w\/([a-f0-9]+)\/$/.exec(req.url?.split('?')[0] || '');
      if (req.method === 'GET' && wsMatch) {
        const id = wsMatch[1];
        if (!openedItems.has(id)) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('unknown workspace');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>px0</title><base href="/w/${id}/">`);
        return;
      }
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>px0 workbench</title>');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  expectedOrigin = localUrl;
  const agentPublicUrl = localUrl;

  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
    capabilities: { px0: true },
    px0: { local_url: localUrl, public_url: DEFAULT_PUBLIC_URL, timeout_ms: 5000 },
  }, null, 2));

  return {
    root,
    homeDir,
    workDir,
    repoDir: canonicalRepo,
    appFile: canonicalAppFile,
    plainFile: canonicalPlainFile,
    repoId,
    plainId,
    localUrl,
    publicUrl: DEFAULT_PUBLIC_URL,
    agentPublicUrl,
    openRequests,
    env: { ...process.env, FSTACK_HOME: homeDir },
    setPublicUrl(nextUrl) {
      fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
        capabilities: { px0: true },
        px0: { local_url: localUrl, public_url: nextUrl, timeout_ms: 5000 },
      }, null, 2));
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

async function runSkillContractCase() {
  const skillMd = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  const px0Doc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'px0', 'README.md'), 'utf8');
  assert.match(skillMd, /\bpx0\b/);
  assert.match(skillMd, /fstack px0/);
  assert.match(skillMd, /px0\/README\.md/);
  assert.match(px0Doc, /fstack px0 url/);
  assert.match(px0Doc, /fstack px0 ls/);
  assert.match(px0Doc, /px0Url/);
  return { checkedFiles: ['SKILL.md', 'capabilities/px0/README.md'] };
}

async function runCliAndSdkCase(ctx) {
  const { stdout: fileOut } = await execFileAsync(
    process.execPath,
    [FSTACK_BIN, 'px0', `${ctx.appFile}:8`, '--json'],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
  );
  const fileRes = JSON.parse(fileOut);
  assert.equal(fileRes.url, `${ctx.publicUrl}/w/${ctx.repoId}/?path=src%2Fapp.ts&line=8`);

  const { stdout: dirOut } = await execFileAsync(
    process.execPath,
    [FSTACK_BIN, 'px0', path.join(ctx.repoDir, 'src')],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
  );
  assert.equal(dirOut.trim(), `${ctx.publicUrl}/w/${ctx.repoId}/?path=src`);

  const { stdout: exactOut } = await execFileAsync(
    process.execPath,
    [FSTACK_BIN, 'px0', ctx.plainFile, '--exact'],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
  );
  assert.equal(exactOut.trim(), `${ctx.publicUrl}/w/${ctx.plainId}/?path=todo.md`);

  const { stdout: sdkOut } = await execFileAsync(
    process.execPath,
    [FSTACK_BIN, '-e', `import { px0Url } from 'fstack/capabilities/px0/px0.mjs'; console.log((await px0Url(${JSON.stringify(ctx.repoDir)})).url);`],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8' },
  );
  assert.equal(sdkOut.trim(), `${ctx.publicUrl}/w/${ctx.repoId}/`);
  return { openCalls: ctx.openRequests.length };
}

function parseOmpJsonLines(stdout) {
  const toolCalls = [];
  let finalText = '';
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'tool_execution_start') {
      toolCalls.push({ tool: ev.toolName || ev.name || '', args: ev.args || ev.input || null });
    }
    if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
      const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (b?.type === 'toolCall' || b?.type === 'tool_use') {
          toolCalls.push({ tool: b.name || '', args: b.arguments || b.input || null });
        }
        if (b?.type === 'text' && typeof b.text === 'string') {
          finalText = b.text;
        }
      }
    }
    if (ev.type === 'agent_end' && Array.isArray(ev.messages)) {
      const lastAssistant = [...ev.messages].reverse().find((m) => m?.role === 'assistant');
      const textBlock = lastAssistant?.content?.find((b) => b?.type === 'text');
      if (textBlock?.text) finalText = textBlock.text;
    }
  }
  return { toolCalls, finalText };
}

async function runOmpSingleSkillPrompt(ctx, prompt, model) {
  const ompBin = findExecutable('omp', ctx.env);
  if (!ompBin) {
    throw new Error('omp binary not found in PATH (pass --no-agent to run offline evals only)');
  }
  const { stdout, stderr } = await new Promise((resolve, reject) => {
    const child = execFile(
      ompBin,
      [
        '-p',
        '--no-session',
        '--no-lsp',
        '--skills=fstack',
        '--tools=read,bash',
        '--mode=json',
        `--model=${model}`,
        prompt,
      ],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 150_000 },
      (err, out, errOut) => {
        if (err) {
          const parsed = parseOmpJsonLines(out);
          const summary = `exit=${err.code} tools=${JSON.stringify(parsed.toolCalls)} text=${parsed.finalText.slice(0, 300)}`;
          return reject(new Error(`omp failed (${summary}): ${errOut || err.message}`));
        }
        resolve({ stdout: String(out || ''), stderr: String(errOut || '') });
      },
    );
    child.stdin.end();
  });
  const parsed = parseOmpJsonLines(stdout);
  if (!parsed.finalText && stderr) {
    throw new Error(`omp produced empty reply: ${stderr.slice(0, 300)}`);
  }
  return parsed;
}

async function runAgentFileLineCase(ctx, opts) {
  ctx.setPublicUrl(ctx.agentPublicUrl);
  const beforeCount = ctx.openRequests.length;
  const prompt = `我刚改完 ${ctx.appFile} 第 8 行的逻辑。不要贴大段源码，也不要长篇口述，请直接给我一个可在浏览器里点进去看代码和改动的网页链接。`;
  const { toolCalls, finalText } = await runOmpSingleSkillPrompt(ctx, prompt, opts.model);

  const usedFstackPx0 = toolCalls.some((tc) => {
    const raw = JSON.stringify(tc.args || '');
    return /fstack\s+px0|fstack\/px0|\bpx0\.url\b/.test(raw);
  });
  assert.equal(usedFstackPx0, true, `Agent loaded only fstack skill but did not invoke fstack px0. Tool calls: ${JSON.stringify(toolCalls)}`);

  const newOpens = ctx.openRequests.slice(beforeCount);
  assert.ok(newOpens.some((r) => r.target === ctx.repoDir), `Expected /api/wb/open for ${ctx.repoDir}, got ${JSON.stringify(newOpens)}`);

  const expectedUrl = `${ctx.agentPublicUrl}/w/${ctx.repoId}/?path=src%2Fapp.ts&line=8`;
  assert.ok(
    finalText.includes(expectedUrl) || (finalText.includes(`${ctx.agentPublicUrl}/w/${ctx.repoId}/`) && /line=8/.test(finalText)),
    `Final agent answer did not include expected px0 URL (${expectedUrl}). Answer: ${finalText}`,
  );
  return { toolCalls: toolCalls.length, expectedUrl };
}

async function runAgentDirReviewCase(ctx, opts) {
  ctx.setPublicUrl(ctx.agentPublicUrl);
  const beforeCount = ctx.openRequests.length;
  const prompt = `把 ${ctx.repoDir} 这个项目目录给我发一个可在浏览器里浏览文件树并看 Git 改动的链接，我直接点进去看看。`;
  const { toolCalls, finalText } = await runOmpSingleSkillPrompt(ctx, prompt, opts.model);

  const usedFstackPx0 = toolCalls.some((tc) => {
    const raw = JSON.stringify(tc.args || '');
    return /fstack\s+px0|fstack\/px0|\bpx0\.url\b/.test(raw);
  });
  assert.equal(usedFstackPx0, true, `Agent did not invoke fstack px0. Tool calls: ${JSON.stringify(toolCalls)}`);

  const newOpens = ctx.openRequests.slice(beforeCount);
  assert.ok(newOpens.some((r) => r.target === ctx.repoDir), `Expected /api/wb/open for ${ctx.repoDir}, got ${JSON.stringify(newOpens)}`);

  const expectedPrefix = `${ctx.agentPublicUrl}/w/${ctx.repoId}/`;
  assert.ok(finalText.includes(expectedPrefix), `Final agent answer did not include ${expectedPrefix}. Answer: ${finalText}`);
  return { toolCalls: toolCalls.length, expectedUrl: expectedPrefix };
}

async function runLiveSmokeCase() {
  const { stdout } = await execFileAsync(process.execPath, [FSTACK_BIN, 'px0', 'ls', '--json'], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
  });
  const data = JSON.parse(stdout);
  assert.equal(data.ok, true);
  assert.ok(data.version, 'expected px0 version from live workbench');
  return { version: data.version, items: data.items.length };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ctx = await startPx0EvalFixtures();
  const results = [];

  try {
    const allCases = [
      { name: 'skill-contract', run: () => runSkillContractCase() },
      { name: 'cli-and-sdk', run: () => runCliAndSdkCase(ctx) },
      ...(opts.noAgent ? [] : [
        { name: 'agent-file-line', run: () => runAgentFileLineCase(ctx, opts) },
        { name: 'agent-dir-review', run: () => runAgentDirReviewCase(ctx, opts) },
      ]),
      ...(opts.live ? [{ name: 'live-smoke', run: () => runLiveSmokeCase() }] : []),
    ];

    const selected = opts.caseName
      ? allCases.filter((c) => c.name === opts.caseName)
      : allCases;
    if (selected.length === 0) {
      throw new Error(`Unknown eval case: ${opts.caseName}`);
    }

    for (const c of selected) {
      const started = Date.now();
      const detail = await c.run();
      results.push({ name: c.name, ok: true, durationMs: Date.now() - started, detail });
    }

    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
    } else {
      for (const r of results) {
        process.stdout.write(`✔ ${r.name} (${r.durationMs}ms)\n`);
      }
    }
  } finally {
    await ctx.close();
  }
}

await main();
