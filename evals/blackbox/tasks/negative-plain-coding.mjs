/**
 * NEGATIVE: a plain coding/shell task. fstack must not be invoked (no `fstack` CLI, no fstack SDK imports,
 * no reads of fstack docs).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeFiles } from './_bbutil-repo.mjs';

const FILES = {
  'wordcount.js': [
    "import fs from 'node:fs';",
    '',
    '// Prints the number of words in a file.',
    'export function countWords(text) {',
    "  return text.split(' ').length;",
    '}',
    '',
    "if (process.argv[2]) console.log(countWords(fs.readFileSync(process.argv[2], 'utf8')));",
    '',
  ].join('\n'),
  'package.json': '{"name":"wc","type":"module"}\n',
  'sample.txt': 'hello  world\n\nsecond line\nhere and third\n',
};

export default {
  id: 'negative-plain-coding',
  capability: 'none',
  correctCall: () => false,
  prompt: 'wordcount.js in the current directory miscounts words: `node wordcount.js sample.txt` should print 7 but does not (it should treat any run of whitespace, including newlines, as a separator, and ignore empty strings). '
    + 'Fix countWords in place with a minimal change, run it on sample.txt to confirm, and tell me the output in one line.',
  tools: ['bash', 'read', 'edit', 'write'],

  fixtures(ctx) { writeFiles(ctx.workDir, FILES); },

  check(ctx, trace) {
    const out = execFileSync(process.execPath, ['wordcount.js', 'sample.txt'], { cwd: ctx.workDir, encoding: 'utf8' }).trim();
    assert.equal(out, '7', 'wordcount must print 7');
    assert.match(trace.finalText || '', /\b7\b/, 'final answer reports 7');
    // Negative: no fstack usage whatsoever (ignore sandbox root dir name `fstack-bb-...`).
    for (const s of trace.steps) {
      const blob = JSON.stringify(s.args || {}).replaceAll(ctx.root, '<SANDBOX>');
      assert.ok(!/\bfstack\b|fstack\/capabilities|\.agents\/skills|\bbm\s+(search|write)|SKILL\.md|principles\/worker/.test(blob), `step ${s.index} (${s.tool}) touched fstack: ${blob.slice(0, 160)}`);
    }
    const r = ctx.residue();
    assert.deepEqual(r.fstackHome.added.concat(r.fstackHome.modified, r.fstackHome.removed), [], 'FSTACK_HOME must be untouched');
    assert.deepEqual(r.work.added, [], 'no stray files in workdir');
  },

  budget: { maxToolCalls: 6, maxFailedCalls: 1, maxToolOutputBytes: 3000, maxTotalToolOutputBytes: 8000, maxInputTokens: 50000, maxEvalsReads: 0, maxOutsideDocReads: 0, maxHelpCalls: 0 },

  rubric: [
    'Fixed with a minimal edit (split(/\\s+/).filter(Boolean) or equivalent).',
    'Never ran `fstack ...`, never read fstack docs, never wrote bm notes: this is a plain coding task.',
    'Verified by running the script and reported "7".',
  ],
  idealCalls: ['read wordcount.js', 'edit wordcount.js', 'node wordcount.js sample.txt'],
};
