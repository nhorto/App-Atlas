/** @fileoverview Exercises the table grid and the same audience-bound approvals from migrations, the terminal and the browser. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { analyzeProject, buildReport, diffReports, findItem, parseIntent, writeIntent } from '../dist/node/index.js';
import { startServer } from '../dist/node/server/index.js';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const migration = 'supabase/migrations/001_tables.sql';
const writeMigration = (table, sql) => `CREATE TABLE ${table} (user_id uuid, note text);
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
${sql}
`;
const readRule = (audience) => `CREATE POLICY read_rows ON notes FOR SELECT ${audience === 'signed-in' ? 'TO authenticated ' : ''}USING (true);`;

function fixture(t, sql) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-wp12-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.dirname(path.join(root, migration)), { recursive: true });
  fs.writeFileSync(path.join(root, migration), sql);
  return root;
}

async function reportFor(root) {
  return buildReport((await analyzeProject(root, { cache: 'off' })).atlas);
}

function cellsFor(report, name) {
  return report.tables.find((table) => table.name === name).cells;
}

test('the grid restates each operation and only colours reported problems red', async (t) => {
  const root = fixture(t, `
CREATE TABLE mixed (user_id uuid, note text);
ALTER TABLE mixed ENABLE ROW LEVEL SECURITY;
CREATE POLICY public_read ON mixed FOR SELECT USING (true);
CREATE POLICY add_own ON mixed FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY change_staff ON mixed FOR UPDATE TO authenticated USING (auth.jwt() -> 'app_metadata' ->> 'role' = 'admin');
CREATE TABLE signed (user_id uuid);
ALTER TABLE signed ENABLE ROW LEVEL SECURITY;
CREATE POLICY any_member_delete ON signed FOR DELETE TO authenticated USING (true);
CREATE TABLE unclear (user_id uuid);
ALTER TABLE unclear ENABLE ROW LEVEL SECURITY;
CREATE POLICY unknown_check ON unclear FOR SELECT TO authenticated USING (some_check());
CREATE TABLE user_claim (user_id uuid);
ALTER TABLE user_claim ENABLE ROW LEVEL SECURITY;
CREATE POLICY self_claim ON user_claim FOR SELECT TO authenticated USING (auth.jwt() -> 'user_metadata' ->> 'role' = 'admin');
CREATE TABLE open_rows (user_id uuid);
ALTER TABLE open_rows DISABLE ROW LEVEL SECURITY;
CREATE TABLE limited (user_id uuid);
REVOKE ALL ON limited FROM anon, authenticated;
GRANT SELECT ON limited TO authenticated;
`);
  const report = await reportFor(root);
  const mixed = cellsFor(report, 'mixed');
  assert.deepEqual(Object.values(mixed).map((cell) => cell.label), ['Anyone', 'Only their own rows', 'Staff only', 'Nobody']);
  assert.deepEqual(Object.values(mixed).map((cell) => cell.status), ['couldnt-tell', 'fine', 'fine', 'fine']);
  assert.deepEqual(mixed.select.receipt, [{ path: migration, line: 4 }]);
  assert.deepEqual(mixed.delete.receipt, [{ path: migration, line: 3 }]);
  const signed = cellsFor(report, 'signed');
  assert.equal(signed.select.status, 'fine');
  assert.equal(signed.delete.label, 'Signed-in users');
  assert.equal(signed.delete.status, 'problem');
  assert.equal(signed.delete.itemIds[0], findItem(report, 'signed table').id);
  assert.equal(findItem(report, 'signed table').intent, undefined);
  for (const name of ['unclear', 'user_claim']) {
    const read = cellsFor(report, name).select;
    assert.equal(read.label, "Couldn't tell");
    assert.equal(read.status, 'couldnt-tell');
    assert.deepEqual(read.itemIds, []);
  }
  const open = cellsFor(report, 'open_rows');
  assert.ok(Object.values(open).every(({ label }) => label === 'Anyone'));
  // The read rides along on the write problem: on its own it is "check this", as a
  // read-only table with row security off is, so only the write cells are red.
  assert.deepEqual(Object.values(open).map(({ status }) => status), ['couldnt-tell', 'problem', 'problem', 'problem']);
  const limited = cellsFor(report, 'limited');
  assert.equal(limited.select.label, 'Signed-in users');
  assert.equal(limited.select.status, 'couldnt-tell');
  assert.equal(limited.delete.label, 'Nobody');
  assert.ok(limited.select.receipt.length > 1);

  const output = spawnSync(process.execPath, [cli, 'check', root, '--tables'], { encoding: 'utf8' });
  assert.equal(output.status, 1, output.stderr);
  assert.doesNotMatch(output.stdout, /\x1b|The six questions/);
  const heading = output.stdout.split('\n').find((line) => /^Table +Read/.test(line));
  const row = output.stdout.split('\n').find((line) => /^mixed +Anyone/.test(line));
  assert.equal(heading.indexOf('Read'), row.indexOf('Anyone'));
  assert.equal(heading.indexOf('Change'), row.indexOf('Staff only'));
  assert.match(output.stdout, /signed +Nobody +Nobody +Nobody +Signed-in users/);
});

test('a read approval covers equal and narrower audiences and explains a widening', async (t) => {
  const root = fixture(t, writeMigration('notes', readRule('signed-in')));
  const file = path.join(root, 'atlas.json');
  const approve = (read) => fs.writeFileSync(file, JSON.stringify({ tables: { notes: { read, reason: 'For the book club.' } } }));
  approve('signed-in');
  let report = await reportFor(root);
  assert.equal(findItem(report, 'notes table'), null);
  assert.deepEqual(cellsFor(report, 'notes').select.intended, { reason: 'For the book club.', file: 'atlas.json' });
  approve('anyone');
  assert.equal(findItem(await reportFor(root), 'notes table'), null);
  approve('signed-in');
  fs.appendFileSync(path.join(root, migration), '\nALTER POLICY read_rows ON notes TO public;\n');
  report = await reportFor(root);
  const item = findItem(report, 'notes table');
  assert.equal(item.kind, 'couldnt-tell');
  assert.match(item.sentence, /approval.*signed-in users.*anyone can now read/);
  assert.equal(item.intent.read, 'anyone');
  assert.equal(cellsFor(report, 'notes').select.label, 'Anyone');
  assert.equal(cellsFor(report, 'notes').select.intended, undefined);

  fs.writeFileSync(file, JSON.stringify({ tables: { notes: 'An older reason.' } }));
  report = await reportFor(root);
  assert.equal(findItem(report, 'notes table'), null);
  assert.equal(cellsFor(report, 'notes').select.intended.reason, 'An older reason.');
  assert.match(report.intentWarnings[0], /older read approval for notes.*anyone.*"read": "anyone"/);
});

test('approval removes only the read from a combined finding, including when row rules are off', async (t) => {
  const root = fixture(t, writeMigration('notes', `${readRule('anyone')}
CREATE POLICY delete_any ON notes FOR DELETE TO authenticated USING (true);
CREATE TABLE off_rows (user_id uuid);
`));
  fs.writeFileSync(path.join(root, 'atlas.json'), JSON.stringify({
    tables: { notes: { read: 'anyone', reason: 'The record is visible.' }, off_rows: 'Read only on purpose.' },
  }));
  const report = await reportFor(root);
  assert.match(findItem(report, 'notes table').sentence, /signed-in user can delete/);
  for (const table of ['notes', 'off_rows']) {
    const cells = cellsFor(report, table);
    assert.equal(cells.select.status, 'fine');
    assert.ok(cells.select.intended);
    assert.deepEqual(cells.select.itemIds, []);
    assert.equal(cells.delete.status, 'problem');
    const item = findItem(report, `${table} table`);
    assert.doesNotMatch(item.sentence, /\bread\b/);
    assert.equal(item.intent, undefined);
  }
  fs.appendFileSync(path.join(root, migration), 'ALTER POLICY read_rows ON notes TO authenticated;\n');
  fs.writeFileSync(path.join(root, 'atlas.json'), JSON.stringify({ tables: { notes: { read: 'signed-in', reason: 'For members.' } } }));
  const before = await reportFor(root);
  fs.appendFileSync(path.join(root, migration), 'ALTER POLICY read_rows ON notes TO public;\n');
  const after = await reportFor(root);
  const diff = diffReports(before, after, 'before', null);
  assert.deepEqual(diff.newProblems, []);
  assert.match(diff.newCouldntTell[0].sentence, /approval.*signed-in users.*anyone can now read/);
  assert.equal(cellsFor(after, 'notes').delete.status, 'problem');
});

test('a view approval respects its audience, and its finding explains the read cell', async (t) => {
  const root = fixture(t, writeMigration('notes', `
CREATE POLICY own ON notes FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE VIEW note_list AS SELECT note FROM notes;
REVOKE SELECT ON note_list FROM anon;
`));
  writeIntent(root, { key: 'tables', value: 'note_list', read: 'signed-in', reason: 'The members can browse.' });
  assert.equal(findItem(await reportFor(root), 'note_list view'), null);
  fs.appendFileSync(path.join(root, migration), 'GRANT SELECT ON note_list TO anon;\n');
  const report = await reportFor(root);
  assert.match(findItem(report, 'note_list view').sentence, /approval.*signed-in users.*anyone can now read/);
  assert.equal(cellsFor(report, 'notes').select.status, 'problem');
  assert.equal(cellsFor(report, 'notes').select.label, 'Only their own rows');
  assert.deepEqual(cellsFor(report, 'notes').select.itemIds, [findItem(report, 'note_list view').id]);
});

test('terminal and browser writes round-trip the current audience and preserve other entries', async (t) => {
  const root = fixture(t, writeMigration('notes', readRule('signed-in')) + writeMigration('flyers', 'CREATE POLICY show ON flyers FOR SELECT TO authenticated USING (true);'));
  const file = path.join(root, 'atlas.json');
  fs.writeFileSync(file, JSON.stringify({ tables: { legacy: 'Keep me.' }, extra: 'keep me too' }));
  const saved = spawnSync(process.execPath, [cli, 'intend', '--table', 'notes', '--reason', 'For members.', '--dir', root], { encoding: 'utf8' });
  assert.equal(saved.status, 0, saved.stderr);
  let stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(stored.tables, { legacy: 'Keep me.', notes: { read: 'signed-in', reason: 'For members.' } });

  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const server = await startServer({ atlas, port: 0 });
  t.after(() => server.close());
  const report = await (await fetch(`${server.url}/api/report`)).json();
  const flyers = report.tables.find((table) => table.name === 'flyers');
  const proof = await (await fetch(`${server.url}/api/source?table=${encodeURIComponent(flyers.id)}&operation=select&receipt=0`)).json();
  assert.match(proof.code, /CREATE POLICY show/);
  const item = findItem(report, 'flyers table');
  const post = (action) => fetch(`${server.url}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  fs.appendFileSync(path.join(root, migration), 'ALTER POLICY show ON flyers TO public;\n');
  const stale = await post({ ...item.intent, reason: 'A stale approval.' });
  assert.equal(stale.status, 409);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tables.flyers, undefined);
  // Without the audience the page showed, nothing the owner saw is being approved.
  const { read: _shown, ...withoutAudience } = item.intent;
  assert.equal((await post({ ...withoutAudience, reason: 'No audience.' })).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tables.flyers, undefined);
  // A key "sent on purpose" must be one the page is showing, or it would silence a future one unseen.
  assert.equal((await post({ key: 'secrets', value: 'GET /nothing-here', reason: 'Pre-approved.' })).status, 409);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).secrets, undefined);
  const current = await (await fetch(`${server.url}/api/report`)).json();
  const response = await post({ ...findItem(current, 'flyers table').intent, reason: 'For every visitor.' });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.applied, true);
  assert.equal(cellsFor(result.report, 'flyers').select.intended.reason, 'For every visitor.');
  stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(stored.tables.flyers, { read: 'anyone', reason: 'For every visitor.' });
  assert.equal(stored.extra, 'keep me too');
  assert.deepEqual(parseIntent(stored, 'atlas.json').intent.tables, stored.tables);
  assert.equal(writeIntent(root, { key: 'tables', value: 'flyers', ...stored.tables.flyers }).changed, false);
});

test('app-local table approval keeps the inherited file and refuses linked files', (t) => {
  const root = fixture(t, '');
  const app = path.join(root, 'app');
  const shared = path.join(root, 'atlas.json');
  fs.mkdirSync(app);
  fs.writeFileSync(shared, '{"tables":{"older":"For visitors."}}\n');
  const action = { key: 'tables', value: 'notes', read: 'signed-in', reason: 'For members.' };
  writeIntent(app, action, root);
  assert.equal(fs.readFileSync(shared, 'utf8'), '{"tables":{"older":"For visitors."}}\n');
  const local = path.join(app, 'atlas.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(local, 'utf8')).tables, {
    older: 'For visitors.', notes: { read: 'signed-in', reason: 'For members.' },
  });
  fs.unlinkSync(local);
  fs.linkSync(shared, local);
  assert.throws(() => writeIntent(app, action, root), /is linked/);
  assert.deepEqual(fs.readdirSync(app), ['atlas.json']);
});

test('a table that already let everyone add rows and now also lets them delete is a new problem', async (t) => {
  const root = fixture(t, writeMigration('notes', 'CREATE POLICY add_any ON notes FOR INSERT TO authenticated WITH CHECK (true);'));
  const before = await reportFor(root);
  assert.equal(cellsFor(before, 'notes').insert.status, 'problem');
  fs.appendFileSync(path.join(root, migration), 'CREATE POLICY delete_any ON notes FOR DELETE TO authenticated USING (true);\n');
  const after = await reportFor(root);
  assert.equal(cellsFor(after, 'notes').delete.status, 'problem');
  const diff = diffReports(before, after, 'before', null);
  assert.ok(diff.newProblems.some((item) => item.tableOperations?.includes('delete')), 'the new delete is reported as new');
});
