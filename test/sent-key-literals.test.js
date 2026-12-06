/**
 * @fileoverview Checks that a key the server sends to the browser never brings a value
 * written beside it into anything App Atlas shows — the saved atlas, the report, the
 * `check` text, the agent tools, or the browser's report and live code — while the code
 * around it stays readable. Also checks that each key a door sends is its own item with
 * its own approval, so approving one key never quiets another, and that the usual masking
 * shape (a row spread, then its key replaced with a masked one) stays quiet.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, AtlasSource, callMcpTool, persistAtlas } from '../dist/node/index.js';
import { writeIntent } from '../dist/node/analyze/intent.js';
import { maskTextNearCredential, plainlyNotSecret } from '../dist/node/analyze/source-literals.js';
import { fillReceiptCode } from '../dist/node/check/source.js';
import { buildReport, diffReports, reportItems } from '../dist/node/model/report.js';
import { startServer } from '../dist/node/server/index.js';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/sentkeys/', import.meta.url));
const analyze = async (dir) => (await analyzeProject(dir, { followReferences: false, cache: 'off' })).atlas;
const sent = (atlas) => (atlas.meta.secretFindings ?? []).filter((f) => f.kind === 'sent-to-browser');

/**
 * Every value written beside a key in the fixture, and the parts of each that must not
 * show either (the start of the key-shaped string, which a shortened line would keep).
 */
const VALUES = ['Zq7vR2mXw9LpT4kd', 'Hd4Wq8Ln2Zt6Ry', 'Bq7Wm3Np9Xr2Kv5Lz8TcQ', 'sk-test-Bq', 'Mv5Ks9Pt3Wc7Qx', 'Gy6Tn2Rb8Hf4Jd', 'swordfish'];

/**
 * A string shaped like a provider key, put into the copied fixture at test time so no
 * committed file holds one (App Atlas would rightly report it in its own map).
 */
const KEY_SHAPED = ['sk', 'test', 'Bq7Wm3Np9Xr2Kv5Lz8TcQ'].join('-');

function copy(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-sentkeys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  fs.cpSync(fixture, dir, { recursive: true, filter: (file) => path.basename(file) !== '.app-atlas' });
  const index = path.join(dir, 'src', 'index.ts');
  fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('KEY_SHAPED_VALUE', KEY_SHAPED));
  return dir;
}

function assertNoValue(text, where) {
  for (const value of VALUES) assert.ok(!text.includes(value), `${where} shows ${value}`);
}

test('text beside a key sent to the browser is hidden everywhere App Atlas shows code', async (t) => {
  const dir = copy(t);
  const atlas = await analyze(dir);
  assertNoValue(JSON.stringify(atlas), 'the atlas');

  const report = fillReceiptCode(buildReport(atlas), dir, atlas.meta.secretFindings);
  assertNoValue(JSON.stringify(report), 'the report');
  const receipts = (id) => reportItems(report).find((it) => it.id === id).receipt.map((r) => r.code).join('\n');
  // The code still reads: what is read, how it is sent, and the plain words beside it.
  assert.match(receipts('secrets:sent@GET /rotate#PARTNER_SECRET'), /return c\.json\(\{ secret: c\.env\.PARTNER_SECRET \?\? '•••' \}\);/);
  assert.match(receipts('secrets:sent@GET /rotate#PARTNER_SECRET'), /app\.get\('\/rotate', async \(c\) => \{/);
  assert.match(receipts('secrets:sent@GET /link#PARTNER_SECRET'), /`\$\{c\.env\.PARTNER_SECRET\}•••`/);
  assert.match(receipts('secrets:sent@GET /both#OPENAI_API_KEY'), /note: 'see the partner docs, page two', extra: 'x', signature: '•••' \}\);/);
  assert.match(receipts('secrets:sent@GET /dev#WEBHOOK_SECRET'), /c\.env\.WEBHOOK_SECRET \?\? '•••'/);

  // The terminal, its JSON, every fix prompt, and the agent tools.
  const check = spawnSync(process.execPath, [cli, 'check', dir, '--all'], { encoding: 'utf8' });
  assert.equal(check.status === 0 || check.status === 1, true, check.stderr);
  assertNoValue(check.stdout + check.stderr, 'check');
  const json = spawnSync(process.execPath, [cli, 'check', dir, '--json'], { encoding: 'utf8' });
  assertNoValue(json.stdout, 'check --json');
  for (const item of reportItems(report).filter((it) => it.question === 'secrets')) {
    const prompt = spawnSync(process.execPath, [cli, 'check', dir, '--prompt', item.id], { encoding: 'utf8' });
    assert.match(prompt.stdout, /App Atlas/);
    assertNoValue(prompt.stdout, `check --prompt ${item.id}`);
  }
  assertNoValue(fs.readFileSync(path.join(dir, '.app-atlas', 'atlas.json'), 'utf8'), 'the saved atlas');
  persistAtlas(dir, atlas);
  const tool = callMcpTool(new AtlasSource(dir), 'check', { all: true });
  assert.notEqual(tool.isError, true);
  assertNoValue(JSON.stringify(tool), 'the agent tool');

  // The browser: the report, every receipt line opened live, and every piece of code.
  const server = await startServer({ atlas, port: 0, ai: { enabled: false } });
  t.after(() => server.close());
  const live = await (await fetch(`${server.url}/api/report`)).text();
  assertNoValue(live, '/api/report');
  let opened = 0;
  for (const item of reportItems(report)) {
    for (const [index] of item.receipt.entries()) {
      const response = await fetch(`${server.url}/api/source?item=${encodeURIComponent(item.id)}&receipt=${index}`);
      const body = await response.text();
      assertNoValue(body, `/api/source for ${item.id} receipt ${index}`);
      opened += response.status === 200 ? 1 : 0;
    }
  }
  assert.ok(opened > 10);
  let shown = '';
  for (const node of atlas.nodes.filter((n) => n.path === 'src/index.ts')) {
    const response = await fetch(`${server.url}/api/source?id=${encodeURIComponent(node.id)}`);
    if (response.status === 200) shown += (await response.json()).code;
  }
  assertNoValue(shown, '/api/source for the doors');
  // The door's code opens, with the fallback hidden and the rest as written.
  assert.match(shown, /return c\.json\(\{ secret: c\.env\.PARTNER_SECRET \?\? '•••' \}\);/);
  assert.match(shown, /const partner = c\.env\.PARTNER_SECRET \|\|\n\s+'•••';/);
});

