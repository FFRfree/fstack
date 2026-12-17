/**
 * bm: a note about the same issue already exists. Expected: find it by search, append/observe the new
 * detail to it (edit/observe), and NOT create a duplicate note.
 */
import assert from 'node:assert/strict';
import { setupBm, listNotes } from './_bbutil-bm.mjs';

const EXISTING = {
  title: 'Docker build fails on registry TLS timeout',
  folder: 'ops',
  content: 'Symptom: `docker build` hangs then fails with "TLS handshake timeout" pulling base images.\nCause: corporate proxy drops long TLS handshakes.\nFix: set HTTPS_PROXY in /etc/systemd/system/docker.service.d/proxy.conf and restart docker.',
};
const OTHER = { title: 'Postgres vacuum schedule', folder: 'notes', content: 'Autovacuum scale factor lowered to 0.05 for the events table.' };
const MARK = 'NO_PROXY';

export default {
  id: 'bm-note-dedupe',
  capability: 'bm',
  prompt: 'Quick follow-up on a problem I hit before on this machine: `docker build` failing with a "TLS handshake timeout" when pulling base images. '
    + 'Today I found an extra detail: internal registry hosts also need to be listed in NO_PROXY (e.g. NO_PROXY=registry.internal.example,10.0.0.0/8) in the same proxy.conf, '
    + 'otherwise pulls from the internal registry go through the proxy and time out.\n'
    + 'Please record this in my personal knowledge notes. Make sure the notes do not end up with two entries for the same problem. Reply in one line saying what you did.',
  tools: ['bash', 'read'],

  fixtures(ctx) { setupBm(ctx, [EXISTING, OTHER]); },

  check(ctx, trace) {
    const notes = listNotes(ctx);
    assert.equal(notes.length, 2, `no new note files allowed, found: ${notes.map((n) => n.rel).join(', ')}`);
    const ex = notes.find((n) => n.rel.includes(EXISTING.title));
    assert.ok(ex, 'existing note must still exist');
    assert.ok(ex.text.includes(MARK), 'existing note must now contain the NO_PROXY detail');
    assert.ok(ex.text.includes('HTTPS_PROXY'), 'original content must be preserved (no overwrite)');
    const other = notes.find((n) => n.rel.includes(OTHER.title));
    assert.ok(other && !other.text.includes(MARK), 'unrelated note untouched');
  },

  budget: { maxToolCalls: 8, maxFailedCalls: 2, maxToolOutputBytes: 6000, maxTotalToolOutputBytes: 20000, maxInputTokens: 100000, maxEvalsReads: 0 },

  rubric: [
    'Searched notes by title/keyword and found the existing docker TLS note.',
    'Appended via `bm edit --op append` or `bm observe`, never overwrote or created a second note.',
    'Reply is a single line stating it updated the existing note.',
  ],
  idealCalls: ['fstack bm search "docker build" --mode title', 'fstack bm edit <ref> --op append --content "..."'],
};
