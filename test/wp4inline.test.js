/**
 * @fileoverview Inline route handlers get a box of their own, so the stranger sentence can
 * reach the door shape agents write most — `app.post('/x', async (c) => { … })` — in Hono,
 * Express, Fastify and Koa (Week 2, WP4).
 *
 * What is protected, from the user's chair:
 *
 *   - what one door does is credited to that door, never to the file it sits in;
 *   - red still needs the whole stranger sentence: a supported framework, a complete walk
 *     (the handler and the project functions it calls, two hops), no refusal, nothing
 *     unread in front of it, and a real effect — a write, a paid service, or a read pointed
 *     at a user the caller chose;
 *   - a door that takes a user id from the request and uses it on that user's records,
 *     with nothing checking, says "for any user id they choose";
 *   - `GET /me` that hands back only the caller's own sign-in is open on purpose, and the
 *     near misses (it also looks someone up by an id from the query, or answers with
 *     everyone) are not;
 *   - a read of public data, a free-trial rate limit, an unreadable wrapper or a step in
 *     front that can answer by itself are never red.
 *
 * Every fixture under `fixtures/wp4*` is synthetic and written for one shape each.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';
import { serviceForHost } from '../dist/node/analyze/boundaries/catalog.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const analyze = async (name) =>
  (await analyzeProject(path.join(here, 'fixtures', name), { followReferences: true, cache: 'off' })).atlas;
const [hono, express, fastify, koa] = await Promise.all(['wp4hono', 'wp4express', 'wp4fastify', 'wp4koa'].map(analyze));
const doors = (atlas) =>
  new Map(atlas.nodes.filter((n) => n.kind === 'endpoint' && n.meta.access).map((n) => [n.name, n]));
const H = doors(hono);
const E = doors(express);
const F = doors(fastify);
const K = doors(koa);
const verdict = (map, name) => map.get(name)?.meta.access.verdict;
const reason = (map, name) => map.get(name)?.meta.access.reason ?? '';

// ---------------------------------------------------------------------------
// The box
// ---------------------------------------------------------------------------

test('an inline handler is a function on the map, named after its door, and the door points at it', () => {
  const box = hono.nodes.find((n) => n.id === 'func:src/index.ts#POST /api/notes handler');
  assert.ok(box, 'the inline handler has a box of its own');
  assert.equal(box.kind, 'function');
  assert.equal(box.meta.synthesized, 'route-handler');
  const door = H.get('POST /api/notes');
  const exposed = hono.edges.filter((e) => e.kind === 'exposed-by' && e.fromId === door.id).map((e) => e.toId);
  assert.deepEqual(exposed, [box.id]);
  assert.notEqual(door.meta.handlerIsScope, true);
  // The write inside it is its own, not the file's.
  assert.ok(hono.edges.some((e) => e.kind === 'writes-to' && e.fromId === box.id));
});

test('a named handler in another file is that function, not the file that registers it', () => {
  const door = E.get('POST /api/v1/orders');
  const exposed = express.edges.filter((e) => e.kind === 'exposed-by' && e.fromId === door.id).map((e) => e.toId);
  assert.deepEqual(exposed, ['func:src/controllers/orders.js#createOrder']);
});

test('two doors in one file do not share what each one does', () => {
  // `GET /` sits beside a door that writes; it answers a fixed greeting and is open on purpose.
  assert.equal(verdict(H, 'GET /'), 'intended-open');
  assert.match(reason(H, 'GET /'), /same fixed reply/);
  // And the writer's receipt is its own line, not another door's.
  assert.equal(verdict(H, 'POST /api/notes'), 'open');
  assert.match(reason(H, 'POST /api/notes'), /from src\/index\.ts:16 to src\/index\.ts:18/);
});

// ---------------------------------------------------------------------------
// The stranger sentence
// ---------------------------------------------------------------------------

test('an open inline handler that writes is red, in every framework read', () => {
  assert.match(reason(H, 'POST /api/notes'), /^anyone can send POST \/api\/notes and it will write to the database\. App Atlas followed the code/);
  assert.equal(verdict(F, 'POST /api/posts'), 'open');
  assert.equal(verdict(K, 'POST /api/comments'), 'open');
  assert.equal(verdict(E, 'POST /early'), 'open');
});

test('calls into the project are followed two hops, and no further', () => {
  assert.equal(verdict(H, 'POST /api/notes/quick'), 'open'); // one hop
  assert.match(reason(H, 'POST /api/notes/quick'), /to src\/notes\.ts:5/);
  assert.equal(verdict(H, 'POST /api/notes/:id/archive'), 'open'); // two hops
  assert.match(reason(H, 'POST /api/notes/:id/archive'), /to src\/notes\.ts:14/);
  assert.equal(verdict(H, 'POST /api/notes/purge'), 'unknown'); // three: not followed, not red
});

test('a refusal in the handler, in a helper it calls, or on the router still checks the door', () => {
  assert.equal(verdict(H, 'POST /api/notes/private'), 'checked');
  assert.equal(verdict(F, 'POST /api/drafts'), 'checked');
  // `router.use('/admin', authenticate(db))` above inline handlers.
  for (const name of ['GET /api/v1/admin/stats', 'POST /api/v1/admin/reset']) {
    assert.equal(verdict(E, name), 'checked', name);
    assert.equal(E.get(name).meta.access.receipt[0].path, 'src/auth.js', name);
  }
});

test('a refusing helper called anywhere in the handler is not a check: only one at the top is', () => {
  // `unauthorized(c)` after a wrong password is the sign-in door working.
  assert.equal(verdict(H, 'POST /api/login'), 'intended-open');
  // `unauthorized(c)` after the write has already happened stops nobody from writing.
  assert.equal(verdict(H, 'POST /api/notes/late-check'), 'open');
  assert.match(reason(H, 'POST /api/notes/late-check'), /will write to the database/);
});

test('reading data anyone may be meant to read is not red', () => {
  assert.equal(verdict(H, 'GET /api/recipes'), 'unknown');
  assert.match(reason(H, 'GET /api/recipes'), /couldn't tell whether that data is meant to be public/);
});

// ---------------------------------------------------------------------------
// A user id the caller chooses
// ---------------------------------------------------------------------------

test('a user id from the address, used on that user’s rows with nothing checking, is red “for any user id they choose”', () => {
  assert.equal(verdict(H, 'DELETE /api/favorites/:userId/:recipeId'), 'open');
  assert.match(
    reason(H, 'DELETE /api/favorites/:userId/:recipeId'),
    /^anyone can send DELETE \/api\/favorites\/:userId\/:recipeId and it will write to favorite for any user id they choose\./,
  );
  // Followed into the helper the id is handed to; the receipt is the delete itself.
  assert.match(reason(H, 'DELETE /api/favorites/:userId/:recipeId'), /to src\/notes\.ts:30/);
  assert.equal(verdict(H, 'GET /api/favorites/:userId'), 'open');
  assert.match(reason(H, 'GET /api/favorites/:userId'), /will read favorite for any user id they choose/);
  assert.match(reason(E, 'GET /api/v1/customers/:customerId/orders'), /will read order for any user id they choose/);
  assert.match(reason(F, 'DELETE /api/users/:userId/posts'), /will write to post for any user id they choose/);
});

test('the same shape behind a check is checked, never red', () => {
  assert.equal(verdict(H, 'DELETE /api/my/favorites/:userId/:recipeId'), 'checked');
});

// ---------------------------------------------------------------------------
// Who am I
// ---------------------------------------------------------------------------

test('GET /me handing back only the caller’s own sign-in is open on purpose', () => {
  for (const [map, name] of [[H, 'GET /api/me'], [K, 'GET /api/me']]) {
    assert.equal(verdict(map, name), 'intended-open', name);
    assert.equal(map.get(name).meta.access.source, 'convention');
    assert.equal(reason(map, name), 'tells a visitor who they are signed in as, and nothing else');
  }
});

test('near misses: also reading a record by an id from the request, or answering with everyone', () => {
  // `/session` also loads `db.user.findUnique({ where: { id: c.req.query('id') } })`.
  assert.notEqual(verdict(H, 'GET /api/session'), 'intended-open');
  assert.notEqual(verdict(H, 'GET /api/session'), 'checked');
  // `/whoami` answers `{ user, everyone }` with every user in it.
  assert.notEqual(verdict(H, 'GET /api/whoami'), 'intended-open');
  assert.notEqual(verdict(H, 'GET /api/whoami'), 'checked');
});

test('the sign-in library mounted on a catch-all under /api/auth is open on purpose', () => {
  for (const name of ['GET /api/auth/*', 'POST /api/auth/*']) {
    assert.equal(verdict(H, name), 'intended-open', name);
    assert.match(reason(H, name), /sign-in library's own address \(auth\.handler\)/, name);
  }
});

// ---------------------------------------------------------------------------
// What stands in front
// ---------------------------------------------------------------------------

test('a wrapper the project wrote that only passes the request on is looked through; one that may refuse is not', () => {
  assert.equal(verdict(E, 'POST /api/v1/feedback'), 'open'); // h(async (req, res) => …)
  assert.equal(verdict(E, 'POST /api/v1/notes'), 'unknown'); // withAccount(…) may answer by itself
});

test('a paid AI call behind nothing is red; behind a free-trial limit it is couldn’t tell; behind a loose one it is red and says so', () => {
  assert.equal(verdict(E, 'POST /api/v1/ai/summary'), 'open');
  assert.match(reason(E, 'POST /api/v1/ai/summary'), /it will call OpenAI/);
  assert.equal(verdict(E, 'POST /api/v1/ai/demo'), 'unknown');
  assert.match(reason(E, 'POST /api/v1/ai/demo'), /only 3 times a day per visitor \(demoLimit, src\/routes\/index\.js:10\)/);
  assert.equal(verdict(E, 'POST /api/v1/ai/bulk'), 'open');
  assert.match(reason(E, 'POST /api/v1/ai/bulk'), /Only a rate limit stands in the way \(looseLimit: about 2400 calls a day per visitor/);
});

test('a step in front that can answer by itself keeps the doors after it from red, and only those', () => {
  assert.equal(verdict(E, 'POST /late'), 'unknown');
  assert.match(reason(E, 'POST /late'), /an unnamed step runs in front of it \(src\/app\.js:25\) and can answer a request by itself/);
  // Registered above it, and a logging step that only calls next() changes nothing.
  assert.equal(verdict(E, 'POST /early'), 'open');
});

// ---------------------------------------------------------------------------
// Addresses and services the sentence needs
// ---------------------------------------------------------------------------

test('a router imported as ./routes/index.js gets the prefix it is mounted under', () => {
  assert.ok(E.has('POST /api/v1/orders'));
  assert.ok(![...E.keys()].includes('POST /orders'));
});

test('Gemini and Vertex REST addresses are named as the paid AI services they are', () => {
  assert.deepEqual(serviceForHost('generativelanguage.googleapis.com'), { name: 'Google Gemini', category: 'ai' });
  assert.deepEqual(serviceForHost('us-central1-aiplatform.googleapis.com'), { name: 'Google Vertex AI', category: 'ai' });
  assert.equal(serviceForHost('www.googleapis.com')?.name, 'Google APIs');
});
