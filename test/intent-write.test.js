/** @fileoverview Checks that "This is intended" writes atlas.json without losing what the owner already had. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeIntent } from '../dist/node/analyze/intent.js';

function dir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-intent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('creates atlas.json with a reasoned door, then adds a guard without dropping it', (t) => {
  const root = dir(t);
  const first = writeIntent(root, { key: 'intended', value: 'POST /api/demo', reason: 'free demo, rate limited' });
  assert.equal(first.changed, true);
  writeIntent(root, { key: 'guards', value: 'requireStaff' });
  const again = writeIntent(root, { key: 'guards', value: 'requireStaff' });
  assert.equal(again.changed, false);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'atlas.json'), 'utf8'));
  assert.deepEqual(saved, { intended: { 'POST /api/demo': 'free demo, rate limited' }, guards: ['requireStaff'] });
});

test('keeps keys it does not own and refuses an intended door with no reason', (t) => {
  const root = dir(t);
  fs.writeFileSync(path.join(root, 'atlas.json'), JSON.stringify({ $schema: 'x', public: ['/health'] }));
  writeIntent(root, { key: 'public', value: '/api/auth/*' });
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'atlas.json'), 'utf8'));
  assert.deepEqual(saved, { $schema: 'x', public: ['/health', '/api/auth/*'] });
  assert.throws(() => writeIntent(root, { key: 'intended', value: 'GET /x', reason: ' ' }), /Say why/);
});

test('refuses to overwrite an atlas.json that is not an object', (t) => {
  const root = dir(t);
  fs.writeFileSync(path.join(root, 'atlas.json'), '[1,2]');
  assert.throws(() => writeIntent(root, { key: 'guards', value: 'x' }), /not a JSON object/);
});
