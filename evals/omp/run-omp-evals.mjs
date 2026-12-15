#!/usr/bin/env node
/**
 * Eval suite for fstack inside omp-style stateful eval kernels (JS/Python cells, %load persistence).
 * Verifies:
 * 1. `SKILL.md` keeps the omp/eval-kernel adaptation contract (file:// kernel imports, CLI deep paths, routing).
 * 2. Deterministic offline contract from an unrelated cwd with isolated $FSTACK_HOME:
 *    `fstack -e` self-reference resolves the deep-path module API via its loader hook, file://
 *    module imports resolve with zero machine-global node_modules registration, and awaited
 *    module calls hit the seeded sessions.db.
 * 3. Package contract: exports only the `./capabilities/*` wildcard (no root barrel), file://
 *    imports resolve from an unrelated cwd, and the CLI hook resolves bare deep paths anywhere.
 * 4. Black-box agent eval (`omp --skills=fstack --tools=eval,read`): an agent loading ONLY `fstack`
 *    composes the SDK inside the eval kernel in one shot — file:// imports learned from SKILL.md,
 *    awaited query, correct answer, zero failed eval cells, no bash CLI fallback, no stray files.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { findExecutable } from '../../capabilities/ops/doctor.mjs';
import { ensureSessionsSchema } from '../../capabilities/session/schema.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const FSTACK_BIN = path.join(REPO_ROOT, 'bin', 'fstack.mjs');
const DEFAULT_AGENT_MODEL = process.env.FSTACK_EVAL_MODEL || 'cpr/glm-5.3-flash';
const NEEDLE = 'omp_eval_needle_token_91f4';
const NEEDLE_TITLE = 'Omp Eval Needle Session';
const DECOY_TITLE = 'Omp Eval Decoy Session';
const BM_STUB_TITLE = 'Stub bm note';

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
        'Usage: node evals/omp/run-omp-evals.mjs [--case <name>] [--no-agent] [--live] [--model <provider/model>] [--json]',
        'Cases: skill-contract, cli-and-sdk, file-resolution, agent-sdk-in-eval (plus live-smoke with --live; agent cases need the omp binary)',
      ].join('\n') + '\n');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

function seedSessionsDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  ensureSessionsSchema(db);
  const now = Date.now();
  db.prepare('INSERT INTO sources(id, kind, root, format_version, last_scan_at) VALUES (1, ?, ?, 1, ?)')
    .run('dsh', '/tmp/dsh', now);
  const sessionStmt = db.prepare(`INSERT INTO source_sessions(id, source_id, native_id, tenant, title, started_at, ended_at, turn_count, status, first_seen_at, last_seen_at)
    VALUES (?, 1, ?, 'dsh', ?, ?, ?, 1, 'active', ?, ?)`);
  const turnStmt = db.prepare('INSERT INTO turns(id, source_session_id, seq, ts, model, status) VALUES (?, ?, 1, ?, ?, ?)');
  const msgStmt = db.prepare('INSERT INTO messages(id, turn_id, seq, role) VALUES (?, ?, 0, ?)');
  const partStmt = db.prepare('INSERT INTO parts(message_id, idx, type, text) VALUES (?, 0, ?, ?)');

  sessionStmt.run(1, 's-omp-needle', NEEDLE_TITLE, now - 4000, now - 2000, now - 4000, now - 2000);
  turnStmt.run(1, 1, now - 3000, 'model-a', 'ok');
  msgStmt.run(1, 1, 'assistant');
  partStmt.run(1, 'text', `assistant notes the marker ${NEEDLE} for the omp eval`);

  sessionStmt.run(2, 's-omp-decoy', DECOY_TITLE, now - 6000, now - 5000, now - 6000, now - 5000);
  turnStmt.run(2, 2, now - 5500, 'model-b', 'ok');
  msgStmt.run(2, 2, 'assistant');
  partStmt.run(2, 'text', 'assistant answer with no marker at all');
  db.close();
}

function startOmpEvalFixtures() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-omp-eval-'));
  const homeDir = path.join(root, 'fstack-home');
  const workDir = path.join(root, 'empty-cwd');
  const scriptDir = path.join(root, 'scripts');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(scriptDir, { recursive: true });

  const dbPath = path.join(root, 'sessions.db');
  seedSessionsDb(dbPath);

  // Stub `bm` binary so the Promise/await contract is provable without external dependencies.
  const bmStubPath = path.join(scriptDir, 'bm-stub.sh');
  fs.writeFileSync(bmStubPath, [
    '#!/bin/sh',
    `echo '{"project":"general","results":[{"type":"entity","title":"${BM_STUB_TITLE}","permalink":"general/notes/stub-bm-note"}]}'`,
    '',
  ].join('\n'));
  fs.chmodSync(bmStubPath, 0o755);
  fs.mkdirSync(path.join(homeDir, 'data', 'bm'), { recursive: true });

  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({
    capabilities: { session: true, bm: true },
    session: { db_path: dbPath },
    bm: { command: bmStubPath, config_dir: path.join(homeDir, 'data', 'bm'), default_domain: 'general', domains: {}, folders: {} },
  }, null, 2));

  return {
    root, homeDir, workDir, scriptDir, dbPath, bmStubPath,
    env: { ...process.env, FSTACK_HOME: homeDir },
    close() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}

function buildSdkProbeScript(withBm) {
  const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
  const bmUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/bm/bm.mjs')).href;
  const lines = [
    `import { withSessionDb, listSessions, searchSessions } from ${JSON.stringify(sessionUrl)};`,
    ...(withBm ? [`import { bmSearch } from ${JSON.stringify(bmUrl)};`] : []),
    'const needle = process.argv[2];',
    'const rows = await withSessionDb({ limit: 10 }, (db, timeZone) => listSessions(db, { timeZone, limit: 10 }));',
    'const search = await withSessionDb({ query: needle }, (db, timeZone) => searchSessions(db, { query: needle, timeZone, limit: 10 }));',
    'const out = {',
    '  rowCount: rows.length,',
    '  titles: rows.map((r) => r.title),',
    '  needleTitles: search.hits.map((h) => h.title),',
    '  needleTenants: search.hits.map((h) => h.tenant),',
  ];
  if (withBm) {
    lines.push(
      '  bmIsPromise: bmSearch({ query: "stub-query" }) instanceof Promise,',
      '  bmFirstTitle: (await bmSearch({ query: "stub-query" })).results?.[0]?.title ?? null,',
    );
  }
  lines.push('};', 'console.log(JSON.stringify(out));');
  return lines.join('\n');
}

function parseOmpJsonLines(stdout) {
  const toolCalls = [];
  const toolEnds = [];
  let finalText = '';
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'tool_execution_start') {
      toolCalls.push({ toolCallId: ev.toolCallId, tool: ev.toolName || ev.name || '', args: ev.args || ev.input || null });
    }
    if (ev.type === 'tool_execution_end') {
      toolEnds.push({ toolCallId: ev.toolCallId, tool: ev.toolName || '', isError: ev.isError === true });
    }
    if (ev.type === 'message_end' && ev.message?.role === 'assistant') {
      const blocks = Array.isArray(ev.message.content) ? ev.message.content : [];
      for (const b of blocks) {
        if (b?.type === 'toolCall' || b?.type === 'tool_use') {
          toolCalls.push({ tool: b.name || '', args: b.arguments || b.input || null });
        }
        if (b?.type === 'text' && typeof b.text === 'string') finalText = b.text;
      }
    }
    if (ev.type === 'agent_end' && Array.isArray(ev.messages)) {
      const lastAssistant = [...ev.messages].reverse().find((m) => m?.role === 'assistant');
      const textBlock = lastAssistant?.content?.find((b) => b?.type === 'text');
      if (textBlock?.text) finalText = textBlock.text;
    }
  }
  return { toolCalls, toolEnds, finalText };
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
        '--tools=eval,read',
        '--mode=json',
        `--model=${model}`,
        prompt,
      ],
      { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 420_000 },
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

async function runSkillContractCase() {
  const skill = fs.readFileSync(path.join(REPO_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, /## omp \/ 有状态 Eval Kernel 宿主适配/, 'SKILL.md must keep the omp/eval-kernel adaptation section');
  assert.match(skill, /fstack\/capabilities/, 'SKILL.md must document the deep-path import form');
  assert.match(skill, /file:\/\/\/root\/\.agents\/skills\/fstack\/capabilities/, 'SKILL.md must document the file:// kernel import form');
  assert.match(skill, /优先 omp 原生/, 'SKILL.md must route browser/web/subagent work to host-native tools first');
  assert.match(skill, /npm run eval:omp/, 'SKILL.md must pin the regression command for omp adaptation');
  return { anchors: 5 };
}

async function runCliAndSdkCase(ctx) {
  // 1. CLI composition entry keeps package self-reference from an unrelated cwd.
  const { stdout: cliOut } = await execFileAsync(
    'node',
    [FSTACK_BIN, '-e', "import { REPO_ROOT } from 'fstack/capabilities/core/env.mjs'; console.log(REPO_ROOT)"],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
  );
  assert.equal(cliOut.trim(), REPO_ROOT, 'fstack -e must resolve the deep-path self-reference from an unrelated cwd');

  // 2. Zero-registration kernel contract: file:// module imports resolve from an unrelated cwd.
  const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
  const envUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/core/env.mjs')).href;
  const { stdout: deepOut } = await execFileAsync(
    'node',
    ['--input-type=module', '-e', `const s = await import(${JSON.stringify(sessionUrl)}); console.log('session-exports:' + Object.keys(s).length); const { REPO_ROOT } = await import(${JSON.stringify(envUrl)}); console.log(REPO_ROOT);`],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
  );
  const [deepSession, deepRoot] = deepOut.trim().split('\n');
  assert.ok(Number((deepSession || '').split(':').pop()) > 0, 'file:// session module import must resolve from an unrelated cwd');
  assert.equal(deepRoot, REPO_ROOT, 'file:// REPO_ROOT fingerprint must match the live repo');

  // 3. Deep-path module API probe against the seeded db (bm backed by a stub command).
  const sdkPath = path.join(ctx.scriptDir, 'file-url-import.mjs');
  fs.writeFileSync(sdkPath, buildSdkProbeScript(true));
  const { stdout: sdkOut } = await execFileAsync(
    'node',
    [sdkPath, NEEDLE],
    { cwd: ctx.workDir, env: ctx.env, encoding: 'utf8', timeout: 45_000 },
  );
  const sdk = JSON.parse(sdkOut.trim().split('\n').pop());
  assert.equal(sdk.rowCount, 2, 'awaited listSessions must see both seeded sessions');
  assert.deepEqual(sdk.needleTitles, [NEEDLE_TITLE], 'awaited searchSessions must hit only the needle session');
  assert.deepEqual(sdk.needleTenants, ['dsh'], 'search hits must carry the seeded tenant');
  assert.equal(sdk.bmIsPromise, true, 'bmSearch must return a Promise (subprocess-backed)');
  assert.equal(sdk.bmFirstTitle, BM_STUB_TITLE, 'awaited bmSearch must resolve the stub result');
  return { rowCount: sdk.rowCount, needleHits: sdk.needleTitles.length, bmPromiseContract: true };
}

async function runFileResolutionCase() {
  // The only export surface is the ./capabilities/* wildcard: no root barrel, no named shims.
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(pkg.exports || {}),
    ['./capabilities/*'],
    'package.json exports must only expose the ./capabilities/* wildcard',
  );
  assert.equal(pkg.exports['./capabilities/*'], './capabilities/*', 'the wildcard must map 1:1 onto the capabilities directory');
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'index.mjs')), 'the root barrel must stay deleted');

  // Zero machine-global registration: file:// imports resolve from an unrelated cwd.
  const sessionUrl = pathToFileURL(path.join(REPO_ROOT, 'capabilities/session/session.mjs')).href;
  const { stdout: fileOut } = await execFileAsync(
    'node',
    ['--input-type=module', '-e', `const m = await import(${JSON.stringify(sessionUrl)}); console.log(Object.keys(m).length);`],
    { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
  );
  assert.ok(Number(fileOut.trim()) > 0, 'file:// capability imports must resolve from an unrelated cwd (no global node_modules state)');

  // CLI composition entry resolves bare deep paths anywhere via its loader hook.
  const { stdout: hookOut } = await execFileAsync(
    'node',
    [FSTACK_BIN, '-e', "import { listSessions } from 'fstack/capabilities/session/session.mjs'; console.log(typeof listSessions);"],
    { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
  );
  assert.equal(hookOut.trim(), 'function', 'fstack -e must resolve bare deep paths from an unrelated cwd via its loader hook');

  return { exportWildcards: 1 };
}

async function runAgentSdkInEvalCase(ctx, opts) {

  const prompt = [
    '只使用 eval 工具完成（不要用 bash 调 fstack CLI）：',
    '在 eval 的 JS kernel 里通过 fstack 的 SDK（import 进来用）查询本地 session 库，',
    `找出文本里包含 ${NEEDLE} 的会话，`,
    '最后只回复三行：命中数量（用阿拉伯数字）、命中会话的标题、该会话的 tenant。',
  ].join('');

  const { toolCalls, toolEnds, finalText } = await runOmpSingleSkillPrompt(ctx, prompt, opts.model);

  const evalStarts = toolCalls.filter((tc) => tc.tool === 'eval');
  assert.ok(evalStarts.length > 0, 'agent must use the eval tool');
  const sdkCells = evalStarts.filter((tc) => /fstack/.test(String(tc.args?.code || '')));
  assert.ok(
    sdkCells.length > 0,
    `agent must reference the fstack SDK inside eval cells (any import form); eval calls: ${JSON.stringify(evalStarts.map((c) => String(c.args?.code || '').slice(0, 120)))}`,
  );

  const failedEnds = toolEnds.filter((e) => e.tool === 'eval' && e.isError);
  assert.equal(failedEnds.length, 0, `no failed eval cells allowed (detour); failed ends: ${JSON.stringify(failedEnds)}`);

  const bashFstack = toolCalls.filter((tc) => tc.tool === 'bash' && /fstack/.test(JSON.stringify(tc.args || '')));
  assert.equal(bashFstack.length, 0, 'agent must not fall back to the fstack CLI via bash when the prompt pins the eval SDK route');

  assert.ok(finalText.includes(NEEDLE_TITLE), `final answer must name the needle session; got: ${finalText.slice(0, 300)}`);
  assert.ok(!finalText.includes(DECOY_TITLE), `final answer must not name the decoy session; got: ${finalText.slice(0, 300)}`);
  assert.match(finalText, /(?:^|[^0-9])1(?:[^0-9]|$)/, `final answer must report exactly one hit; got: ${finalText.slice(0, 300)}`);
  assert.ok(finalText.toLowerCase().includes('dsh'), `final answer must report the tenant; got: ${finalText.slice(0, 300)}`);

  assert.equal(fs.readdirSync(ctx.workDir).length, 0, 'agent must not leave stray files in cwd');

  return { evalCalls: evalStarts.length, sdkCells: sdkCells.length, answerChars: finalText.length };
}

async function runLiveSmokeCase() {
  const script = path.join(os.tmpdir(), `fstack-omp-live-${process.pid}.mjs`);
  fs.writeFileSync(script, buildSdkProbeScript(false));
  try {
    const { stdout } = await execFileAsync(
      'node',
      [script, NEEDLE],
      { cwd: os.tmpdir(), encoding: 'utf8', timeout: 45_000 },
    );
    const data = JSON.parse(stdout.trim().split('\n').pop());
    assert.ok(data.rowCount >= 1, 'live sessions.db should expose at least one session via the deep-path module API');
    return { rowCount: data.rowCount };
  } finally {
    fs.rmSync(script, { force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const knownCases = new Set(['skill-contract', 'cli-and-sdk', 'file-resolution', 'agent-sdk-in-eval', ...(opts.live ? ['live-smoke'] : [])]);
  if (opts.caseName && !knownCases.has(opts.caseName)) {
    throw new Error(`Unknown case: ${opts.caseName}`);
  }
  const ctx = startOmpEvalFixtures();
  const results = [];
  try {
    const allCases = [
      { name: 'skill-contract', run: () => runSkillContractCase() },
      { name: 'cli-and-sdk', run: () => runCliAndSdkCase(ctx) },
      { name: 'file-resolution', run: () => runFileResolutionCase() },
      ...(opts.noAgent ? [] : [{ name: 'agent-sdk-in-eval', run: () => runAgentSdkInEvalCase(ctx, opts) }]),
      ...(opts.live ? [{ name: 'live-smoke', run: () => runLiveSmokeCase() }] : []),
    ];
    const selected = opts.caseName ? allCases.filter((c) => c.name === opts.caseName) : allCases;
    for (const c of selected) {
      const started = Date.now();
      const detail = await c.run();
      results.push({ name: c.name, ok: true, durationMs: Date.now() - started, detail });
      if (!opts.json) process.stdout.write(`✔ ${c.name} (${Date.now() - started}ms)\n`);
    }
  } finally {
    ctx.close();
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
  }
}

await main();
