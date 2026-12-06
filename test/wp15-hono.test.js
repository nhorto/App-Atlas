/** @fileoverview Verifies that mounted Hono and OpenAPI doors carry their addresses, checks and effects. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';

const dir = fileURLToPath(new URL('./fixtures/hono-workroom', import.meta.url));
const { atlas } = await analyzeProject(dir, { followReferences: true, cache: 'off' });
const doors = new Map(atlas.nodes.filter((item) => item.kind === 'endpoint').map((door) => [door.name, door]));

test('finds an imported OpenAPI description at both nested, prefixed addresses', () => {
  for (const room of ['north', 'south']) {
    const door = doors.get(`PATCH /api/${room}/rooms/equipment/storage/cabinets/:id`);
    assert.ok(door, [...doors.keys()].join(', '));
    assert.equal(door.meta.framework, 'Hono');
    assert.equal(door.meta.sites[0].path, 'src/cabinets.ts');
    assert.equal(door.meta.guards.find((g) => g.name === 'requireMember')?.refusal.path, 'src/entry-check.ts');
    const handlers = new Set(atlas.edges.filter((edge) => edge.fromId === door.id && edge.kind === 'exposed-by')
      .map((edge) => edge.toId));
    const targets = atlas.edges.filter((edge) => handlers.has(edge.fromId) && edge.kind === 'writes-to')
      .map((edge) => atlas.nodes.find((item) => item.id === edge.toId)?.name);
    assert.deepEqual(targets.sort(), ['CACHE', 'Cloudflare Queues (workshop-notices)', 'DB', 'FILES']);
  }
});

test('keeps middleware on its own Hono app, path and side of a mount', () => {
  for (const name of ['GET /api/north/rooms', 'GET /api/annex/notice', 'GET /api/contact/mailing']) {
    assert.deepEqual(doors.get(name)?.meta.guards, [], name);
  }
  assert.ok(doors.get('GET /api/south/rooms')?.meta.guards.some((g) => g.name === 'requireMember'));
  assert.ok(doors.get('POST /api/north/rooms/inventory')?.meta.guards.some((g) => g.name === 'requireMember'));
  assert.ok(doors.get('POST /api/north/rooms/open-workshop')?.meta.guards.some((g) => g.name === 'checkSetup'));
  assert.ok(doors.get('POST /api/north/rooms/reserve')?.meta.guards.some((g) => g.refusal?.snippet.includes('403')));
  assert.deepEqual(doors.get('GET /api/overlap')?.meta.guards, []);
});

test('finds exact paths only when a wildcard handler really uses the table for dispatch', () => {
  const diagram = doors.get('GET /api/documents/diagram');
  assert.equal(diagram?.meta.handlerUnlinked, true);
  assert.ok(!doors.has('POST /api/documents/diagram'));
  assert.ok(!doors.has('GET /api/documents/*'));
});

test('finds served documentation and omits descriptions and changes never mounted', () => {
  assert.ok(doors.get('GET /api/schema.json'));
  assert.ok(![...doors.keys()].some((name) => /draft|added-too-late/.test(name)));
});