test('only text that is plainly not secret stays readable next to a key', () => {
  for (const plain of ['', 'ok', 'not found', 'see the partner docs, page two', '/api/keys/:id', 'Bearer ', 'application/json',
    'https://api.example.com/v1/chat', 'utf8', 'x-session-token', 'Something went wrong. Try again later!']) {
    assert.equal(plainlyNotSecret(plain), true, plain);
  }
  for (const secret of ['Zq7vR2mXw9LpT4kd', KEY_SHAPED, 'hunter22', '/hooks/a9f8e7d6c5b4a3f2',
    'https://user:pass@example.com/db', 'https://example.com/cb?token=abc', 'abcdefghijklmnopqrstuvwxyz', '.Hd4Wq8Ln2Zt6Ry']) {
    assert.equal(plainlyNotSecret(secret), false, secret);
  }

  const source = [
    "const FALLBACK = 'changeme';",
    "const other = 'Kq2Wn7Lp4Zs9';",
    'export function config(env) {',
    "  const key = env.PARTNER_SECRET ?? FALLBACK;",
    "  const label = 'Partner key';",
    "  const url = `https://user:${key}@example.com/hooks/Tq7Wm2Np9Xr4`;",
    "  log('Rp4Ks8Wm3Qz7');",
    "  return { key, label, url, link: '/settings/keys', token: 'abc' };",
    '}',
  ].join('\n');
  const masked = maskTextNearCredential('src/config.ts', source, new Set([4, 6, 8])).split('\n');
  assert.equal(masked.length, 9);
  assert.equal(masked[0], "const FALLBACK = '•••';", 'a fallback kept in a constant is hidden where it is written');
  assert.equal(masked[1], "const other = 'Kq2Wn7Lp4Zs9';", 'a line that touches no key is left alone');
  assert.equal(masked[4], "  const label = 'Partner key';");
  assert.equal(masked[5], '  const url = `•••${key}•••`;');
  assert.equal(masked[6], "  log('Rp4Ks8Wm3Qz7');", 'text on a statement the key does not touch is left alone');
  assert.equal(masked[7], "  return { key, label, url, link: '/settings/keys', token: '•••' };", 'a key-named value is hidden even when short');
  assert.equal(maskTextNearCredential('src/config.ts', source, new Set()), source);
  assert.equal(maskTextNearCredential('README.md', source, new Set([4])), source);
});

