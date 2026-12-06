/**
 * @fileoverview `atlas.json`, the project's own word about its doors (Week 1, WP2).
 *
 * The file teaches App Atlas names and intentions and never overrides the code: a guard
 * it lists checks a door only when the handler calls it first, and every name or path
 * that matches nothing comes back as a warning a reader will see, so a stale entry is
 * noticed rather than trusted.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';
import { parseIntent } from '../dist/node/analyze/intent.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const { atlas } = await analyzeProject(path.join(here, 'fixtures', 'wp2intent'), { followReferences: true, cache: 'off' });
const door = (name) => atlas.nodes.find((n) => n.kind === 'endpoint' && n.name === name);

test('a guard named in atlas.json and called first checks the door, and says where the claim came from', () => {
  const access = door('GET /projects').meta.access;
  assert.equal(access.verdict, 'checked');
  assert.equal(access.source, 'intent-file');
  assert.equal(access.check, 'requireTeam');
  assert.match(access.reason, /atlas\.json/);
});

test('a guard named in atlas.json does nothing for a handler that does not call it', () => {
  const access = door('POST /projects').meta.access;
  assert.notEqual(access.verdict, 'checked');
  assert.notEqual(access.verdict, 'open');
});

test('public patterns and intended doors are open on purpose, with the reason given', () => {
  assert.equal(door('GET /share/:id').meta.access.verdict, 'intended-open');
  assert.equal(door('GET /share/:id').meta.access.source, 'intent-file');
  const whoami = door('GET /whoami').meta.access;
  assert.equal(whoami.verdict, 'intended-open');
  assert.match(whoami.reason, /^Returns null when signed out; that is fine\./);
});

test('names and paths that match nothing are warned about, first, in plain words', () => {
  const [first, second] = atlas.meta.warnings;
  assert.equal(first, 'atlas.json says requireFoo is a check, but no handler calls it first — it was not used');
  assert.equal(second, 'atlas.json says /old/* is public, but no door matches it');
  assert.deepEqual(atlas.meta.intentFile.problems, [first, second]);
});

test('the file never overrides evidence: code that refuses is still the receipt', async () => {
  // wp2hono has no atlas.json; its requirePerson doors are checked by the code. A guard
  // list could only ever add a name, never take a refusal away or replace its receipt.
  const { atlas: hono } = await analyzeProject(path.join(here, 'fixtures', 'wp2hono'), { followReferences: true, cache: 'off' });
  const inbox = hono.nodes.find((n) => n.name === 'GET /api/inbox');
  assert.equal(inbox.meta.access.source, 'code');
  assert.equal(hono.meta.intentFile, undefined);
});

test('a broken or foreign atlas.json is reported or ignored, never trusted', () => {
  assert.deepEqual(parseIntent({ clusterName: 'mongo' }, 'atlas.json'), { intent: null, warnings: [] });
  const wrong = parseIntent({ guards: 'requireAuth', public: ['/x'] }, 'atlas.json');
  assert.deepEqual(wrong.intent.guards, []);
  assert.match(wrong.warnings[0], /"guards" should be a list of strings/);
  assert.equal(parseIntent([], 'atlas.json').intent, null);
});

test('ATLAS.md says what in atlas.json matched nothing, under the door count', async () => {
  const { renderAtlasMarkdown, AtlasGraph } = await import('../dist/node/index.js');
  const markdown = renderAtlasMarkdown(new AtlasGraph(atlas));
  assert.match(markdown, /- atlas\.json says requireFoo is a check, but no handler calls it first — it was not used\./);
});
