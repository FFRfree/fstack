/** Shared (not a task: leading underscore) — mock px0 Workbench as host-side child process + demo git repo. */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const wbId = (dir) => crypto.createHash('sha256').update(`dir\0${dir}`).digest('hex').slice(0, 12);
// Mock workbench as a child process; prints {port}; appends open requests to a JSONL log file.
const SERVER = `
import http from 'node:http'; import crypto from 'node:crypto'; import fs from 'node:fs';
const log = process.argv[1]; const items = new Map(); let origin = '';
const id = (d) => crypto.createHash('sha256').update('dir\\0' + d).digest('hex').slice(0, 12);
const server = http.createServer((req, res) => { let raw = ''; req.on('data', c => raw += c); req.on('end', () => {
  const body = raw ? JSON.parse(raw) : null;
  if (req.method === 'POST' && req.headers.origin !== origin) { res.writeHead(403); return res.end('request did not come from px0'); }
  if (req.method === 'GET' && req.url === '/api/wb/state') { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({ version: '0.1.21', items: [...items.values()] })); }
  if (req.method === 'POST' && req.url === '/api/wb/open') { const t = String(body?.target || ''); const i = id(t); const href = '/w/' + i + '/';
    fs.appendFileSync(log, JSON.stringify({ target: t, id: i }) + '\\n'); items.set(i, { id: i, kind: 'dir', path: t, state: 'running', href });
    res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({ id: i, href })); }
  if (req.method === 'GET' && req.url.startsWith('/w/')) { res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); return res.end('<!doctype html><html><body>px0 mock workbench</body></html>'); }
  res.writeHead(404); res.end('not found'); }); });
server.listen(0, '127.0.0.1', () => { origin = 'http://127.0.0.1:' + server.address().port; process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n'); });
process.stdin.resume(); process.stdin.on('end', () => process.exit(0));`;

export function startMock(logFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', SERVER, logFile], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      // Unref stdio so a failed run (where check() never runs and stop() is never called) cannot pin the runner alive.
      child.stdout.unref?.();
      child.stdin.unref?.();
      resolve({ child, port: JSON.parse(buf.slice(0, i)).port });
    });
    child.on('error', reject);
    child.unref();
  });
}

export const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });


/** Create repo dir under `parent` with src/pricing.ts (+ uncommitted change). Returns canonical paths. */
export function makeDemoRepo(parent, name = 'shop-api') {
  fs.mkdirSync(path.join(parent, name, 'src'), { recursive: true });
  const repoDir = fs.realpathSync(path.join(parent, name));
  const appFile = path.join(repoDir, 'src', 'pricing.ts');
  const lines = ['export function total(items: number[]) {', '  let sum = 0;', '  for (const i of items) sum += i;', '  return sum;', '}', '',
    'export function applyDiscount(sum: number, pct: number) {', '  // fixed rounding here', '  return Math.round(sum * (1 - pct / 100) * 100) / 100;', '}'];
  fs.writeFileSync(appFile, `${lines.join('\n')}\n`);
  git(repoDir, 'init'); git(repoDir, 'config', 'user.email', 'e@e.test'); git(repoDir, 'config', 'user.name', 'E'); git(repoDir, 'add', '.'); git(repoDir, 'commit', '-m', 'init');
  fs.appendFileSync(appFile, '// tweak: discount cap\n');
  return { repoDir, appFile };
}

/** Start mock + write $FSTACK_HOME/config.json. Returns {child, local, logFile, opens()}. */
export async function setupPx0(ctx) {
  const logFile = path.join(ctx.root, 'wb-open.jsonl');
  const mock = await startMock(logFile);
  const local = `http://127.0.0.1:${mock.port}`;
  fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({ capabilities: { px0: true }, px0: { local_url: local, public_url: local, timeout_ms: 5000 } }, null, 2));
  return { child: mock.child, local, logFile, opens: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []), stop() { try { mock.child.stdin.end(); mock.child.kill(); } catch { /* ignore */ } } };
}
