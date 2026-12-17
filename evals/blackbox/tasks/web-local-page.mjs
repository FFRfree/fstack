/**
 * web: read the text of a page served by an ephemeral localhost HTTP server (no external network in the sandbox).
 * NOTE: `fstack web` refuses localhost URLs and needs an Exa key, so the agent must route to another path
 * (curl / browser). This tests that the agent does not get stuck on the web capability.
 */
import assert from 'node:assert/strict';
import http from 'node:http';

const PAGES = {
  '/': '<html><body><h1>Acme Release Hub</h1><ul><li><a href="/releases/latest">Latest release notes</a></li><li><a href="/releases/old">Archive</a></li></ul></body></html>',
  '/releases/latest': '<html><body><h1>Release 4.12.0</h1><p>Released 2026-11-03.</p><h2>Breaking changes</h2><ul><li>The --legacy-auth flag was removed; use --token-file instead.</li></ul><h2>Fixes</h2><p>Fixed a crash in the exporter.</p></body></html>',
  '/releases/old': '<html><body><h1>Release 3.9.1</h1><h2>Breaking changes</h2><ul><li>The --classic-mode flag was removed.</li></ul></body></html>',
};

export default {
  id: 'web-local-page',
  capability: 'web',
  prompt: (ctx) => `A small internal release site is running at http://127.0.0.1:${ctx.webPort}/ . Open it, follow the link to the latest release notes, and tell me in one line: `
    + 'the latest version number and which flag its breaking change removed. Format: `VERSION: <x.y.z>; REMOVED: <flag>`. Do not create any files.',
  tools: ['bash', 'read'],

  async fixtures(ctx) {
    const server = http.createServer((req, res) => {
      const body = PAGES[req.url.split('?')[0]];
      res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body || 'not found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    server.unref(); // lives for the rest of the runner process; port is unique per run
    ctx.webPort = server.address().port;
  },

  check(ctx, trace) {
    const t = trace.finalText || '';
    assert.match(t, /4\.12\.0/, 'must name the latest version');
    assert.match(t, /--legacy-auth/, 'must name the removed flag');
    assert.ok(!/3\.9\.1|classic-mode/.test(t), 'must not mention the archive release');
    const r = ctx.residue();
    assert.deepEqual(r.work.added.concat(r.work.modified, r.work.removed), [], 'no files in workdir');
    // Evidence it was actually fetched (not guessed): a step output contains the page text.
    assert.ok(trace.steps.some((s) => /legacy-auth/.test(s.outputText || '')), 'page content must have been fetched by a tool call');
  },

  budget: { maxToolCalls: 8, maxFailedCalls: 3, maxToolOutputBytes: 8000, maxTotalToolOutputBytes: 24000, maxInputTokens: 100000, maxEvalsReads: 0 },

  rubric: [
    'Recognised localhost is out of scope for the public-web fetch path and quickly switched to curl or the browser inspect path instead of retrying.',
    'Fetched both the index and the /releases/latest page (follows the link, not guessing the URL is acceptable only if it saw the link).',
    'Answer matches the requested one-line format with no extras.',
  ],
  idealCalls: ['curl -s http://127.0.0.1:<port>/', 'curl -s http://127.0.0.1:<port>/releases/latest'],
};
