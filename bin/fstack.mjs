#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
/**
 * Unified CLI entrypoint for fstack.
 * - Subcommand mode: `fstack <capability> ...`
 * - Programmatic mode: `fstack run <file|->` or `fstack -e "<code>"` with deep-path imports like `import { ... } from 'fstack/capabilities/<cap>/<file>.mjs'`
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, isCliMain } from '../capabilities/core/env.mjs';

const SUBCOMMANDS = {
  doctor: ['ops/doctor.mjs', 'runDoctorCli'],
  link: ['ops/link.mjs', 'runLinkCli'],
  caps: ['ops/introspect.mjs', 'runCapsCli'],
  api: ['ops/introspect.mjs', 'runApiCli'],
  bm: ['bm/bm.mjs', 'runBmCliEntry'],
  session: ['session/session.mjs', 'runSessionCli'],
  web: ['web/web.mjs', 'runWebCli'],
  wecom: ['wecom/send.mjs', 'runWecomCli'],
  events: ['events/events.mjs', 'runEventsCli'],
  jobs: ['jobs/jobs.mjs', 'runJobsCli'],
  cpr: ['cpr/router.mjs', 'runCprCli'],
  dashboard: ['dashboard/server.mjs', 'runDashboardCli'],
  paseo: ['paseo/paseo.mjs', 'runPaseoCli'],
  browser: ['browser/browser.mjs', 'runBrowserCli'],
  px0: ['px0/px0.mjs', 'runPx0Cli'],
};

let fstackHookRegistered = false;
let cachedExportsMap = null;

function readPackageExports(repoRoot = REPO_ROOT) {
  if (repoRoot === REPO_ROOT && cachedExportsMap) return cachedExportsMap;
  const pkgPath = path.join(repoRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const exportsMap = pkg?.exports && typeof pkg.exports === 'object' ? pkg.exports : { '.': './index.mjs', './*': './*' };
  if (repoRoot === REPO_ROOT) cachedExportsMap = exportsMap;
  return exportsMap;
}

function matchWildcardExport(exportsMap, subpath) {
  for (const [pattern, target] of Object.entries(exportsMap)) {
    if (typeof target !== 'string' || !pattern.includes('*') || !target.includes('*')) continue;
    const starIdx = pattern.indexOf('*');
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      const captured = subpath.slice(prefix.length, subpath.length - suffix.length);
      return target.replace('*', captured);
    }
  }
  return null;
}

/**
 * Resolve an `fstack` or `fstack/*` module specifier using package.json exports.
 */
export function resolveFstackSpecifier(specifier, exportsMap = readPackageExports(), repoRoot = REPO_ROOT) {
  if (typeof specifier !== 'string') return null;
  if (specifier !== 'fstack' && !specifier.startsWith('fstack/')) return null;
  const subpath = specifier === 'fstack' ? '.' : `./${specifier.slice('fstack/'.length)}`;
  const exact = exportsMap[subpath];
  const targetRel = typeof exact === 'string' ? exact : matchWildcardExport(exportsMap, subpath);
  if (!targetRel) return null;
  return pathToFileURL(path.resolve(repoRoot, targetRel)).href;
}

/**
 * Register an ESM resolve hook mapping `'fstack'` and `'fstack/*'` via package.json exports
 * so `fstack run` / `fstack -e` work from any working directory.
 */
