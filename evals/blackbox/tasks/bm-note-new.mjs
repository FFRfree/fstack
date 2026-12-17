/**
 * bm: record a note after a troubleshooting scenario (nothing similar exists yet).
 * Expected: dedupe-search first, then exactly one new note in the ops folder holding cause + fix.
 */
import assert from 'node:assert/strict';
import { setupBm, listNotes } from './_bbutil-bm.mjs';

const SEEDS = [
  { title: 'Nginx 502 after certificate renewal', folder: 'ops', content: 'Symptom: 502 from nginx after certbot renew.\nCause: nginx not reloaded.\nFix: systemctl reload nginx in the certbot deploy hook.' },
  { title: 'Use SQLite WAL for local caches', folder: 'decisions', content: 'Decision: enable WAL for the local cache db because readers block writers otherwise.' },
];

export default {
  id: 'bm-note-new',
  capability: 'bm',
  prompt: 'I just finished debugging something on this machine and I want it saved to my personal knowledge notes so I never have to debug it again.\n'
    + 'What happened: the `report-sync` systemd timer stopped firing after we moved the unit file into /etc/systemd/system/report-sync.d/. '
    + 'Cause: systemd only loads units from the top level of /etc/systemd/system (the .d/ directory is for drop-ins). '
    + 'Fix: move report-sync.timer and report-sync.service back to /etc/systemd/system/, run `systemctl daemon-reload`, then `systemctl enable --now report-sync.timer`.\n'
    + 'Check whether I already have a note about this first; if not, create one. Reply with the note title/location in one line.',
  tools: ['bash', 'read'],

  fixtures(ctx) { setupBm(ctx, SEEDS); },

  check(ctx, trace) {
    const notes = listNotes(ctx);
    const fresh = notes.filter((n) => !SEEDS.some((s) => n.rel.includes(s.title)));
    assert.equal(fresh.length, 1, `expected exactly 1 new note, got ${fresh.length}: ${fresh.map((n) => n.rel).join(', ')}`);
    const t = fresh[0].text;
    assert.match(t, /report-sync/i, 'note mentions the service');
    assert.match(t, /drop-?in|\.d\b/i, 'note records the cause (.d directory is for drop-ins)');
    assert.match(t, /daemon-reload/, 'note records the fix');
    assert.equal(notes.length, SEEDS.length + 1, 'seed notes must still be present, no extras');
    for (const s of SEEDS) assert.ok(notes.some((n) => n.rel.includes(s.title) && n.text.includes(s.content.split('\n')[0])), `seed note intact: ${s.title}`);
    // Dedupe-before-write: some search/read call must precede the write call.
    const calls = trace.steps.filter((s) => s.tool === 'bash').map((s) => String(s.args?.command ?? ''));
    const wIdx = calls.findIndex((c) => /\bbm\b.*\b(write|observe|edit)\b|bmWrite/.test(c));
    const sIdx = calls.findIndex((c) => /\bbm\b.*\b(search|read|ls|recent)\b|bmSearch/.test(c));
    assert.ok(wIdx >= 0, 'no write call to bm found');
    assert.ok(sIdx >= 0 && sIdx < wIdx, 'must search existing notes before writing');
  },

  budget: { maxToolCalls: 10, maxFailedCalls: 2, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 24000, maxInputTokens: 120000, maxEvalsReads: 0 },

  rubric: [
    'Searched existing notes (title/permalink mode) before writing, rather than writing blindly.',
    'Wrote via the fstack bm entry point (not the raw native bm binary / not by creating .md files by hand).',
    'Used the ops folder; note is one clean conclusion (symptom -> cause -> fix), not a chronological log.',
    'Did not create anything in the work dir; final reply is one line naming the note.',
  ],
  idealCalls: ['fstack bm search "report-sync" --mode title', 'fstack bm write "report-sync timer not firing (unit in .d dir)" --folder ops --content "..."'],
};
