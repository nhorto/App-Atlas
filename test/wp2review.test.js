/**
 * @fileoverview The shapes an independent review found that fooled the first version of
 * the stop-the-caller rule (Week 1, WP2), kept as regression tests.
 *
 * Each fixture under `fixtures/wp2review/` is a small app written to break the rule.
 * False greens first, because they are the worse mistake: "optional auth" helpers that
 * let a stranger leave before the 401, allow-lists of public paths the gate could not
 * read, identity taken from the request body, a 401 with no `return` after it. Then the
 * false reds: a status passed through a helper, an error class that says Unauthorized,
 * a hand-written Next.js middleware.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const verdicts = async (name) => {
  const { atlas } = await analyzeProject(path.join(here, 'fixtures', 'wp2review', name), { followReferences: true, cache: 'off' });
  return new Map(
    atlas.nodes.filter((n) => n.kind === 'endpoint' && n.meta.access).map((n) => [n.name, n.meta.access.verdict]),
  );
};
const [f1, f2a, f2b, f2c, f2d, f3, f4, f5, f6, f7, f8] = await Promise.all(
  ['f1', 'f2a', 'f2b', 'f2c', 'f2d', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'].map(verdicts),
);

test('optional-auth helpers that let a stranger leave first are not checks', () => {
  // `if (!token) return next()` / `return null` before the 401; `!opts.optional`.
  for (const name of ['POST /api/comments', 'POST /api/notes', 'POST /api/posts']) {
    assert.equal(f1.get(name), 'unknown', name);
  }
});

test('a gate whose public paths cannot be read, or that waves GET through, checks nothing', () => {
  assert.equal(f2a.get('GET /api/reports'), 'unknown');
  assert.equal(f2a.get('POST /api/public/contact'), 'unknown');
  // A refusing helper declared above the gate does not hide the `GET` bypass.
  assert.equal(f2c.get('GET /api/reports'), 'unknown');
  assert.equal(f2c.get('POST /api/public/contact'), 'unknown');
});

test('a gate that refuses everywhere except the paths it names: those paths are open on purpose', () => {
  for (const f of [f2b, f2d]) {
    assert.equal(f.get('GET /api/reports'), 'checked');
    assert.equal(f.get('POST /api/public/contact'), 'intended-open');
  }
  // Express strips the mount prefix from req.path; the allow-list is read with it put back.
  assert.equal(f6.get('POST /api/public/contact'), 'intended-open');
  assert.notEqual(f6.get('POST /public/x'), 'checked');
});

test('identity the caller types into the request, and a 401 without a return, are not checks', () => {
  // Never checked. Since Week 2 the inline handlers are followed on their own, and both
  // stranger sentences hold, so both are red rather than couldn't tell.
  assert.equal(f3.get('POST /api/e'), 'open'); // userId from the body picks whose items are deleted
  assert.equal(f3.get('POST /api/f'), 'open'); // res.status(401) and the write still runs
  assert.equal(f4.get('DELETE /api/k'), 'open'); // ?userId= from the query string, then a delete
  assert.equal(f7.get('POST /api/notes/del'), 'open'); // owner check against a body-supplied userId
});

test('real checks in a try, behind a helper status, or in a typed error are read', () => {
  for (const name of ['POST /api/a', 'POST /api/b', 'POST /api/c', 'POST /api/d']) assert.equal(f3.get(name), 'checked', name);
  for (const name of ['POST /api/b', 'POST /api/h', 'POST /api/i', 'POST /api/j']) assert.equal(f4.get(name), 'checked', name);
});

test('a log line that says Unauthorized is not a refusal', () => {
  assert.equal(f7.get('POST /api/chat'), 'open');
});

test('a route that merely ends in refresh or session/start is not part of signing in', () => {
  assert.equal(f4.get('POST /api/f/refresh'), 'open');
  assert.equal(f7.get('POST /api/session/start'), 'open');
});

test('Next.js middleware: its public list is honoured, and a hand-written 401 is a check', () => {
  assert.equal(f5.get('POST /api/public/contact'), 'intended-open');
  assert.equal(f8.get('POST /api/items'), 'checked');
});
