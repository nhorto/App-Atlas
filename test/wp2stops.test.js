/**
 * @fileoverview The stop-the-caller rule, read off three small apps that mirror the ones
 * App Atlas got most wrong (Week 1, WP2).
 *
 * `wp2hono` is the shape of a typical Hono Worker: a Hono app at `basePath('/api')` whose routes call
 * `requirePerson(c)` / `requireAgent(c)` / `requireOrch(c)` first, each of which throws
 * `new HttpError(401, …)`. App Atlas reported all of those doors as unprotected, and
 * without the `/api` in their addresses. `wp2fastify` is a typical Fastify app's: routes registered with
 * constants from an `as const` object in another file, and one app-wide `onRequest` hook
 * that refuses everything except the paths in a `PUBLIC` set. `wp2next` is a Next.js app
 * whose home page reads the session and renders for everyone — which must not count.
 *
 * These tests pin the *evidence* the analyzer writes on each door. The verdicts built
 * from it are pinned in `wp2access.test.js`.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const analyze = async (name) => {
  const { atlas } = await analyzeProject(path.join(here, 'fixtures', name), { followReferences: true, cache: 'off' });
  return atlas;
};
const doorsOf = (atlas) => {
  const routes = atlas.nodes.filter((n) => n.kind === 'endpoint' && n.meta.endpointKind === 'http-route');
  const named = (name) => {
    const door = routes.find((n) => n.name === name);
    assert.ok(door, `no ${name}; have: ${routes.map((n) => n.name).join(', ')}`);
    return door;
  };
  return { routes, named };
};

const hono = doorsOf(await analyze('wp2hono'));
const fastify = doorsOf(await analyze('wp2fastify'));
const next = doorsOf(await analyze('wp2next'));

test('Hono basePath puts /api in front of every route', () => {
  assert.ok(hono.routes.length >= 10, hono.routes.map((n) => n.name).join(', '));
  for (const door of hono.routes) assert.match(door.meta.route, /^\/api\//, door.name);
});

test('a call at the top of the handler whose function throws a 401 is a check, with the refusal as receipt', () => {
  const inbox = hono.named('GET /api/inbox');
  const guard = inbox.meta.guards.find((g) => g.name === 'requirePerson');
  assert.ok(guard, JSON.stringify(inbox.meta.guards));
  assert.equal(guard.basis, 'refusal');
  assert.equal(guard.refusal.path, 'src/auth.ts');
  assert.match(guard.refusal.snippet, /HttpError\(401/);
});

test('a refusal at the end of the function, after a loop that returns on a match, counts', () => {
  const ask = hono.named('POST /api/agent/ask');
  assert.deepEqual(ask.meta.guards.map((g) => [g.name, g.basis]), [['requireAgent', 'refusal']]);
  const work = hono.named('GET /api/orch/work');
  assert.deepEqual(work.meta.guards.map((g) => [g.name, g.basis]), [['requireOrch', 'refusal']]);
});

test('a helper that checks ownership reaches the sign-in refusal two hops away', () => {
  const card = hono.named('GET /api/cards/:id');
  // Since Week 2 the inline handler is followed on its own, so the check also arrives
  // through the reference walk and is named with its chain (`ownCard → requirePerson`).
  const guard = card.meta.guards.find((g) => g.name.split(' → ')[0] === 'ownCard');
  assert.ok(guard, JSON.stringify(card.meta.guards));
  assert.equal(guard.basis, 'refusal');
});

test('reading the session without refusing is not a check', () => {
  // `/api/me` returns null for a stranger; `currentPerson` turns nobody away.
  assert.deepEqual(hono.named('GET /api/me').meta.guards, []);
});

test('an origin check a stranger can walk past is not an app-wide check', () => {
  // `if (origin && origin !== X) throw 403` — no origin header, no refusal.
  for (const name of ['POST /api/auth/start', 'GET /api/e/:token', 'GET /api/health']) {
    assert.deepEqual(hono.named(name).meta.guards, [], name);
  }
});

test('the handler records what it calls first, for atlas.json to be checked against', () => {
  assert.ok(hono.named('GET /api/inbox').meta.firstCalls.includes('requirePerson'));
  assert.ok(hono.named('GET /api/me').meta.firstCalls.includes('currentPerson'));
});

test('Fastify routes registered with constants from another file get their literal paths', () => {
  const names = fastify.routes.map((n) => n.name).sort();
  for (const name of [
    'GET /api/attachments/:id',
    'GET /api/auth/me',
    'GET /api/catalog',
    'POST /api/auth/login',
    'POST /api/auth/logout',
    'POST /api/commands/:name',
  ]) {
    assert.ok(names.includes(name), `${name} missing; have ${names.join(', ')}`);
  }
});

test('an app-wide onRequest hook that refuses covers every door, with its 401 as receipt', () => {
  for (const name of ['GET /api/catalog', 'GET /api/auth/me', 'POST /api/commands/:name', 'GET /api/attachments/:id']) {
    const guard = fastify.named(name).meta.guards.find((g) => g.basis === 'refusal');
    assert.ok(guard, `${name}: ${JSON.stringify(fastify.named(name).meta.guards)}`);
    assert.equal(guard.refusal.path, 'src/app.ts');
    assert.match(guard.refusal.snippet, /401/);
  }
});

test('the paths in the hook’s PUBLIC set are let through, and say so', () => {
  for (const name of ['POST /api/auth/login', 'POST /api/auth/logout']) {
    const door = fastify.named(name);
    assert.deepEqual(door.meta.guards, [], name);
    assert.equal(door.meta.allowListed?.path, 'src/app.ts');
  }
});

test('a page that reads the session and renders anyway carries no refusal', () => {
  const home = next.named('/');
  assert.ok(home.meta.guards.every((g) => g.basis !== 'refusal' && g.basis !== 'library'), JSON.stringify(home.meta.guards));
});

test('a page that redirects a signed-out visitor to sign-in is checked by that redirect', () => {
  const dashboard = next.named('/dashboard');
  const guard = dashboard.meta.guards.find((g) => g.basis === 'refusal');
  assert.ok(guard, JSON.stringify(dashboard.meta.guards));
  assert.match(guard.refusal.snippet, /redirect\('\/login'\)/);
});

test('a route handler that answers 401 when signed out is checked; one that returns null is not', () => {
  assert.ok(next.named('POST /api/notes').meta.guards.some((g) => g.basis === 'refusal'));
  assert.ok(next.named('GET /api/me').meta.guards.every((g) => g.basis !== 'refusal'));
});
