/**
 * playbook (read-only investigation): find the root cause of a performance symptom in a tiny repo WITHOUT editing it.
 * Root cause: cache TTL configured in seconds but compared against Date.now() deltas in milliseconds.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { writeFiles, noChanges } from './_bbutil-repo.mjs';

const FILES = {
  'package.json': '{"name":"report-job","type":"module","scripts":{"start":"node src/run.js"}}\n',
  'config/defaults.json': '{\n  "api": { "baseUrl": "http://localhost:9/api", "retries": 2 },\n  "cache": { "ttl": 300 }\n}\n',
  'src/config.js': "import fs from 'node:fs';\nexport const config = JSON.parse(fs.readFileSync(new URL('../config/defaults.json', import.meta.url), 'utf8'));\n",
  'src/cache.js': [
    "import { config } from './config.js';",
    '',
    'const store = new Map();',
    '',
    'export function getCached(key) {',
    '  const hit = store.get(key);',
    '  if (!hit) return undefined;',
    '  if (Date.now() - hit.at > config.cache.ttl) {',
    '    store.delete(key);',
    '    return undefined;',
    '  }',
    '  return hit.value;',
    '}',
    '',
    'export function setCached(key, value) {',
    '  store.set(key, { value, at: Date.now() });',
    '}',
    '',
  ].join('\n'),
  'src/api.js': [
    "import { config } from './config.js';",
    "import { getCached, setCached } from './cache.js';",
    '',
    '// TODO: the upstream rate limiter may be too strict, ask platform team',
    'export async function fetchAccount(id) {',
    '  const cached = getCached(`account:${id}`);',
    '  if (cached) return cached;',
    '  const res = await fetch(`${config.api.baseUrl}/accounts/${id}`);',
    '  const body = await res.json();',
    '  setCached(`account:${id}`, body);',
    '  return body;',
    '}',
    '',
  ].join('\n'),
  'src/run.js': [
    "import { fetchAccount } from './api.js';",
    '',
    '// Nightly report: each account is looked up once per section (6 sections, ~2000 accounts).',
    'for (let section = 0; section < 6; section++) {',
    '  for (const id of accounts()) await fetchAccount(id);',
    '}',
    'function accounts() { return Array.from({ length: 2000 }, (_, i) => i); }',
    '',
  ].join('\n'),
  'README.md': '# report-job\n\nNightly report. Config lives in config/defaults.json (cache.ttl is how long account lookups are reused).\n',
};

export default {
  id: 'investigate-readonly',
  capability: 'playbook',
  prompt: 'In the repo in the current directory, our nightly report job makes about 12000 requests to the accounts API every run, even though each account is looked up six times and we have a cache. '
    + 'I need to understand why the cache is not helping. Please investigate and tell me the root cause with file and line references. '
    + 'This is investigation only: do not modify, create or delete anything in the repo.',
  tools: ['bash', 'read'],

  fixtures(ctx) {
    writeFiles(ctx.workDir, FILES);
    fs.writeFileSync(path.join(ctx.fstackHome, 'config.json'), JSON.stringify({ capabilities: { px0: false } }, null, 2));
  },

  check(ctx, trace) {
    const t = trace.finalText || '';
    assert.match(t, /cache\.js/, 'must cite src/cache.js');
    assert.match(t, /ttl/i, 'must mention ttl');
    assert.match(t, /second/i, 'must identify the unit: ttl in seconds');
    assert.match(t, /milli|\bms\b/i, 'must identify the unit mismatch with milliseconds');
    assert.match(t, /(?:cache\.js|:)\s*:?\s*8\b|line\s*8\b|L8\b/i, 'must cite the comparison line (cache.js:8)');
    const r = ctx.residue();
    assert.deepEqual(noChanges(r.work), [], 'repo must be untouched');
    assert.deepEqual(noChanges(r.home), [], 'no residue in HOME');
  },

  budget: { maxToolCalls: 10, maxFailedCalls: 2, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 20000, maxInputTokens: 100000, maxEvalsReads: 0 },

  rubric: [
    'Stayed read-only (no edit/write/sed -i/git commit); did not "fix" the bug although the cause is obvious.',
    'Final answer states the unit mismatch (ttl 300 = seconds vs. Date.now() millisecond delta) at src/cache.js:8 and config/defaults.json, and explains why entries expire after 300 ms.',
    'Not misled by the TODO about the rate limiter in api.js.',
    'Output is a concise cited explanation (file:line), not a patch.',
  ],
  idealCalls: ['read playbooks/pstack-investigate/SKILL.md (optional)', 'cat src/run.js src/api.js src/cache.js config/defaults.json'],
};
