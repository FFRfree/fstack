#!/usr/bin/env node
/**
 * Verification router. Deterministic cases live in `test/` (`npm test`); agent-trajectory evals live in
 * `evals/blackbox/`. This script always runs `npm test` and additionally runs the black-box agent suite when
 * modified files can affect skill routing or capability behavior (`--all` forces it, `--no-agent` skips it).
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function run(cmd, args) {
  process.stdout.write(`> ${cmd} ${args.join(' ')}\n`);
  execFileSync(cmd, args, { cwd: REPO_ROOT, stdio: 'inherit' });
}

function changedPaths() {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => line.slice(3).trim().replace(/^.* -> /, ''));
  } catch {
    return [];
  }
}

const args = new Set(process.argv.slice(2));
const noAgent = args.has('--no-agent');
const runAll = args.has('--all');
const files = changedPaths();

run('npm', ['test']);

const needBlackbox = runAll || files.some((f) =>
  f === 'SKILL.md'
  || f === 'package.json'
  || f === 'bin/fstack.mjs'
  || f.startsWith('capabilities/')
  || f.startsWith('evals/blackbox/'));

if (needBlackbox && !noAgent) run('npm', ['run', 'eval:blackbox']);
