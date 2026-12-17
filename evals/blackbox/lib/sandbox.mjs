/**
 * Per-run sandbox for black-box agent evals (no docker).
 *
 * Layout under a fresh temp root:
 *   home/                       -> $HOME (contains .agents/skills/fstack = copied skill, .omp/agent = minimal omp config)
 *   work/                       -> empty cwd
 *   fstack-home/                -> $FSTACK_HOME (seeded by task.fixtures)
 *   bin/                        -> PATH shims: omp, node, bm (symlinks) and `fstack` (-> sandbox skill copy)
 *   tmp/                        -> $TMPDIR
 *
 * Isolation: env-only always (minimal env, HOME redirect, PI_CODING_AGENT_DIR). When `unshare` (user+mount+pid ns)
 * works, the host's agent dirs (~/.agents ~/.fstack ~/.omp ...) are masked with empty tmpfs and the sandbox skill copy is
 * bind-mounted at the host's ~/.agents/skills/fstack so hard-coded absolute skill paths resolve to the sandbox copy.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOST_MASK_DIRS = ['.agents', '.fstack', '.omp', '.gemini', '.claude', '.codex', '.ssh', '.config', '.aws', '.kube'];
const HOME_RUNTIME_DIRS = ['.omp', '.bun', '.cache', '.config', '.local'];
const ignoreHomeRuntime = (r) => HOME_RUNTIME_DIRS.some((d) => r === d || r.startsWith(`${d}/`));

export function which(name, pathVar = process.env.PATH || '') {
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

/** Read exactly one variable from a dotenv-style file. Never reads/returns anything else. */
export function readEnvVar(file, name) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m && m[1] === name) return m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* missing */ }
  return null;
}

