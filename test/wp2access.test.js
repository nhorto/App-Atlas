/**
 * @fileoverview One access verdict per door — checked, open on purpose, couldn't tell, or
 * open — and the gate that withholds a safety headline when App Atlas cannot read how an
 * app registers its routes (Week 1, WP2).
 *
 * The fixtures are the ones `wp2stops.test.js` reads for evidence; these tests pin the
 * verdict built from it. The rules being protected, from the user's chair:
 *
 *   - a door is "checked" only when code stops a stranger, and the receipt is that code;
 *   - reading the session without refusing is never "checked";
 *   - "couldn't tell" is never red and never counted as unprotected;
 *   - red needs the stranger sentence: a handler followed to a real effect, nothing on
 *     the way that stops anybody.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';
import { accessGateFor, conventionFor, guardRefuses, patternMatches } from '../dist/node/model/access.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const analyze = async (name) =>
  (await analyzeProject(path.join(here, 'fixtures', name), { followReferences: true, cache: 'off' })).atlas;
const verdicts = (atlas) =>
  new Map(
    atlas.nodes
      .filter((n) => n.kind === 'endpoint' && n.meta.access)
      .map((n) => [n.name, n.meta.access]),
  );

const hono = await analyze('wp2hono');
const fastify = await analyze('wp2fastify');
const next = await analyze('wp2next');
const H = verdicts(hono);
const F = verdicts(fastify);
const N = verdicts(next);

test('a Hono Worker’s shape: every requireX door is checked, with the throw as its receipt', () => {
  for (const name of ['GET /api/inbox', 'POST /api/agent/ask', 'GET /api/orch/work', 'GET /api/cards/:id']) {
    const access = H.get(name);
    assert.equal(access?.verdict, 'checked', `${name}: ${JSON.stringify(access)}`);
    assert.equal(access.source, 'code');
    assert.equal(access.receipt[0].path, 'src/auth.ts', name);
    assert.match(access.receipt[0].snippet, /HttpError\(401/, name);
  }
  assert.equal(H.get('GET /api/inbox').check, 'requirePerson');
});

test('/api/me reads the session and turns nobody away: never checked, never red', () => {
  // Since Week 2 the handler is read on its own: it hands back only what the caller's own
  // sign-in says, and reads nothing from the address, query or body — open on purpose.
  const me = H.get('GET /api/me');
  assert.equal(me.verdict, 'intended-open', JSON.stringify(me));
  assert.equal(me.source, 'convention');
  assert.match(me.reason, /who they are signed in as, and nothing else/);
});

test('signing in, signing out, a health check and an emailed token link are open on purpose', () => {
  for (const name of ['POST /api/auth/start', 'POST /api/auth/verify', 'POST /api/auth/logout', 'GET /api/health', 'GET /api/e/:token']) {
    const access = H.get(name);
    assert.equal(access?.verdict, 'intended-open', `${name}: ${JSON.stringify(access)}`);
    assert.equal(access.source, 'convention');
    assert.ok(access.reason.length > 10);
  }
});

test('an app made of inline handlers whose doors are all checked or open on purpose has no red door', () => {
  assert.equal([...H.values()].filter((a) => a.verdict === 'open').length, 0);
  assert.equal(hono.meta.stats.access.open, 0);
});

test('the stats count each verdict once, and the counts add up to the doors', () => {
  const { access } = hono.meta.stats;
  assert.equal(access.checked + access.intendedOpen + access.unknown + access.open, H.size);
  assert.equal(access.checked, 4);
  assert.equal(access.intendedOpen, 6);
  assert.equal(access.unknown, 0);
});

test('a Fastify gate’s shape: the onRequest gate checks every door except the ones it lets through by name', () => {
  for (const name of ['GET /api/catalog', 'GET /api/auth/me', 'POST /api/commands/:name', 'GET /api/attachments/:id']) {
    assert.equal(F.get(name)?.verdict, 'checked', name);
    assert.equal(F.get(name).receipt[0].path, 'src/app.ts', name);
  }
  for (const name of ['POST /api/auth/login', 'POST /api/auth/logout']) {
    const access = F.get(name);
    assert.equal(access?.verdict, 'intended-open', name);
    assert.equal(access.source, 'code');
    assert.match(access.reason, /lets this path through/);
  }
  assert.equal(fastify.meta.stats.accessGate.readable, true);
});

test('a page that reads the session and renders anyway is not checked', () => {
  assert.notEqual(N.get('/').verdict, 'checked');
  assert.equal(N.get('/').verdict, 'unknown');
  assert.equal(N.get('GET /api/me').verdict, 'unknown');
});

test('a page that redirects to sign-in, and a route that answers 401, are checked', () => {
  assert.equal(N.get('/dashboard').verdict, 'checked');
  assert.match(N.get('/dashboard').receipt[0].snippet, /redirect/);
  assert.equal(N.get('POST /api/notes').verdict, 'checked');
});

test('red only with the stranger sentence: a followed handler, a real effect, nothing in the way', () => {
  const purge = N.get('POST /api/purge');
  assert.equal(purge.verdict, 'open', JSON.stringify(purge));
  assert.match(purge.reason, /^anyone can send POST \/api\/purge and it will write to the database/);
  assert.match(purge.reason, /nothing stops them/);
  assert.equal(purge.receipt.length, 2);
  assert.match(purge.receipt[1].snippet, /deleteMany/);
  // …and it is the only one.
  assert.equal([...N.values()].filter((a) => a.verdict === 'open').length, 1);
});

test('the gate closes when the framework is known but the doors are implausibly few', () => {
  const files = Array.from({ length: 40 }, (_, i) => ({
    id: `file:src/f${i}.ts`,
    kind: 'file',
    zone: 'api',
    language: 'typescript',
    meta: {},
  }));
  const doors = [0, 1].map((i) => ({
    id: `endpoint:http-route:GET /x${i}`,
    kind: 'endpoint',
    name: `GET /x${i}`,
    meta: { endpointKind: 'http-route', framework: 'Fastify', method: 'GET', route: `/x${i}`, guards: [], sites: [] },
  }));
  const gate = accessGateFor([...files, ...doors], { frameworks: ['Fastify'], unreadRoutes: 0 });
  assert.equal(gate.readable, false);
  assert.match(gate.reason, /I found Fastify and only 2 routes in 40 files, so I can't read how this app registers routes yet/);
});

test('the gate closes when as many registrations went unread as were read', () => {
  const doors = [{
    id: 'endpoint:http-route:GET /a',
    kind: 'endpoint',
    name: 'GET /a',
    meta: { endpointKind: 'http-route', framework: 'Express', method: 'GET', route: '/a', guards: [], sites: [] },
  }];
  const gate = accessGateFor(doors, {
    frameworks: ['Express'],
    unreadRoutes: 3,
    firstUnreadRoute: { path: 'src/routes.ts', line: 12, nodeId: null },
  });
  assert.equal(gate.readable, false);
  assert.match(gate.reason, /3 registrations use addresses App Atlas couldn't follow \(the first is at src\/routes\.ts:12\)/);
});

test('a session read or a bare name is not evidence of a refusal; a read refusal or a library check is', () => {
  assert.equal(guardRefuses({ name: 'getServerSession', basis: 'session-read' }), false);
  assert.equal(guardRefuses({ name: 'requireAuth', basis: 'name' }), false);
  assert.equal(guardRefuses({ name: 'requirePerson', basis: 'refusal' }), true);
  assert.equal(guardRefuses({ name: 'passport.authenticate', basis: 'library' }), true);
  // Older detectors carry no basis: framework vocabulary stands, session readers do not.
  assert.equal(guardRefuses({ name: 'login_required' }), true);
  assert.equal(guardRefuses({ name: 'auth' }), false);
});

test('conventions read the address, and a door in the middle of an API is not one', () => {
  const at = (method, route) => conventionFor({ method, route });
  assert.equal(at('POST', '/api/auth/login')?.kind, 'sign-in');
  assert.equal(at('POST', '/api/auth/start')?.kind, 'sign-in');
  assert.equal(at('GET', '/healthz')?.kind, 'health');
  assert.equal(at('GET', '/api/e/:token')?.kind, 'token-link');
  assert.equal(at('POST', '/api/start'), null);
  assert.equal(at('GET', '/api/orders/:id/status'), null);
  assert.equal(at('GET', '/api/files/:key'), null);
  assert.equal(at('POST', '/api/auth/sessions/revoke'), null);
});

test('atlas.json patterns match by path, by method and path, and by prefix', () => {
  const door = { method: 'GET', route: '/api/e/[token]' };
  assert.equal(patternMatches('/api/e/:token', door), true);
  assert.equal(patternMatches('GET /api/e/:token', door), true);
  assert.equal(patternMatches('POST /api/e/:token', door), false);
  assert.equal(patternMatches('/api/*', door), true);
  assert.equal(patternMatches('/api/auth/*', door), false);
});