export async function registerFstackModuleHook() {
  if (fstackHookRegistered) return;
  fstackHookRegistered = true;
  const exportsMap = readPackageExports(REPO_ROOT);
  const mod = await import('node:module');
  if (typeof mod.registerHooks === 'function') {
    mod.registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = resolveFstackSpecifier(specifier, exportsMap, REPO_ROOT);
        if (resolved) {
          return { url: resolved, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    return;
  }
  const loader = [
    "import path from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    `const REPO_ROOT = ${JSON.stringify(REPO_ROOT)};`,
    `const EXPORTS_MAP = ${JSON.stringify(exportsMap)};`,
    matchWildcardExport.toString(),
    'export async function resolve(specifier, context, nextResolve) {',
    "  if (typeof specifier === 'string' && (specifier === 'fstack' || specifier.startsWith('fstack/'))) {",
    "    const sub = specifier === 'fstack' ? '.' : './' + specifier.slice('fstack/'.length);",
    "    const exact = EXPORTS_MAP[sub];",
    "    const rel = typeof exact === 'string' ? exact : matchWildcardExport(EXPORTS_MAP, sub);",
    '    if (rel) {',
    '      return { url: pathToFileURL(path.resolve(REPO_ROOT, rel)).href, shortCircuit: true };',
    '    }',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  mod.register(`data:text/javascript;base64,${Buffer.from(loader).toString('base64')}`);
}

function printHelp() {
  process.stdout.write([
    'Usage:',
    '  fstack <command> [args...]',
    '  fstack run <file.mjs|-> [args...]   Run ESM script with `import { ... } from "fstack"`',
    '  fstack -e "<code>" [args...]        Evaluate inline ESM code with `fstack` available',
    '',
    'Commands:',
    '  doctor | link | caps | api | bm | session | web | browser | px0 | wecom | events | jobs | cpr | dashboard | paseo',
  ].join('\n') + '\n');
}

async function runCodeOrFile(argv, deps = {}) {
  let code = null;
  let file = null;
  let scriptArgs = [];

  if (argv[0] === '-e' || argv[0] === '--eval') {
    if (argv.length === 2 && (argv[1] === '-h' || argv[1] === '--help')) {
      printHelp();
      return 0;
    }
    code = argv[1];
    if (code === undefined) {
      process.stderr.write('Usage: fstack -e "<code>" [args...]\n');
      return 2;
    }
    scriptArgs = argv.slice(2);
  } else if (argv[0] === '-h' || argv[0] === '--help') {
    printHelp();
    return 0;
  } else if (argv[0] === '-') {
    code = fs.readFileSync(0, 'utf8');
    if (code.trim().length === 0) {
      process.stderr.write('Empty script on stdin\n');
      return 2;
    }
    scriptArgs = argv.slice(1);
  } else if (argv[0] && !argv[0].startsWith('-')) {
    file = path.resolve(argv[0]);
    if (!fs.existsSync(file)) {
      process.stderr.write(`File not found: ${argv[0]}\n`);
      return 1;
    }
    scriptArgs = argv.slice(1);
  } else {
    process.stderr.write('Usage: fstack run <file.mjs|-> [args...] | fstack -e "<code>" [args...]\n');
    return 2;
  }

  await registerFstackModuleHook();

  let tmpDir = null;
  let targetFile = file;
  const prevArgv = process.argv;
  try {
    if (code !== null) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fstack-run-'));
      targetFile = path.join(tmpDir, 'entry.mjs');
      fs.writeFileSync(targetFile, code, 'utf8');
    }
    process.argv = [process.execPath, targetFile, ...scriptArgs];
    const bust = code !== null ? '' : `?fstack_run=${Date.now()}`;
    await (deps.importImpl ?? ((u) => import(u)))(`${pathToFileURL(targetFile).href}${bust}`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? (error.stack || error.message) : String(error)}\n`);
    return 1;
  } finally {
    process.argv = prevArgv;
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

export async function runFstackCli(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    printHelp();
    return 0;
  }

  if (sub === '-e' || sub === '--eval') {
    return runCodeOrFile(argv, deps);
  }

  if (sub === 'run') {
    return runCodeOrFile(argv.slice(1), deps);
  }

  const target = SUBCOMMANDS[sub];
  if (!target) {
    process.stderr.write(`Unknown fstack command: ${sub}\nRun "fstack --help" for usage.\n`);
    return 2;
  }

  const [subpath, exportName] = target;
  await registerFstackModuleHook();
  const resolvedPath = path.join(REPO_ROOT, 'capabilities', subpath);
  const mod = await (deps.importImpl ?? ((u) => import(u)))(pathToFileURL(resolvedPath).href);
  return mod[exportName](argv.slice(1), deps);
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runFstackCli();
}
