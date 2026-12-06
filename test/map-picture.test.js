/** @fileoverview Checks that the map groups doors by caller and uses colour only for known states. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, AtlasGraph, diffAtlas } from '../dist/node/index.js';
import { buildMapPicture, doorAudience, mapFacts } from '../dist/node/model/map.js';
import { filterLevel } from '../web/src/mapview.ts';
import { layoutLevel } from '../web/src/layout.ts';

const fixture = fileURLToPath(new URL('./fixtures/map-studio/', import.meta.url));
const { atlas } = await analyzeProject(fixture, { followReferences: true, cache: 'off' });
const graph = new AtlasGraph(atlas);

test('recorded access groups people-facing doors, and machine triggers stay together', () => {
  const group = (endpointKind, verdict) => doorAudience({ endpointKind, access: verdict ? { verdict } : undefined });
  assert.equal(group('http-route', 'open'), 'anyone');
  assert.equal(group('http-route', 'intended-open'), 'anyone');
  assert.equal(group('server-action', 'checked'), 'signed-in');
  assert.equal(group('http-route', 'unknown'), 'unknown');
  assert.equal(group('http-route'), 'unknown');
  for (const kind of ['webhook', 'cron', 'queue']) assert.equal(group(kind, 'unknown'), 'machines');

  const { doors, places } = buildMapPicture(graph);
  assert.ok(doors.anyone.length > 8, 'the demo exercises expansion');
  assert.ok(doors['signed-in'].some(({ title }) => title === 'GET /drafts'));
  assert.ok(doors.machines.some(({ title }) => title === 'Scheduled job'));
  assert.ok(doors.machines.some(({ title, state }) => title === 'POST /webhooks/delivery' && state === 'unknown'));
  assert.ok(doors.unknown.some(({ title }) => title === 'GET /lookup'));
  assert.deepEqual(places.filter((item) => item.kind === 'service').map((item) => item.title), ['PostHog', 'Resend']);
  assert.ok(Object.values(doors).flat().every(({ title }) => !title.includes('/rest/v1/')));
});

test('only a recorded problem goes red, and a changed problem keeps both marks', () => {
  const door = graph.nodesOfKind('endpoint').find(({ name }) => name === 'GET /drafts');
  const mark = (verdict) => mapFacts(atlas.meta).mark({ ...door, meta: { ...door.meta, access: verdict ? { verdict } : undefined } }).state;
  assert.equal(mark('checked'), 'fine');
  assert.equal(mark('intended-open'), 'fine');
  assert.equal(mark('open'), 'problem');
  assert.equal(mark('unknown'), 'unknown');
  assert.equal(mark(undefined), 'unknown');

  const table = graph.nodesOfKind('type').find(({ name }) => name === 'postcards');
  const next = { meta: { ...atlas.meta }, nodes: atlas.nodes.map((node) => node.id === table.id ? { ...node, hash: 'different' } : node), edges: atlas.edges };
  next.meta.changes = diffAtlas(atlas, next);
  const card = buildMapPicture(new AtlasGraph(next)).places.find((item) => item.id === table.id);
  // The table card says what the Report says about the same table, word for word.
  assert.equal(card.detail, 'Any signed-in user can read and change every row in postcards.');
  assert.equal(card.state, 'problem');
  assert.equal(card.changed, true);
  assert.ok(card.evidence.some(({ path, line }) => path.endsWith('_postcards.sql') && line === 5));
  assert.equal(mapFacts({ ...atlas.meta, changes: diffAtlas(null, next) }).mark(table).changed, false);

  const readOnly = structuredClone(table);
  readOnly.meta.tableRules.update.kind = 'service-only';
  assert.equal(mapFacts(atlas.meta).mark(readOnly).state, 'unknown', 'broad reads alone are amber');
});

test('secret findings reveal only the location, even in another card that uses the same file', () => {
  const next = { ...atlas, meta: { ...atlas.meta, secretFindings: [
    { path: 'src/studio.ts', line: 8, name: 'Environment variable', kind: 'browser-secret-reference' },
  ] } };
  const picture = buildMapPicture(new AtlasGraph(next));
  assert.equal(picture.secrets[0].state, 'problem');
  assert.deepEqual(picture.secrets[0].evidence, [{ path: 'src/studio.ts', line: 8 }]);
  const nearby = Object.values(picture.doors).flat().flatMap((door) => door.evidence).filter((site) => site.path === 'src/studio.ts');
  assert.ok(nearby.length > 0);
  assert.ok(nearby.every((site) => site.snippet === undefined));
});

test('Files hides generated code, declarations, tests and recursively empty folders', () => {
  const level = graph.getLevel('module:src');
  const expected = ['reminders.ts', 'stock.ts', 'studio.ts', 'templates.ts'];
  assert.deepEqual(filterLevel(level, false).nodes.map(({ name }) => name).sort(), expected);
  const all = filterLevel(level, true);
  assert.ok(all.nodes.some(({ name }) => name === 'config-noise'));
  assert.ok(all.nodes.some(({ name }) => name === 'contracts.ts'));
  assert.ok(all.nodes.some(({ name }) => name === 'designs.generated.ts'));
  assert.ok(all.nodes.some(({ name }) => name === 'tests'));
  const nested = graph.getLevel('module:src/config-noise');
  assert.equal(filterLevel(nested, false).nodes.length, 0);
  const root = graph.getLevel(graph.rootId);
  const src = filterLevel(root, false).nodes.find(({ name }) => name === 'src');
  assert.deepEqual([...src.preview].sort(), expected);
});

test('large levels are paged by kind and direct selection opens the correct page', () => {
  const level = graph.getLevel('module:src');
  const file = level.nodes.find((node) => node.kind === 'file' && !node.plumbing);
  const copies = Array.from({length: 20}, (_, n) => ({ ...file, id: 'f' + n }));
  const crowded = { ...level, nodes: [...level.nodes, ...copies] };
  const shown = filterLevel(crowded, false, null, 'f19');
  assert.ok(shown.pages.every((page) => page.nodes.length <= 9));
  assert.ok(shown.pages.every((page) => /^Files /.test(page.label)));
  assert.ok(shown.nodes.some(({ id }) => id === 'f19'));
});

test('a chain or disconnected level can wrap onto a second row', async () => {
  const { nodes } = filterLevel(graph.getLevel('module:src'), false);
  const edges = nodes.slice(1).map((node, index) => ({
    id: 'e' + index, fromId: nodes[index].id, toId: node.id, kinds: ['imports'], weight: 1,
  }));
  for (const connections of [[], edges]) {
    const positions = [...(await layoutLevel(nodes, connections)).values()];
    assert.equal(positions.length, nodes.length);
    assert.ok(new Set(positions.map(({ y }) => y)).size > 1, 'there is more than one row');
    assert.ok(Math.max(...positions.map(({ x, width }) => x + width)) < 980);
  }
});
