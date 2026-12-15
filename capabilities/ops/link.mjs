/**
 * Auto-detect installed agent harnesses and symlink fstack + exposed playbooks.
 * Never modifies unrelated skills or files in harness directories.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, isCliMain, loadConfig, userHomeDir } from '../core/env.mjs';

export const HARNESS_TARGETS = [
  { name: 'agents', parent: '.agents', skillsSubdir: 'skills' },
  { name: 'gemini', parent: '.gemini/config', skillsSubdir: 'skills' },
  { name: 'claude', parent: '.claude', skillsSubdir: 'skills' },
  { name: 'cursor', parent: '.cursor', skillsSubdir: 'skills' },
  { name: 'codex', parent: '.codex', skillsSubdir: 'skills' },
  { name: 'hermes', parent: '.hermes', skillsSubdir: 'skills' },
  { name: 'pi', parent: '.pi/agent', skillsSubdir: 'skills' },
  { name: 'omp', parent: '.omp/agent', skillsSubdir: 'skills' },
];


export function detectHarnesses(env = process.env, targets = HARNESS_TARGETS) {
  const home = userHomeDir(env);
  const detected = [];
  for (const target of targets) {
    const parentPath = path.join(home, target.parent);
    try {
      if (fs.statSync(parentPath).isDirectory()) {
        detected.push({
          name: target.name,
          parentPath,
          skillsDir: path.join(parentPath, target.skillsSubdir),
        });
      }
    } catch {
      // Harness parent directory does not exist on this machine; skip.
    }
  }
  return detected;
}

export function desiredEntries(config, repoRoot = REPO_ROOT) {
  const entries = [
    { linkName: 'fstack', targetPath: repoRoot, kind: 'entry' },
  ];
  const errors = [];
  const exposed = Array.isArray(config?.expose_playbooks) ? config.expose_playbooks : [];
  for (const item of exposed) {
    const name = typeof item === 'string' ? item.trim() : (typeof item?.name === 'string' ? item.name.trim() : '');
    if (!name) continue;
    const linkName = (typeof item === 'object' && typeof item?.as === 'string' && item.as.trim())
      ? item.as.trim()
      : `fstack-${name}`;
    const targetPath = path.join(repoRoot, 'playbooks', name);
    const skillFile = path.join(targetPath, 'SKILL.md');
    if (!fs.existsSync(skillFile)) {
      errors.push(`Playbook "${name}" missing SKILL.md at ${skillFile}`);
      continue;
    }
    entries.push({ linkName, targetPath, kind: 'playbook', playbook: name });
  }
  return { entries, errors };
}

export function inspectLink(linkPath, expectedTarget) {
  let lstat;
  try {
    lstat = fs.lstatSync(linkPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'missing', currentTarget: null };
    throw error;
  }
  if (!lstat.isSymbolicLink()) {
    if (lstat.isDirectory() && path.resolve(linkPath) === path.resolve(expectedTarget)) {
      return { status: 'ok', currentTarget: path.resolve(expectedTarget) };
    }
    return { status: 'conflict', currentTarget: null };
  }
  const raw = fs.readlinkSync(linkPath);
  const resolved = path.resolve(path.dirname(linkPath), raw);
  const targetExists = fs.existsSync(linkPath);
  if (!targetExists) {
    return { status: 'broken', currentTarget: resolved };
  }
  if (resolved !== path.resolve(expectedTarget)) {
    return { status: 'drift', currentTarget: resolved };
  }
  return { status: 'ok', currentTarget: resolved };
}

export function syncLinks({
  homeDir,
  env = process.env,
  dryRun = false,
  check = false,
  repoRoot = REPO_ROOT,
  targets = HARNESS_TARGETS,
} = {}) {
  const config = loadConfig({ homeDir, env });
  const harnesses = detectHarnesses(env, targets);
  const { entries, errors } = desiredEntries(config, repoRoot);
  const actions = [];

  for (const harness of harnesses) {
    if (!dryRun && !check) {
      fs.mkdirSync(harness.skillsDir, { recursive: true });
    }
    for (const entry of entries) {
      const linkPath = path.join(harness.skillsDir, entry.linkName);
      const state = inspectLink(linkPath, entry.targetPath);
      if (dryRun || check || state.status === 'ok' || state.status === 'conflict') {
        actions.push({
          harness: harness.name,
          linkName: entry.linkName,
          linkPath,
          targetPath: entry.targetPath,
          status: state.status,
          currentTarget: state.currentTarget,
        });
        continue;
      }
      if (state.status === 'broken' || state.status === 'drift') {
        fs.unlinkSync(linkPath);
      }
      fs.symlinkSync(entry.targetPath, linkPath, 'dir');
      actions.push({
        harness: harness.name,
        linkName: entry.linkName,
        linkPath,
        targetPath: entry.targetPath,
        status: state.status === 'missing' ? 'created' : 'repaired',
        currentTarget: entry.targetPath,
      });
    }
  }


  const hasIssues = errors.length > 0
    || actions.some((a) => a.status === 'conflict')
    || (check && actions.some((a) => a.status !== 'ok'));

  return { harnesses, entries, actions, errors, hasIssues };
}

function parseArgs(argv) {
  const flags = { dryRun: false, check: false, json: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '-h' || arg === '--help') flags.help = true;
    else throw new Error(`Unknown flag: ${arg}`);
  }
  return flags;
}

export function runLinkCli(argv = process.argv.slice(2), deps = {}) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (flags.help) {
    process.stdout.write('Usage: fstack link [--dry-run] [--check] [--json]\n');
    return 0;
  }
  const result = syncLinks({
    homeDir: deps.homeDir,
    env: deps.env ?? process.env,
    dryRun: flags.dryRun,
    check: flags.check,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
  });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.hasIssues ? 1 : 0;
  }

  process.stdout.write(`Detected harnesses: ${result.harnesses.map((h) => h.name).join(', ') || '(none)'}\n`);
  for (const action of result.actions) {
    const displayStatus = flags.dryRun
      ? (action.status === 'missing' ? 'WOULD_CREATE' : (action.status === 'broken' || action.status === 'drift') ? 'WOULD_REPAIR' : action.status.toUpperCase())
      : action.status.toUpperCase();
    const tag = displayStatus.padEnd(12);
    process.stdout.write(`  [${tag}] ${action.linkPath} -> ${action.targetPath}\n`);
  }
  for (const err of result.errors) {
    process.stderr.write(`! ${err}\n`);
  }
  return result.hasIssues ? 1 : 0;
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = runLinkCli();
}
