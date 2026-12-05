/** @fileoverview Exercises route coverage before the CLI displays an access headline. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { accessGateFor } from '../dist/node/model/access.js';

function fileNodes(count) {
  return Array.from({ length: count }, () => ({ kind: 'file', language: 'typescript', zone: 'logic' }));
}

function route(framework, address, method = 'GET') {
  return { kind: 'endpoint', meta: { endpointKind: 'http-route', framework, route: address, method } };
}

test('two readable routes are enough in a medium-sized app', () => {
  const facts = { frameworks: ['Fastify'], unreadRoutes: 0 };
  const routes = [route('Fastify', '/one'), route('Fastify', '/two')];
  assert.equal(accessGateFor([...fileNodes(30), ...routes], facts).readable, true);
  assert.equal(accessGateFor([...fileNodes(40), ...routes], facts).readable, false);
});

test('file-routed pages do not look like a missing call-based router because of a declared dependency', () => {
  const facts = { frameworks: ['Next.js', 'Express'], unreadRoutes: 0 };
  assert.equal(accessGateFor([...fileNodes(40), route('Next.js', '/signup', 'PAGE')], facts).readable, true);
});

test('recorded unread Fastify registrations outweigh the dummy routes and routes from another router', () => {
  const nodes = [
    route('Next.js', '/one'), route('Next.js', '/two'), route('Next.js', '/three'),
    route('Fastify', '/health'), route('Fastify', null),
  ];
  const facts = {
    frameworks: ['Fastify', 'Next.js'],
    unreadRoutes: 1,
    unreadByFramework: new Map([['Fastify', { count: 1, first: { path: 'api.ts', line: 2 } }]]),
  };
  const gate = accessGateFor(nodes, facts);
  assert.equal(gate.readable, false);
  assert.match(gate.reason, /registration uses an address .*api.ts:2/);
  assert.equal(accessGateFor([...nodes, route('Fastify', '/account')], facts).readable, true);
});
