/**
 * Thin wrapper over official Basic Memory (`bm`) CLI.
 * Zero daemon/socket indirection — delegates directly to `bm`, `bm project`, and `bm tool`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertCapabilityEnabled, expandHome, isCapabilityEnabled, isCliMain, loadConfig } from '../core/env.mjs';
import { emitEvent } from '../events/events.mjs';
import { findExecutable } from '../ops/doctor.mjs';

export const EDIT_OPS = {
  append: 'append',
  prepend: 'prepend',
  'find-replace': 'find_replace',
  'replace-section': 'replace_section',
  'insert-before-section': 'insert_before_section',
  'insert-after-section': 'insert_after_section',
};

const BM_SUBCOMMANDS = new Set([
  'status', 'projects', 'search', 'read', 'write', 'observe', 'edit', 'ls', 'recent', 'delete',
]);

export function appendSectionLine(body, heading, line) {
  const rows = String(body || '').replace(/\n+$/, '').split('\n');
  const idx = rows.findIndex((r) => r.trim() === heading);
  if (idx < 0) {
    const base = String(body || '').replace(/\n+$/, '');
    return `${base ? `${base}\n\n` : ''}${heading}\n${line}\n`;
  }
  let end = rows.length;
  for (let i = idx + 1; i < rows.length; i += 1) {
    if (rows[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  const section = rows.slice(idx + 1, end);
  while (section.length > 0 && section[section.length - 1].trim().length === 0) section.pop();
  const tail = end < rows.length ? ['', ...rows.slice(end)] : [];
  return `${[...rows.slice(0, idx + 1), ...section, line, ...tail].join('\n')}\n`;
}

export function sectionBody(body, heading) {
  const rows = String(body || '').replace(/\n+$/, '').split('\n');
  const idx = rows.findIndex((r) => r.trim() === heading);
  if (idx < 0) return null;
  let end = rows.length;
  for (let i = idx + 1; i < rows.length; i += 1) {
    if (rows[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  return rows.slice(idx + 1, end).join('\n').replace(/^\n+|\n+$/g, '');
}

export function resolveBmConfig({ homeDir, config, env = process.env } = {}) {
  const cfg = config ?? loadConfig({ homeDir, env });
  const bm = cfg.bm || {};
  return {
    command: env.FSTACK_BM_BIN || bm.command || 'bm',
    configDir: expandHome(env.FSTACK_BM_CONFIG_DIR || bm.config_dir || '', env),
    defaultDomain: bm.default_domain || 'general',
    domains: bm.domains || {},
    folders: bm.folders || {},
  };
}

export function resolveProject(bmCfg, cwd, explicit) {
  if (explicit && explicit.trim()) return explicit.trim();
  const base = path.basename(path.resolve(cwd || process.cwd()));
  for (const [domain, workspaces] of Object.entries(bmCfg.domains)) {
    if (Array.isArray(workspaces) && workspaces.includes(base)) return domain;
  }
  return bmCfg.defaultDomain;
}

export function stripProjectPrefix(ref, project) {
  const value = String(ref ?? '').trim();
  if (!project || !value) return value;
  const prefix = `${project}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

export function buildBmEnv(bmCfg, env = process.env) {
  const out = { ...env, BASIC_MEMORY_NO_PROMOS: '1' };
  if (bmCfg.configDir) out.BASIC_MEMORY_CONFIG_DIR = bmCfg.configDir;
  delete out.BASIC_MEMORY_HOME;
  return out;
}

export function parseBmJson(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return JSON.parse(raw);
    } catch {
      // fall through to line scan
    }
  }
  // bm CLI often prints "Basic Memory initialized ✓" before JSON
  const idx = raw.search(/^\s*[{\[]/m);
  if (idx >= 0) {
    try {
      return JSON.parse(raw.slice(idx));
    } catch {
      return null;
    }
  }
  return null;
}

function assertStringParam(value, fieldName, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') {
    throw new Error(`bm ${fieldName} must be a string (got ${typeof value})`);
  }
  if (!allowEmpty && value.trim().length === 0) {
    throw new Error(`bm ${fieldName} must be a non-empty string`);
  }
  return value;
}

export function runBmCli(bmCfg, args, { env = process.env, execFileSync: execImpl = execFileSync } = {}) {
  const bin = findExecutable(bmCfg.command, env) || bmCfg.command;
  try {
    return execImpl(bin, args, {
      encoding: 'utf8',
      env: buildBmEnv(bmCfg, env),
      timeout: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const parsedOut = parseBmJson(error?.stdout);
    if (parsedOut && typeof parsedOut === 'object' && parsedOut.error) {
      const hint = parsedOut.permalink ? ` (existing: ${parsedOut.permalink})` : '';
      throw new Error(`bm ${args.slice(0, 2).join(' ')} failed: ${parsedOut.error}${hint}`);
    }
    const stderrText = String(error?.stderr || '').trim();
    const errLines = stderrText
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0 && !l.startsWith('Command failed:'))
      .slice(-4)
      .join(' | ');
    const msg = errLines || (error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error));
    throw new Error(`bm ${args.slice(0, 2).join(' ')} failed: ${msg}`);
  }
}

export function emitBmMutation(action, project, detail, deps = {}) {
  const env = deps.env ?? process.env;
  try {
    const cfg = deps.config ?? loadConfig({ homeDir: deps.homeDir, env });
    if (!isCapabilityEnabled(cfg, 'events', false)) return false;
    emitEvent(
      { type: 'bm.mutated', source: 'fstack:bm', subject: project, dedupeKey: `bm:${project}`, data: { action, detail, domain: project } },
      { homeDir: deps.homeDir, config: cfg, env },
    );
    return true;
  } catch {
    // Best-effort event emission never blocks bm writes
    return false;
  }
}

function prepareBmContext(params = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const config = deps.config ?? loadConfig({ homeDir: deps.homeDir, env });
  assertCapabilityEnabled(config, 'bm', false);
  const bmCfg = resolveBmConfig({ homeDir: deps.homeDir, config, env });
  const project = resolveProject(bmCfg, deps.cwd, params.project);
  const execImpl = deps.execFileSync ?? execFileSync;
  return { env, config, bmCfg, project, execImpl };
}

export async function bmStatus(params = {}, deps = {}) {
  const { env, bmCfg, execImpl } = prepareBmContext(params, deps);
  const out = runBmCli(bmCfg, ['status'], { env, execFileSync: execImpl });
  return { text: out.trim() };
}

export async function bmProjects(params = {}, deps = {}) {
  const { env, bmCfg, execImpl } = prepareBmContext(params, deps);
  const out = runBmCli(bmCfg, ['tool', 'list-projects'], { env, execFileSync: execImpl });
  return parseBmJson(out) ?? { text: out.trim() };
}

export async function bmSearch(params = {}, deps = {}) {
  const query = assertStringParam(params.query, 'query');
  const { env, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const cliArgs = ['tool', 'search-notes', query, '--project', project, '--page-size', String(params.limit ?? 10)];
  if (params.mode === 'permalink') cliArgs.push('--permalink');
  else if (params.mode === 'title') cliArgs.push('--title');
  else if (params.mode === 'vector') cliArgs.push('--vector');
  else if (params.mode === 'hybrid') cliArgs.push('--hybrid');
  for (const t of params.tags || []) cliArgs.push('--tag', t);
  const out = runBmCli(bmCfg, cliArgs, { env, execFileSync: execImpl });
  return { project, ...(parseBmJson(out) ?? { text: out.trim() }) };
}

export async function bmRead(params = {}, deps = {}) {
  const rawRef = assertStringParam(params.ref, 'ref');
  const { env, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const ref = stripProjectPrefix(rawRef, project);
  const out = runBmCli(bmCfg, ['tool', 'read-note', ref, '--project', project], { env, execFileSync: execImpl });
  const parsed = parseBmJson(out);
  if (parsed && parsed.content === null && !parsed.permalink) {
    const related = Array.isArray(parsed.related_results)
      ? parsed.related_results.slice(0, 3).map((r) => r.permalink).filter(Boolean)
      : [];
    const hint = related.length > 0 ? ` (similar: ${related.join(', ')})` : '';
    throw new Error(`Note not found: ${ref}${hint}`);
  }
  return { project, ...(parsed ?? { content: out.trim() }) };
}

export async function bmWrite(params = {}, deps = {}) {
  const title = assertStringParam(params.title, 'title');
  const content = assertStringParam(params.content ?? '', 'content', { allowEmpty: true });
  const { env, config, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const folder = params.folder || bmCfg.folders[project] || 'notes';
  const cliArgs = ['tool', 'write-note', '--title', title, '--folder', folder, '--content', content, '--project', project];
  if (params.type) cliArgs.push('--type', params.type);
  for (const t of params.tags || []) cliArgs.push('--tags', t);
  const out = runBmCli(bmCfg, cliArgs, { env, execFileSync: execImpl });
  const parsed = parseBmJson(out) ?? { text: out.trim() };
  if (params.emitEvent !== false) {
    emitBmMutation('write', project, parsed.permalink || `${folder}/${title}`, { ...deps, config, env });
  }
  return { project, ...parsed };
}

export async function bmEdit(params = {}, deps = {}) {
  const rawRef = assertStringParam(params.ref, 'ref');
  const content = assertStringParam(params.content, 'content', { allowEmpty: true });
  const op = EDIT_OPS[params.op];
  if (!op) throw new Error(`Unknown --op "${params.op}"`);
  const { env, config, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const ref = stripProjectPrefix(rawRef, project);
  const cliArgs = ['tool', 'edit-note', ref, '--operation', op, '--content', content, '--project', project];
  if (params.section) cliArgs.push('--section', params.section);
  if (params.find) cliArgs.push('--find-text', params.find);
  if (params.expected !== undefined) cliArgs.push('--expected-replacements', String(params.expected));
  const out = runBmCli(bmCfg, cliArgs, { env, execFileSync: execImpl });
  const parsed = parseBmJson(out) ?? { text: out.trim() };
  if (params.emitEvent !== false) {
    emitBmMutation('edit', project, `${parsed.permalink || ref} ${op}`, { ...deps, config, env });
  }
  return { project, ...parsed };
}

export async function bmObserve(params = {}, deps = {}) {
  const rawRef = assertStringParam(params.ref, 'ref');
  const text = assertStringParam(params.text, 'text');
  const line = text.startsWith('- ') ? text : `- ${text}`;
  const note = await bmRead({ ref: rawRef, project: params.project }, deps);
  const next = appendSectionLine(note.content || '', '## Observations', line);
  const body = sectionBody(next, '## Observations') || line;
  const edited = await bmEdit({
    ref: note.permalink || rawRef,
    op: 'replace-section',
    section: '## Observations',
    content: body,
    project: note.project || params.project,
    emitEvent: params.emitEvent,
  }, deps);
  return { project: note.project, line, ...edited };
}

export async function bmRecent(params = {}, deps = {}) {
  const { env, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const cliArgs = ['tool', 'recent-activity', '--project', project, '--page-size', String(params.limit ?? 10)];
  if (params.timeframe) cliArgs.push('--timeframe', params.timeframe);
  const out = runBmCli(bmCfg, cliArgs, { env, execFileSync: execImpl });
  return { project, results: parseBmJson(out) ?? out.trim() };
}

const DEFAULT_BM_LS_LIMIT = 50;
const GIT_PATH_RE = /(?:^|[\s/])\.git(?:\/|$)/;
const LS_HEADER_RE = /^Files in .+:\s*$/i;
const LS_FOOTER_RE = /^Total:\s*\d+\s+files?\s*$/i;

function groupLsItems(lines, hasHeader) {
  const items = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    if (hasHeader && items.length > 0 && /^\s*\d+\s+/.test(items[items.length - 1]) && !/^\s*\d+\s+/.test(line)) {
      items[items.length - 1] = `${items[items.length - 1]}\n${line}`;
    } else {
      items.push(line);
    }
  }
  return items;
}

export function formatBmLsOutput(rawText, { limit = DEFAULT_BM_LS_LIMIT, all = false, includeGit = false } = {}) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    return { text: '', total: 0, shown: 0, omitted: 0, filteredGit: 0, truncated: false };
  }
  const rawLines = trimmed.split(/\r?\n/);
  const header = rawLines.length > 0 && LS_HEADER_RE.test(rawLines[0]) ? rawLines.shift() : null;
  const footer = rawLines.length > 0 && LS_FOOTER_RE.test(rawLines[rawLines.length - 1].trim())
    ? rawLines.pop().trim()
    : null;

  const items = groupLsItems(rawLines, Boolean(header));
  let filteredGit = 0;
  const kept = includeGit
    ? items
    : items.filter((item) => {
        if (GIT_PATH_RE.test(item)) {
          filteredGit += 1;
          return false;
        }
        return true;
      });

  const maxItems = all ? Infinity : Math.floor(limit);
  const visible = maxItems < kept.length ? kept.slice(0, maxItems) : kept;
  const omitted = kept.length - visible.length;
  const truncated = omitted > 0;

  const parts = [];
  if (header) parts.push(header);
  if (visible.length > 0) parts.push(...visible);
  if (footer) {
    if (header || visible.length > 0) parts.push('');
    parts.push(footer);
  }
  if (truncated) {
    parts.push(`... (${omitted} more items omitted; pass --all or --limit <n> to see more)`);
  }
  return {
    text: parts.join('\n'),
    total: kept.length,
    shown: visible.length,
    omitted,
    filteredGit,
    truncated,
  };
}

export async function bmLs(params = {}, deps = {}) {
  const all = Boolean(params.all);
  const limit = all ? Infinity : (params.limit === undefined ? DEFAULT_BM_LS_LIMIT : Number(params.limit));
  if (!all && (!Number.isFinite(limit) || limit <= 0)) {
    throw new Error(`bm ls limit must be a positive number (got ${params.limit})`);
  }
  const { env, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const cliArgs = ['project', 'ls', '--name', project];
  if (params.path) cliArgs.push(params.path);
  const out = runBmCli(bmCfg, cliArgs, { env, execFileSync: execImpl });
  const formatted = formatBmLsOutput(out, {
    limit,
    all,
    includeGit: Boolean(params.includeGit),
  });
  return { project, path: params.path || '', ...formatted };
}

export async function bmDelete(params = {}, deps = {}) {
  const rawRef = assertStringParam(params.ref, 'ref');
  const { env, config, bmCfg, project, execImpl } = prepareBmContext(params, deps);
  const ref = stripProjectPrefix(rawRef, project);
  const out = runBmCli(bmCfg, ['tool', 'delete-note', ref, '--project', project], { env, execFileSync: execImpl });
  if (params.emitEvent !== false) {
    emitBmMutation('delete', project, ref, { ...deps, config, env });
  }
  return { project, ...(parseBmJson(out) ?? { text: out.trim() }) };
}

const BM_ACTIONS = {
  status: bmStatus,
  projects: bmProjects,
  search: bmSearch,
  read: bmRead,
  write: bmWrite,
  edit: bmEdit,
  observe: bmObserve,
  recent: bmRecent,
  ls: bmLs,
  delete: bmDelete,
};

export async function invokeBm(action, params = {}, deps = {}) {
  const fn = BM_ACTIONS[action];
  if (!fn) throw new Error(`Unknown bm subcommand: ${action}`);
  return fn(params, deps);
}

function parseBmFlags(argv) {
  const flags = { _: [], tag: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json' || a === '--all' || a === '--include-git') flags[a.slice(2)] = true;
    else if (a === '--tag') flags.tag.push(argv[++i]);
    else if (['--limit', '--mode', '--project', '--section', '--content', '--file', '--folder', '--type', '--op', '--find', '--expected', '--timeframe'].includes(a)) {
      flags[a.slice(2)] = argv[++i];
    } else if (a.startsWith('-')) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      flags._.push(a);
    }
  }
  return flags;
}

function readContentFlag(flags) {
  if (flags.file !== undefined) {
    return flags.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(flags.file, 'utf8');
  }
  return flags.content;
}

export async function runBmCliEntry(argv = process.argv.slice(2), deps = {}) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write([
      'Usage: fstack bm <subcommand> [options]',
      '  status | projects | search <q> | read <ref> | write <title> | observe <ref> <text>',
      '  edit <ref> --op <op> | ls [path] [--limit 50|--all] [--include-git] | recent | delete <ref>',
    ].join('\n') + '\n');
    return 0;
  }

  if (!BM_SUBCOMMANDS.has(sub)) {
    process.stderr.write(`Unknown bm subcommand: ${sub}\n`);
    return 2;
  }

  let flags;
  try {
    flags = parseBmFlags(argv.slice(1));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  let params = { project: flags.project };
  try {
    if (sub === 'search') {
      params = { ...params, query: flags._[0] || '', limit: flags.limit ? Number(flags.limit) : 10, mode: flags.mode, tags: flags.tag };
      if (!params.query) throw new Error('Usage: fstack bm search "<query>"');
    } else if (sub === 'read') {
      params = { ...params, ref: flags._[0] || '' };
      if (!params.ref) throw new Error('Usage: fstack bm read <ref>');
    } else if (sub === 'write') {
      const content = readContentFlag(flags) ?? '';
      params = { ...params, title: flags._[0] || '', content, folder: flags.folder, tags: flags.tag, type: flags.type };
      if (!params.title) throw new Error('Usage: fstack bm write "<title>" --content "..."');
    } else if (sub === 'observe') {
      params = { ...params, ref: flags._[0] || '', text: flags._.slice(1).join(' ').trim() };
      if (!params.ref || !params.text) throw new Error('Usage: fstack bm observe <ref> "<observation>"');
    } else if (sub === 'edit') {
      const content = readContentFlag(flags);
      if (content === undefined) throw new Error('edit requires --content or --file');
      params = { ...params, ref: flags._[0] || '', op: flags.op, content, section: flags.section, find: flags.find, expected: flags.expected ? Number(flags.expected) : undefined };
      if (!params.ref || !params.op) throw new Error('Usage: fstack bm edit <ref> --op <op> --content "..."');
    } else if (sub === 'ls') {
      params = {
        ...params,
        path: flags._[0] || '',
        limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
        all: Boolean(flags.all),
        includeGit: Boolean(flags['include-git']),
      };
    } else if (sub === 'recent') {
      params = { ...params, limit: flags.limit ? Number(flags.limit) : 10, timeframe: flags.timeframe };
    } else if (sub === 'delete') {
      params = { ...params, ref: flags._[0] || '' };
      if (!params.ref) throw new Error('Usage: fstack bm delete <ref>');
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  try {
    const res = await invokeBm(sub, params, deps);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (sub === 'search' && Array.isArray(res.results)) {
      if (res.results.length === 0) process.stdout.write(`No hits for "${params.query}" (${res.project})\n`);
      for (const [idx, hit] of res.results.entries()) {
        process.stdout.write(`${idx + 1}. ${hit.title ?? ''} · ${hit.permalink ?? ''}\n`);
        if (hit.matched_chunk) process.stdout.write(`   ${String(hit.matched_chunk).replace(/\s+/g, ' ').trim().slice(0, 160)}\n`);
      }
      return 0;
    }
    if (sub === 'read' && typeof res.content === 'string') {
      if (res.title || res.permalink) process.stdout.write(`${res.title ?? ''} · ${res.permalink ?? ''}\n`);
      process.stdout.write(`${res.content}\n`);
      return 0;
    }
    if (typeof res.text === 'string') {
      process.stdout.write(`${res.text}\n`);
      return 0;
    }
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (isCliMain(import.meta.filename)) {
  process.exitCode = await runBmCliEntry();
}
