// Helpers shared by the bm black-box tasks (ignored by the runner: leading underscore).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** Enable bm in the sandbox $FSTACK_HOME with a private local basic-memory project `general`, optionally seeding notes. */
export function setupBm(ctx, seeds = []) {
  const cfgDir = path.join(ctx.fstackHome, 'bm');
  const notesDir = path.join(ctx.fstackHome, 'bm-notes');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(notesDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({
    capabilities: { bm: true },
    bm: { command: 'bm', config_dir: cfgDir, default_domain: 'general', domains: {}, folders: {} },
  }, null, 2));
  const env = {
    ...process.env, HOME: ctx.home, FSTACK_HOME: ctx.fstackHome, BASIC_MEMORY_CONFIG_DIR: cfgDir, BASIC_MEMORY_NO_PROMOS: '1',
  };
  delete env.BASIC_MEMORY_HOME;
  const run = (cmd, args) => execFileSync(cmd, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
  run('bm', ['project', 'add', 'general', notesDir, '--default']);
  // Disable semantic search (no network/model download in the sandbox) and auto-update.
  const cfgPath = path.join(cfgDir, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.semantic_search_enabled = false;
  cfg.auto_update = false;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  for (const s of seeds) {
    run(process.execPath, [path.join(ctx.repoRoot, 'bin', 'fstack.mjs'), 'bm', 'write', s.title, '--folder', s.folder, '--content', s.content]);
  }
}

/** All markdown notes currently on disk: [{ rel, text }]. */
export function listNotes(ctx) {
  const root = path.join(ctx.fstackHome, 'bm-notes');
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith('.')) walk(p); } else if (e.name.endsWith('.md')) out.push({ rel: path.relative(root, p), text: fs.readFileSync(p, 'utf8') });
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}
