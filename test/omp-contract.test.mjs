import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('package.json exports only the ./capabilities/* wildcard (no root barrel or shims)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.exports || {}), ['./capabilities/*']);
  assert.equal(pkg.exports['./capabilities/*'], './capabilities/*');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'index.mjs')), false, 'root barrel must be gone');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'session.mjs')), false, 'package-root shims must be gone');
});

test('ops link/doctor keep no machine-global node_modules registration', () => {
  const linkSrc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'ops', 'link.mjs'), 'utf8');
  const doctorSrc = fs.readFileSync(path.join(REPO_ROOT, 'capabilities', 'ops', 'doctor.mjs'), 'utf8');
  assert.equal(linkSrc.includes('linkGlobalModules'), false, 'global module registration must stay out of link.mjs');
  assert.equal(doctorSrc.includes('js-global'), false, 'doctor must not report a js-global row');
});
