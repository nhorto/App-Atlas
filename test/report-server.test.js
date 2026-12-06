/** @fileoverview Checks that the browser can read a report and record intent without losing the owner's file. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject } from '../dist/node/analyze/index.js';
import { buildReport } from '../dist/node/model/report.js';
import { startServer } from '../dist/node/server/index.js';

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-atlas-report-'));
  const intentFile = path.join(root, 'atlas.json');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'report-test', dependencies: { hono: '4.6.0' } }));
  fs.writeFileSync(path.join(root, 'wrangler.toml'), [
    'name = "report-test"',
    'main = "app.ts"',
    '[[d1_databases]]',
    'binding = "DB"',
    'database_name = "board"',
    'database_id = "synthetic"',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'app.ts'), [
    "import { Hono } from 'hono';",
    'const app = new Hono();',
    "app.post('/shared-board', async (c) => {",
    "  const { message } = await c.req.json();",
    "  await c.env.DB.prepare('INSERT INTO board (message) VALUES (?)').bind(message).run();",
    "  return c.json({ saved: true });",
    '});',
    'export default app;',
  ].join('\n'));
  const { atlas } = await analyzeProject(root);
  const server = await startServer({ atlas, port: 0, ai: { enabled: false } });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { atlas, server, intentFile };
}

function post(server, action, origin = server.url) {
  return fetch(`${server.url}/api/intent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ action }),
  });
}

test('the report matches the current atlas and changes when the server receives a new one', async (t) => {
  const { atlas, server } = await setup(t);
  const get = async () => {
    const response = await fetch(`${server.url}/api/report`);
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await get(), buildReport(atlas));
  const updated = { ...atlas, meta: { ...atlas.meta, name: 'Updated report' } };
  server.update(updated);
  assert.deepEqual(await get(), buildReport(updated));
});

test('saving a reason preserves other settings and returns the rechecked report', async (t) => {
  const { atlas, server, intentFile } = await setup(t);
  fs.writeFileSync(intentFile, JSON.stringify({ $schema: 'example' }));
  const report = buildReport(atlas);
  const item = report.questions.flatMap((question) => question.items).find((one) => one.title === 'POST /shared-board');
  assert.ok(item?.intent);
  const source = await fetch(`${server.url}/api/source?item=${encodeURIComponent(item.id)}&receipt=0`);
  assert.equal(source.status, 200);
  assert.equal((await source.json()).path, 'app.ts');
  const result = await post(server, { ...item.intent, reason: 'The notice board is shared.' });
  assert.equal(result.status, 200);
  const { applied, report: checked } = await result.json();
  assert.equal(applied, true);
  assert.ok(!checked.questions.some((question) => question.items.some((one) => one.id === item.id)));
  assert.deepEqual(checked, await (await fetch(`${server.url}/api/report`)).json());
  assert.deepEqual(JSON.parse(fs.readFileSync(intentFile, 'utf8')), {
    $schema: 'example',
    intended: { 'POST /shared-board': 'The notice board is shared.' },
  });
});

test('saving a way in requires a reason', async (t) => {
  const { server, intentFile } = await setup(t);
  const result = await post(server, { key: 'intended', value: 'POST /shared-board' });
  assert.equal(result.status, 400);
  assert.match((await result.json()).error, /Say why/);
  assert.ok(!fs.existsSync(intentFile));
});

test('saving intent leaves a non-object atlas.json alone', async (t) => {
  const { server, intentFile } = await setup(t);
  fs.writeFileSync(intentFile, '[]');
  const result = await post(server, { key: 'intended', value: 'POST /shared-board', reason: 'It is shared.' });
  assert.equal(result.status, 400);
  assert.match((await result.json()).error, /not a JSON object/);
  assert.equal(fs.readFileSync(intentFile, 'utf8'), '[]');
});

test('saving intent rejects other origins, even on the same machine', async (t) => {
  const { server, intentFile } = await setup(t);
  const action = { key: 'intended', value: 'POST /shared-board', reason: 'It is shared.' };
  for (const origin of ['https://example.test', `http://localhost:${server.port}`, 'null']) {
    const result = await post(server, action, origin);
    assert.equal(result.status, 403);
  }
  assert.ok(!fs.existsSync(intentFile));
});


test('a declaration containing a flagged location is hidden before clipping the declaration', async (t) => {
  const { atlas, server } = await setup(t);
  const file = path.join(atlas.meta.root, 'app.ts');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const flagged = 'shortfakevalue';
  const node = { ...atlas.nodes.find((entry) => entry.path === 'app.ts'), startLine: 2, endLine: 80 };
  lines[3] += ` const data = "${flagged}";`;
  while (lines.length < 70) lines.push('');
  lines[69] = `const data = "${flagged}";`;
  fs.writeFileSync(file, lines.join('\n'));
  server.update({
    ...atlas, nodes: [...atlas.nodes.filter((entry) => entry.id !== node.id), node],
    meta: { ...atlas.meta, secretFindings: [{ name: 'data', kind: 'source-literal', path: 'app.ts', line: 70 }] },
  });
  const result = await fetch(`${server.url}/api/source?id=${encodeURIComponent(node.id)}`);
  assert.equal(result.status, 200);
  const { code } = await result.json();
  assert.ok(!code.includes(flagged), 'the flagged declaration must hide the value');
  assert.equal(code, '(line hidden: it contains a secret)');
});

test('a receipt edited after analysis hides a newly added lowercase credential', async (t) => {
  const { atlas, server } = await setup(t);
  const file = path.join(atlas.meta.root, 'app.ts');
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const token = 'abcdefghijklmnopqrstuvwxyzabcdefghi';
  const evidence = buildReport(atlas).questions.flatMap((question) => question.items).find((item) => item.title === 'POST /shared-board');
  const index = evidence.receipt.findIndex((line) => line.path === 'app.ts');
  lines[evidence.receipt[index].line - 1] += ` // api_key = "${token}"`;
  fs.writeFileSync(file, lines.join('\n'));
  const result = await fetch(`${server.url}/api/source?item=${encodeURIComponent(evidence.id)}&receipt=${index}`);
  assert.equal(result.status, 200);
  const { code } = await result.json();
  assert.ok(!code.includes(token), 'the edited receipt must hide the value');
  assert.equal(code, '(line hidden: it contains a secret)');
});

test('every browser API read requires a loopback Host header', async (t) => {
  const { server } = await setup(t);
  for (const endpoint of ['/api/health', '/api/report', '/api/source']) {
    const status = await new Promise((resolve, reject) => {
      http.get(`${server.url}${endpoint}`, { headers: { host: 'foreign.example.test' } }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on('error', reject);
    });
    assert.equal(status, 403, endpoint);
  }
});

test('a moved door returns a warning without refreshing away its form', { timeout: 10_000 }, async (t) => {
  const { atlas, server } = await setup(t);
  const events = await fetch(`${server.url}/api/events`);
  const reader = events.body.getReader();
  try {
    const decode = new TextDecoder();
    assert.match(decode.decode((await reader.read()).value), /^retry:/);
    const source = path.join(atlas.meta.root, 'app.ts');
    const code = fs.readFileSync(source, 'utf8');
    fs.writeFileSync(source, code.replace("'/shared-board'", "'/shared'"));
    const reason = 'A public notice board.';
    const result = await post(server, { key: 'intended', value: 'POST /shared-board', reason });
    assert.equal(result.status, 200);
    const failed = await result.json();
    assert.equal(failed.applied, false);
    assert.match(failed.warning, /no door matches/);

    const success = await post(server, { key: 'intended', value: 'POST /shared', reason });
    assert.equal(success.status, 200);
    const saved = await success.json();
    assert.equal(saved.applied, true);
    const event = decode.decode((await reader.read()).value);
    const data = event.split('\n').find((line) => line.startsWith('data: '));
    assert.equal(JSON.parse(data.slice(6)).generatedAt, saved.report.generatedAt);
  } finally {
    await reader.cancel();
  }
});

test('the browser returns a plain error when the intent map is invalid', async (t) => {
  const { server, intentFile } = await setup(t);
  fs.writeFileSync(intentFile, '{"intended":{"previous":42}}');
  const invalid = await post(server, { key: 'intended', value: 'POST /shared-board', reason: 'A public notice board.' });
  assert.equal(invalid.status, 400);
  const error = await invalid.json();
  assert.equal(error.applied, false);
  assert.match(error.error, /Fix the existing entries/);
});
