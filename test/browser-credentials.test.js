/**
 * @fileoverview Checks that a credential the server hands to the browser while the app
 * runs — in a door's response, a client component's props, or a server action's return —
 * is a problem with a receipt under "Does a secret key reach the browser?", that the near
 * misses (a hash, a masked value, a key id, an httpOnly cookie, a server child) stay quiet,
 * and that "This is intended" turns one into a line with the owner's reason, never "fixed".
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/analyze/index.js';
import { parseIntent, writeIntent } from '../dist/node/analyze/intent.js';
import { fillReceiptCode } from '../dist/node/check/source.js';
import { buildReport, diffReports, reportItems } from '../dist/node/model/report.js';
import { startServer } from '../dist/node/server/index.js';
import { scoreAtlas } from '../scripts/corpus.mjs';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}/`, import.meta.url));
const analyze = async (dir) => (await analyzeProject(dir, { followReferences: false, cache: 'off' })).atlas;
const sent = (atlas) => (atlas.meta.secretFindings ?? []).filter((f) => f.kind === 'sent-to-browser');
const secretsOf = (report) => report.questions.find((q) => q.id === 'secrets');

function copy(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-wp11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  fs.cpSync(fixture(name), dir, { recursive: true, filter: (file) => path.basename(file) !== '.app-atlas' });
  return dir;
}

test('a door that sends a stored key back is a problem; hashes, masks, ids, cookies and new keys are not', async () => {
  const atlas = await analyze(fixture('wp11api'));
  const byDoor = new Map(sent(atlas).map((f) => [f.door ?? `${f.path}:${f.line}`, f]));
  assert.deepEqual([...byDoor.keys()].sort(), [
    'GET /api/debug/config',
    'GET /api/provider/credentials',
    'POST /api/keys/:id/reveal',
    'src/relay.ts:6',
  ]);

  const reveal = byDoor.get('POST /api/keys/:id/reveal');
  assert.equal(reveal.via, 'response');
  assert.deepEqual(reveal.credential, { kind: 'stored-key' });
  // The trace: where the key is decrypted, where it is sent, the door.
  assert.deepEqual(reveal.trace.map((t) => t.line), [16, 17, 12]);
  assert.match(reveal.trace[1].code, /c\.json\(\{ apiKey \}\)/);

  // Through a helper in another file: the receipt opens the line that decrypts it.
  const helper = byDoor.get('GET /api/provider/credentials');
  assert.equal(helper.trace[0].path, 'src/credentials.ts');
  assert.match(helper.trace[0].code, /decryptProviderKey/);

  assert.deepEqual(byDoor.get('GET /api/debug/config').credential, { kind: 'env-key', envName: 'OPENAI_API_KEY' });

  const report = buildReport(atlas);
  const items = secretsOf(report).items;
  assert.equal(secretsOf(report).status, 'problem');
  const problem = items.find((it) => it.id === 'secrets:sent@POST /api/keys/:id/reveal#decrypted key');
  assert.equal(problem.kind, 'problem');
  assert.equal(problem.sentence,
    'POST /api/keys/:id/reveal sends a stored API key back to whoever calls it. Anyone who can call this door can copy the key out of the browser and use it outside your app.');
  assert.ok(problem.receipt.length >= 2);
  assert.match(problem.fixPrompt, /Keep the key on the server/);
  assert.match(problem.fixPrompt, /short-lived token/);
  assert.deepEqual(problem.intent, { key: 'secrets', value: 'POST /api/keys/:id/reveal#decrypted key', reason: 'sent to the browser on purpose: <say why>' });
  assert.match(problem.fixPrompt, /That approves only decrypted key sent by POST \/api\/keys\/:id\/reveal; any other key that door sends is still raised\./);
  assert.ok(report.lookAtThis.includes(problem.id));

  // A response App Atlas can't tie to a door is an honest gap, never red.
  const gap = items.find((it) => it.id.startsWith('secrets:sent@src/relay.ts'));
  assert.equal(gap.kind, 'couldnt-tell');
  assert.match(gap.sentence, /couldn’t tell which door sends it/);

  // None of the near misses is anywhere under the question.
  for (const quiet of ['fingerprint', 'GET /api/keys#', 'summary', 'ask', 'login', 'token', 'public-config', 'POST /api/keys#']) {
    assert.ok(!items.some((it) => it.id.includes(quiet)), quiet);
  }
});

test('a page that passes session tokens to a client component is a problem; a server child, masks and hashes are not', async () => {
  const atlas = await analyze(fixture('wp11next'));
  const byDoor = new Map(sent(atlas).map((f) => [f.door, f]));
  assert.deepEqual([...byDoor.keys()].sort(), [
    '/assistant page',
    '/settings/security page',
    'GET /api/keys/:id',
    'revealKey (server action)',
  ]);
  const page = byDoor.get('/settings/security page');
  assert.equal(page.via, 'client-props');
  assert.equal(page.component, 'SessionList');
  assert.deepEqual(page.credential, { kind: 'session-token', many: true });
  assert.deepEqual(page.trace.map((t) => t.line), [13, 15, 6]);
  assert.equal(byDoor.get('revealKey (server action)').via, 'server-action');
  assert.equal(byDoor.get('/assistant page').credential.envName, 'OPENAI_API_KEY');

  const report = buildReport(atlas);
  const item = secretsOf(report).items.find((it) => it.title === 'Session tokens in /settings/security page');
  assert.equal(item.kind, 'problem');
  assert.equal(item.sentence,
    'The /settings/security page puts your users’ session tokens into the page it sends to the browser (as props of SessionList, a client component). ' +
    'Any script running on that page can read them, and each one signs someone in.');
  assert.match(item.fixPrompt, /Pass only ids or masked values/);
  assert.equal(item.nodeId, null);
});

test('receipts of a key sent to the browser show the code, and never a value', async () => {
  const dir = fixture('wp11api');
  const atlas = await analyze(dir);
  const report = fillReceiptCode(buildReport(atlas), dir, atlas.meta.secretFindings);
  const item = reportItems(report).find((it) => it.id === 'secrets:sent@POST /api/keys/:id/reveal#decrypted key');
  assert.match(item.receipt.map((r) => r.code).join('\n'), /decryptProviderKey/);
  assert.ok(!item.receipt.some((r) => /line hidden/.test(r.code ?? '')));
});

test('"This is intended" keeps the item as the owner’s reason and a comparison says marked intended, not fixed', async (t) => {
  const dir = copy(t, 'wp11api');
  const before = buildReport(await analyze(dir));
  const id = 'secrets:sent@POST /api/keys/:id/reveal#decrypted key';
  assert.equal(reportItems(before).find((it) => it.id === id).kind, 'problem');

  const result = spawnSync(process.execPath, [cli, 'intend', id, '-C', dir, '--reason', 'The browser calls the provider directly.'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /POST \/api\/keys\/:id\/reveal sends a decrypted key to the browser on purpose: The browser calls the provider directly\./);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'atlas.json'), 'utf8')).secrets,
    { 'POST /api/keys/:id/reveal#decrypted key': 'The browser calls the provider directly.' });

  const atlas = await analyze(dir);
  const after = buildReport(atlas);
  const item = reportItems(after).find((it) => it.id === id);
  assert.equal(item.kind, 'info');
  assert.equal(item.intent, undefined);
  assert.match(item.sentence, /Marked intended in atlas\.json: “The browser calls the provider directly\.” It still happens/);
  assert.ok(after.markedIntended.includes(id));
  assert.ok(!after.lookAtThis.includes(id));
  // The door's own check is untouched: it is still checked, not "open on purpose".
  const door = atlas.nodes.find((n) => n.kind === 'endpoint' && n.meta.route === '/api/keys/:id/reveal');
  assert.equal(door.meta.access.verdict, 'checked');

  const diff = diffReports(before, after, 'before', null);
  assert.deepEqual(diff.markedIntended.map((it) => it.id), [id]);
  assert.ok(!diff.fixed.some((it) => it.id === id));
  assert.equal(after.intentWarnings.length, 0);
});

test('the browser’s "This is intended" saves a secrets entry and "Show me" opens the trace', async (t) => {
  const dir = copy(t, 'wp11api');
  const atlas = await analyze(dir);
  const server = await startServer({ atlas, port: 0, ai: { enabled: false } });
  t.after(() => server.close());
  const id = 'secrets:sent@GET /api/provider/credentials#decrypted key';
  const item = reportItems(buildReport(atlas)).find((it) => it.id === id);

  const source = await fetch(`${server.url}/api/source?item=${encodeURIComponent(id)}&receipt=0`);
  assert.equal(source.status, 200);
  const slice = await source.json();
  assert.equal(slice.path, 'src/credentials.ts');
  assert.match(slice.code, /decryptProviderKey/);

  const response = await fetch(`${server.url}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server.url },
    body: JSON.stringify({ action: { ...item.intent, reason: 'The browser calls the provider directly.' } }),
  });
  assert.equal(response.status, 200);
  const { applied, report } = await response.json();
  assert.equal(applied, true);
  assert.equal(reportItems(report).find((it) => it.id === id).kind, 'info');
});

test('every key sent on purpose: the question says so instead of "no secret keys found"', async (t) => {
  const dir = copy(t, 'wp11api');
  fs.rmSync(path.join(dir, 'src', 'relay.ts'));
  for (const entry of ['POST /api/keys/:id/reveal#decrypted key', 'GET /api/provider/credentials#decrypted key', 'GET /api/debug/config#OPENAI_API_KEY']) {
    writeIntent(dir, { key: 'secrets', value: entry, reason: 'On purpose.' });
  }
  const question = secretsOf(buildReport(await analyze(dir)));
  assert.equal(question.status, 'fine');
  assert.equal(question.answer, 'Nothing to fix: 3 keys reach the browser on purpose (atlas.json says why), and nothing else was found.');
});

test('a "secrets" entry that matches nothing, or names no key, is said out loud and approves nothing', async (t) => {
  const dir = copy(t, 'wp11api');
  fs.writeFileSync(path.join(dir, 'atlas.json'), JSON.stringify({ secrets: {
    'GET /api/nowhere#apiKey': 'Old.',
    'POST /api/keys/:id/reveal': 'A door alone.',
  } }));
  const report = buildReport(await analyze(dir));
  assert.deepEqual(report.intentWarnings, [
    'atlas.json says GET /api/nowhere#apiKey sends a key to the browser on purpose, but App Atlas found no such key sent there',
    'atlas.json says POST /api/keys/:id/reveal sends a key to the browser on purpose, but doesn’t say which key, so App Atlas didn’t apply it. ' +
      'Name the door and the key, as in "POST /api/keys/:id/reveal#decrypted key".',
  ]);
  // The door-only entry approves nothing: the key it sends is still a problem.
  assert.equal(reportItems(report).find((it) => it.id === 'secrets:sent@POST /api/keys/:id/reveal#decrypted key').kind, 'problem');
  assert.deepEqual(parseIntent({ secrets: ['POST /x'] }, 'atlas.json').warnings,
    ['atlas.json: "secrets" should map a door and the key it sends ("GET /rotate#PARTNER_SECRET") to the reason it sends it to the browser, so it was ignored']);
  assert.throws(() => writeIntent(dir, { key: 'secrets', value: 'POST /api/keys/:id/reveal#decrypted key', reason: ' ' }),
    /Say why POST \/api\/keys\/:id\/reveal sends a decrypted key to the browser on purpose/);
  assert.throws(() => writeIntent(dir, { key: 'secrets', value: 'POST /api/keys/:id/reveal', reason: 'A door alone.' }),
    /Name the door and the key it sends, as in "POST \/api\/keys\/:id\/reveal#PARTNER_SECRET"/);
});

test('the scorer finds a sheet line anywhere on a key-sent-to-the-browser trace', () => {
  const finding = {
    name: 'token', kind: 'sent-to-browser', path: 'app/page.tsx', line: 6, door: '/settings page',
    trace: [{ path: 'app/page.tsx', line: 13 }, { path: 'app/page.tsx', line: 15 }, { path: 'app/page.tsx', line: 6 }],
  };
  const sheet = { id: 'fixture', doors: [], realProblems: [
    { question: 3, kind: 'browser-credential', where: 'app/page.tsx:13' },
    { question: 3, kind: 'browser-credential', where: 'app/page.tsx:14' },
  ] };
  const atlas = { meta: { secretFindings: [finding] }, nodes: [], edges: [] };
  const report = { items: [{ id: 'secrets:sent@/settings page#token', question: 'secrets', kind: 'problem', nodeId: null,
    receipt: finding.trace }], lookAtThis: [] };
  const result = scoreAtlas(sheet, atlas, report);
  assert.deepEqual(result.problems.details.map((p) => [p.found, p.onReport]), [[true, true], [false, false]]);
  assert.deepEqual(result.report.falseRed, []);
});