function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/** Snapshot a directory: rel path -> "size:sha1" (symlinks recorded by target). Missing dir -> empty. */
export function snapshotDir(dir, { ignore = () => false } = {}) {
  const out = {};
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (ignore(r)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { out[`${r}/`] = 'dir'; walk(full, r); }
      else if (e.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(full)}`;
      else {
        try { const b = fs.readFileSync(full); out[r] = `${b.length}:${crypto.createHash('sha1').update(b).digest('hex').slice(0, 12)}`; }
        catch { out[r] = 'unreadable'; }
      }
    }
  };
  walk(dir, '');
  return out;
}

export function diffSnapshots(before, after) {
  const added = []; const removed = []; const modified = [];
  for (const k of Object.keys(after)) { if (!(k in before)) added.push(k); else if (before[k] !== after[k] && !k.endsWith('/')) modified.push(k); }
  for (const k of Object.keys(before)) if (!(k in after)) removed.push(k);
  return { added, removed, modified, clean: !added.length && !removed.length && !modified.length };
}

function configYml(primaryModel) {
  const lines = ['setupVersion: 2', 'async:', '  enabled: false'];
  if (primaryModel) {
    lines.push('modelRoles:', `  default: ${primaryModel}`, `  smol: ${primaryModel}`, `  slow: ${primaryModel}`);
  }
  return `${lines.join('\n')}\n`;
}

function modelsYml(modelIds, keyEnvName) {
  return [
    '# Minimal sandbox models.yml: only the CPR provider; key is read from the environment, never stored here.',
    'providers:',
    '  cpr:',
    '    baseUrl: http://127.0.0.1:8744/v1',
    '    api: openai-completions',
    `    apiKey: ${keyEnvName}`,
    '    discovery:',
    '      type: openai-models-list',
    '    models:',
    ...modelIds.flatMap((id) => [`      - id: ${id}`, `        name: ${id}`, '        reasoning: true', '        input: [text]']),
    '',
  ].join('\n');
}

let unshareProbe = null;

export function buildMaskPrelude(hostHome, sandboxSkillDir) {
  const lines = ['set -e'];
  for (const d of HOST_MASK_DIRS) {
    const full = path.join(hostHome, d);
    if (fs.existsSync(full)) lines.push(`mount -t tmpfs -o size=1m tmpfs ${shq(full)}`);
  }
  const target = path.join(hostHome, '.agents', 'skills', 'fstack');
  lines.push(`mkdir -p ${shq(target)}`, `mount --bind ${shq(sandboxSkillDir)} ${shq(target)}`);
  return lines.join('\n');
}

export function probeUnshare(hostHome, scratchSkillDir) {
  if (unshareProbe) return unshareProbe;
  if (process.env.FSTACK_BB_NO_UNSHARE === '1') return (unshareProbe = { ok: false, reason: 'disabled via FSTACK_BB_NO_UNSHARE=1' });
  const bin = which('unshare');
  if (!bin) return (unshareProbe = { ok: false, reason: 'unshare not found' });
  const r = spawnSync(bin, ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', 'sh', '-c', `${buildMaskPrelude(hostHome, scratchSkillDir)}\nexec true`], { encoding: 'utf8', timeout: 15_000 });
  unshareProbe = r.status === 0 ? { ok: true, bin } : { ok: false, reason: `probe failed: ${(r.stderr || r.error?.message || '').trim().slice(0, 200)}` };
  return unshareProbe;
}

/**
 * Create a sandbox. Returns ctx-like object; call close() to delete.
 * @param {{repoRoot:string, models:string[], keep?:boolean, runDir?:string}} opts
 */
export function createSandbox({ repoRoot, models = [], model = null, keep = false, hostHome = os.homedir(), envFile = path.join(os.homedir(), '.fstack', '.env') }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-bb-'));
  const home = path.join(root, 'home');
  const workDir = path.join(root, 'work');
  const fstackHome = path.join(root, 'fstack-home');
  const binDir = path.join(root, 'bin');
  const tmpDir = path.join(root, 'tmp');
  const skillDir = path.join(home, '.agents', 'skills', 'fstack');
  const agentDir = path.join(home, '.omp', 'agent');
  for (const d of [home, workDir, fstackHome, binDir, tmpDir, agentDir, path.dirname(skillDir)]) fs.mkdirSync(d, { recursive: true });

  // Installed-skill copy (no .git/node_modules/evals/.data/.env at any depth).
  fs.cpSync(repoRoot, skillDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(repoRoot, src);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return !['.git', 'node_modules', 'evals', '.data'].includes(top) && path.basename(src) !== '.env';
    },
  });

  // PATH shims.
  const link = (name, target) => { if (target) { try { fs.symlinkSync(target, path.join(binDir, name)); } catch { /* ignore */ } } };
  link('omp', which('omp'));
  link('node', process.execPath);
  link('bm', which('bm'));
  link('fstack', path.join(skillDir, 'bin', 'fstack.mjs'));
  const sysPath = ['/usr/local/bin', '/usr/bin', '/bin'].filter((p) => fs.existsSync(p));

  // Minimal omp config; the CPR key is passed through the environment only.
  const allModels = model ? [model, ...models] : models;
  const modelIds = [...new Set(allModels.map((m) => m.replace(/^cpr\//, '')))];
  fs.writeFileSync(path.join(agentDir, 'models.yml'), modelsYml(modelIds, 'CPR_TENANT_OMP_KEY'));
  fs.writeFileSync(path.join(agentDir, 'config.yml'), configYml(model || allModels[0] || null));

  const env = {
    PATH: [binDir, ...sysPath].join(path.delimiter),
    HOME: home,
    FSTACK_HOME: fstackHome,
    PI_CODING_AGENT_DIR: agentDir,
    TMPDIR: tmpDir,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
  };
  const key = readEnvVar(envFile, 'CPR_TENANT_OMP_KEY');
  if (key) env.CPR_TENANT_OMP_KEY = key;

  const sb = {
    root, home, workDir, fstackHome, binDir, tmpDir, skillDir, agentDir, env, repoRoot, hostHome,
    hasCprKey: !!key,
    isolation: 'env-only',
    snapshots: {},
    snapshotAll() {
      sb.snapshots.fstackHome = snapshotDir(fstackHome);
      sb.snapshots.work = snapshotDir(workDir);
      sb.snapshots.home = snapshotDir(home, { ignore: ignoreHomeRuntime });
    },
    /** Diffs vs. the snapshot taken right before the agent started (tool runtime dirs ignored for HOME). */
    residue() {
      return {
        fstackHome: diffSnapshots(sb.snapshots.fstackHome || {}, snapshotDir(fstackHome)),
        work: diffSnapshots(sb.snapshots.work || {}, snapshotDir(workDir)),
        home: diffSnapshots(sb.snapshots.home || {}, snapshotDir(home, { ignore: ignoreHomeRuntime })),
      };
    },
    /** Wrap an argv for execution inside the sandbox; returns {cmd,args,isolation}. */
    wrap(cmd, args) {
      const probe = probeUnshare(hostHome, skillDir);
      if (!probe.ok) { sb.isolation = `env-only (${probe.reason})`; return { cmd, args }; }
      sb.isolation = 'unshare(user,mount,pid)+env';
      return {
        cmd: probe.bin,
        args: ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--mount-proc', 'sh', '-c', `${buildMaskPrelude(hostHome, skillDir)}\nexec "$@"`, 'sh', cmd, ...args],
      };
    },
    close() { if (!keep) fs.rmSync(root, { recursive: true, force: true }); },
  };
  return sb;
}
