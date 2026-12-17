/**
 * Deterministic capability status (`fstack caps`) and live SDK introspection (`fstack api`).
 * Replaces prose capability/function tables in SKILL.md with runtime truth.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  REPO_ROOT,
  isCapabilityEnabled,
  isCliMain,
  loadConfig,
  resolveHome,
} from '../core/env.mjs';

export const CAPABILITY_SPECS = [
  {
    name: 'bm',
    scope: 'workstation',
    configKey: 'bm',
    cli: 'fstack bm',
    modules: ['capabilities/bm/bm.mjs'],
    readme: 'capabilities/bm/README.md',
  },
  {
    name: 'session',
    scope: 'workstation',
    configKey: 'session',
    cli: 'fstack session',
    modules: [
      'capabilities/session/session.mjs',
      'capabilities/session/export.mjs',
      'capabilities/session/import.mjs',
    ],
    readme: 'capabilities/session/README.md',
  },
  {
    name: 'web',
    scope: 'workstation',
    configKey: 'web',
    cli: 'fstack web',
    modules: ['capabilities/web/web.mjs'],
    readme: 'capabilities/web/README.md',
  },
  {
    name: 'browser',
    scope: 'workstation',
    configKey: 'browser',
    cli: 'fstack browser',
    modules: ['capabilities/browser/browser.mjs'],
    readme: 'capabilities/browser/README.md',
  },
  {
    name: 'px0',
    scope: 'workstation',
    configKey: 'px0',
    cli: 'fstack px0',
    modules: ['capabilities/px0/px0.mjs'],
    readme: 'capabilities/px0/README.md',
  },
  {
    name: 'paseo',
    scope: 'workstation',
    configKey: 'paseo',
    cli: 'fstack paseo',
    modules: ['capabilities/paseo/paseo.mjs'],
    readme: 'capabilities/paseo/README.md',
  },
  {
    name: 'ops',
    scope: 'core',
    configKey: null,
    cli: 'fstack doctor | link | caps | api',
    modules: [
      'capabilities/ops/doctor.mjs',
      'capabilities/ops/link.mjs',
      'capabilities/ops/introspect.mjs',
    ],
    readme: 'capabilities/ops/README.md',
  },
  {
    name: 'cpr',
    scope: 'host',
    configKey: 'cpr',
    cli: 'fstack cpr',
    modules: ['capabilities/cpr/router.mjs', 'capabilities/cpr/ledger.mjs'],
    readme: 'capabilities/cpr/README.md',
  },
  {
    name: 'dashboard',
    scope: 'host',
    configKey: 'dashboard',
    cli: 'fstack dashboard',
    modules: ['capabilities/dashboard/server.mjs'],
    readme: 'capabilities/dashboard/README.md',
  },
  {
    name: 'events',
    scope: 'host',
    configKey: 'events',
    cli: 'fstack events',
    modules: ['capabilities/events/events.mjs'],
    readme: 'capabilities/events/README.md',
  },
  {
    name: 'jobs',
    scope: 'host',
    configKey: 'jobs',
    cli: 'fstack jobs',
    modules: ['capabilities/jobs/jobs.mjs'],
    readme: 'capabilities/jobs/README.md',
  },
  {
    name: 'wecom',
    scope: 'host',
    configKey: 'wecom',
    cli: 'fstack wecom',
    modules: ['capabilities/wecom/send.mjs'],
    readme: 'capabilities/wecom/README.md',
  },
];

function capEnabled(config, spec) {
  if (!spec.configKey) return true;
  if (spec.name === 'web') {
    return isCapabilityEnabled(config, 'web')
      || isCapabilityEnabled(config, 'web.exa')
      || isCapabilityEnabled(config, 'web.opencli');
  }
  return isCapabilityEnabled(config, spec.configKey);
}

export function inspectCapabilities({ homeDir, env = process.env, config, repoRoot = REPO_ROOT } = {}) {
  const resolvedHome = homeDir ? path.resolve(homeDir) : resolveHome(env);
  const cfg = config ?? loadConfig({ homeDir: resolvedHome, env });
  const capabilities = CAPABILITY_SPECS.map((spec) => ({
    name: spec.name,
    scope: spec.scope,
    enabled: capEnabled(cfg, spec),
    cli: spec.cli,
    modules: spec.modules.map((m) => `fstack/${m}`),
    readme: spec.readme,
    readmeExists: fs.existsSync(path.join(repoRoot, spec.readme)),
  }));
  return {
    home: resolvedHome,
    configPath: cfg?._meta?.configPath ?? path.join(resolvedHome, 'config.json'),
    configExists: Boolean(cfg?._meta?.exists),
    capabilities,
  };
}

function readBalancedParens(src, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return src.slice(openIdx, i + 1);
    }
  }
  return null;
}

function extractSignature(name, value) {
  if (typeof value !== 'function') return name;
  const src = Function.prototype.toString.call(value).replace(/\s+/g, ' ').trim();
  if (src.startsWith('class ')) return `class ${name}`;
  const fnPrefix = /^(?:async\s+)?function(?:\s+[\w$]+)?\s*\(/.exec(src);
  if (fnPrefix) {
    const params = readBalancedParens(src, fnPrefix[0].length - 1);
    if (params) return `${name}${params}`;
  }
  const arrowParen = /^(?:async\s+)?\(/.exec(src);
  if (arrowParen) {
    const params = readBalancedParens(src, arrowParen[0].length - 1);
    if (params) return `${name}${params}`;
  }
  const arrowBare = /^(?:async\s+)?([\w$]+)\s*=>/.exec(src);
  if (arrowBare) return `${name}(${arrowBare[1]})`;
  return `${name}()`;
}

export async function inspectApi(capName, { homeDir, env = process.env, config, repoRoot = REPO_ROOT } = {}) {
  const report = inspectCapabilities({ homeDir, env, config, repoRoot });
  if (!capName) {
    return report;
  }
  const spec = CAPABILITY_SPECS.find((c) => c.name === capName);
  if (!spec) {
    return null;
  }
  const entry = report.capabilities.find((c) => c.name === capName);
  const modules = [];
  for (const rel of spec.modules) {
    const abs = path.join(repoRoot, rel);
    const fileUrl = pathToFileURL(abs).href;
    const mod = await import(fileUrl);
    const exportsList = Object.keys(mod)
      .sort()
      .map((key) => ({
        name: key,
        kind: typeof mod[key],
        signature: extractSignature(key, mod[key]),
      }));
    modules.push({
      specifier: `fstack/${rel}`,
      fileUrl,
      exports: exportsList,
    });
  }
  return {
    ...entry,
    modules,
  };
}

function parseFlags(argv) {
  let json = false;
  let help = false;
  const positionals = [];
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') help = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else positionals.push(arg);
  }
  return { json, help, positionals };
}

export function runCapsCli(argv = process.argv.slice(2), deps = {}) {
  let flags;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (flags.help || flags.positionals.length > 0) {
    if (!flags.help && flags.positionals.length > 0) {
      process.stderr.write(`Unexpected argument: ${flags.positionals[0]}\n`);
      return 2;
    }
    process.stdout.write('Usage: fstack caps [--json]\n');
    return 0;
  }
  const report = inspectCapabilities({
    homeDir: deps.homeDir,
    env: deps.env ?? process.env,
    config: deps.config,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
  });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  const enabledWs = report.capabilities.filter((c) => c.enabled && c.scope !== 'host').map((c) => c.name);
  const enabledHost = report.capabilities.filter((c) => c.enabled && c.scope === 'host').map((c) => c.name);
  const disabled = report.capabilities.filter((c) => !c.enabled).map((c) => c.name);
  process.stdout.write([
    `home: ${report.home} (${report.configExists ? 'config.json' : 'no config.json'})`,
    `enabled (workstation): ${enabledWs.join(', ') || '(none)'}`,
    `enabled (host): ${enabledHost.join(', ') || '(none)'}`,
    `disabled: ${disabled.join(', ') || '(none)'}`,
  ].join('\n') + '\n');
  return 0;
}

export async function runApiCli(argv = process.argv.slice(2), deps = {}) {
  let flags;
  try {
    flags = parseFlags(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (flags.help) {
    process.stdout.write('Usage: fstack api [capability] [--json]\n');
    return 0;
  }
  if (flags.positionals.length > 1) {
    process.stderr.write('Usage: fstack api [capability] [--json]\n');
    return 2;
  }
  const capName = flags.positionals[0] || '';
  const data = await inspectApi(capName, {
    homeDir: deps.homeDir,
    env: deps.env ?? process.env,
    config: deps.config,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
  });
  if (!data) {
    process.stderr.write(`Unknown capability: ${capName}\nAvailable: ${CAPABILITY_SPECS.map((c) => c.name).join(', ')}\n`);
    return 2;
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return 0;
  }
  if (!capName) {
    for (const c of data.capabilities) {
      process.stdout.write(`${c.name.padEnd(10)} ${c.enabled ? 'on ' : 'off'}  ${c.cli.padEnd(28)} ${c.modules[0]}\n`);
    }
    return 0;
  }
  const lines = [
    `${data.name} (${data.enabled ? 'enabled' : 'disabled'}, ${data.scope})`,
    `cli: ${data.cli} --help`,
    `doc: ${data.readme}`,
  ];
  for (const mod of data.modules) {
    lines.push(`import: ${mod.specifier}`);
    lines.push(`eval:   ${mod.fileUrl}`);
    for (const exp of mod.exports) {
      lines.push(`  - ${exp.signature}`);
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runApiCli();
}