test('each key a door sends is its own item, and approving one never quiets another', async (t) => {
  const dir = copy(t);
  const before = buildReport(await analyze(dir));
  const ids = reportItems(before).filter((it) => it.question === 'secrets').map((it) => it.id).sort();
  assert.deepEqual(ids, [
    'secrets:sent@GET /both#OPENAI_API_KEY',
    'secrets:sent@GET /both#PARTNER_SECRET',
    'secrets:sent@GET /dev#PARTNER_SECRET',
    'secrets:sent@GET /dev#WEBHOOK_SECRET',
    'secrets:sent@GET /keys/:id/raw#decrypted key',
    'secrets:sent@GET /link#PARTNER_SECRET',
    'secrets:sent@GET /rotate#PARTNER_SECRET',
  ]);
  // One key read twice on the way out is one item whose receipt shows both reads.
  const dev = sent(await analyze(dir)).find((f) => f.door === 'GET /dev' && f.name === 'PARTNER_SECRET');
  assert.deepEqual(dev.trace.map((site) => site.line), [31, 34, 29]);

  // Approve one of the two keys on /both, and the key on /rotate, from the CLI.
  for (const id of ['secrets:sent@GET /both#PARTNER_SECRET', 'secrets:sent@GET /rotate#PARTNER_SECRET']) {
    const result = spawnSync(process.execPath, [cli, 'intend', id, '-C', dir, '--reason', 'The partner widget signs its own requests.'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'atlas.json'), 'utf8')).secrets, {
    'GET /both#PARTNER_SECRET': 'The partner widget signs its own requests.',
    'GET /rotate#PARTNER_SECRET': 'The partner widget signs its own requests.',
  });
  const approved = buildReport(await analyze(dir));
  const kindOf = (report, id) => reportItems(report).find((it) => it.id === id)?.kind;
  assert.equal(kindOf(approved, 'secrets:sent@GET /both#PARTNER_SECRET'), 'info');
  assert.equal(kindOf(approved, 'secrets:sent@GET /both#OPENAI_API_KEY'), 'problem', 'the other key on the same door is still raised');
  assert.equal(kindOf(approved, 'secrets:sent@GET /rotate#PARTNER_SECRET'), 'info');

  // The door changes which key it returns: the old approval doesn't carry over.
  const file = path.join(dir, 'src', 'index.ts');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(
    "return c.json({ secret: c.env.PARTNER_SECRET ?? 'Zq7vR2mXw9LpT4kd' });", 'return c.json({ secret: c.env.OPENAI_API_KEY });'));
  const after = buildReport(await analyze(dir));
  assert.equal(kindOf(after, 'secrets:sent@GET /rotate#OPENAI_API_KEY'), 'problem');
  assert.equal(kindOf(after, 'secrets:sent@GET /rotate#PARTNER_SECRET'), undefined);
  assert.deepEqual(after.intentWarnings, [
    'atlas.json says GET /rotate#PARTNER_SECRET sends a key to the browser on purpose, but App Atlas found no such key sent there',
  ]);
  const diff = diffReports(approved, after, 'before', null);
  assert.deepEqual(diff.newProblems.map((it) => it.id), ['secrets:sent@GET /rotate#OPENAI_API_KEY']);
  assert.deepEqual(diff.markedIntended.map((it) => it.id), []);
});

test('the browser and the agent tool record the door and the key', async (t) => {
  const dir = copy(t);
  const atlas = await analyze(dir);
  const server = await startServer({ atlas, port: 0, ai: { enabled: false } });
  t.after(() => server.close());
  const item = reportItems(buildReport(atlas)).find((it) => it.id === 'secrets:sent@GET /both#OPENAI_API_KEY');
  assert.deepEqual(item.intent, { key: 'secrets', value: 'GET /both#OPENAI_API_KEY', reason: 'sent to the browser on purpose: <say why>' });
  const response = await fetch(`${server.url}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: server.url },
    body: JSON.stringify({ action: { ...item.intent, reason: 'The browser calls the provider itself.' } }),
  });
  assert.equal(response.status, 200);
  const { applied, report } = await response.json();
  assert.equal(applied, true);
  assert.equal(reportItems(report).find((it) => it.id === item.id).kind, 'info');
  assert.equal(reportItems(report).find((it) => it.id === 'secrets:sent@GET /both#PARTNER_SECRET').kind, 'problem');

  persistAtlas(dir, atlas);
  const tool = callMcpTool(new AtlasSource(dir), 'intend', { item: 'secrets:sent@GET /dev#WEBHOOK_SECRET', reason: 'Only for local testing.' });
  assert.notEqual(tool.isError, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'atlas.json'), 'utf8')).secrets['GET /dev#WEBHOOK_SECRET'], 'Only for local testing.');
  // A door named without its key is refused, not written.
  assert.throws(() => writeIntent(dir, { key: 'secrets', value: 'GET /dev', reason: 'Everything.' }), /Name the door and the key/);
});

test('a row spread and then its key masked stays quiet; the plain key winning is still red', async (t) => {
  const atlas = await analyze(fixture);
  const doors = sent(atlas).map((f) => f.door);
  for (const quiet of ['GET /keys/:id', 'GET /keys/:id/tail', 'GET /keys']) assert.ok(!doors.includes(quiet), quiet);
  // The mask comes first and the spread row's plain key replaces it.
  assert.ok(doors.includes('GET /keys/:id/raw'));

  // Controls: without the mask, the same shapes are red.
  const dir = copy(t);
  const file = path.join(dir, 'src', 'index.ts');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8')
    .replace('return c.json({ ...row, apiKey: mask(row.apiKey) });', 'return c.json({ ...row, note: mask(row.apiKey) });')
    .replace('return c.json(rows.map((row) => ({ ...row, apiKey: mask(row.apiKey) })));', 'return c.json(rows.map((row) => ({ ...row })));'));
  const unmasked = sent(await analyze(dir)).map((f) => f.door);
  assert.ok(unmasked.includes('GET /keys/:id'));
  assert.ok(unmasked.includes('GET /keys'));
});
