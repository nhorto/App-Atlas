/**
 * @fileoverview An `atlas.json` entry never makes something look safer than the code shows
 * (Week 3, FIX-B, review #3 and #5): a guard that only reads who is signed in, or a
 * function App Atlas read and saw let every caller through, is not counted and is said out
 * loud — while a check it can't read (a package) still counts once it is called first —
 * and a `public` or `intended` entry that only matches doors in tests is warned about.
 * Every name here is made up.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject } from '../dist/node/index.js';
import { computeAccess } from '../dist/node/model/access.js';
import { verifyIntent } from '../dist/node/analyze/intent.js';

const site = (path, line, snippet) => ({ path, line, nodeId: null, ...(snippet ? { snippet } : {}) });

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fixb-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

function atlas(nodes, meta = {}) {
  return {
    meta: {
      name: 'demo', root: '/demo', generatedAt: '2026-12-06T00:00:00.000Z', toolVersion: '0.0.0',
      stats: { accessGate: { readable: true, reason: null }, access: null }, warnings: [], ...meta,
    },
    nodes,
    edges: [],
  };
}

function door(name, access, extra = {}) {
  const [method, route] = name.split(' ');
  const { id, ...meta } = extra;
  return {
    id: id ?? `endpoint:http-route:${name}`, kind: 'endpoint', name, zone: 'server', path: 'src/app.ts', startLine: 1,
    meta: { method, route, framework: 'Hono', endpointKind: 'http-route', guards: [], sites: [site('src/app.ts', 1)], access, ...meta },
  };
}
const open = (effect, line = 1) => ({ verdict: 'open', reason: 'anyone can send it', source: 'code', receipt: [site('src/app.ts', line)], effect });
const unknown = (extra = {}) => ({ verdict: 'unknown', reason: 'couldn’t tell', source: 'code', receipt: [site('src/app.ts', 1)], ...extra });
const question = (report, id) => report.questions.find((q) => q.id === id);
const ids = (report, id, kind) => question(report, id).items.filter((it) => !kind || it.kind === kind).map((it) => it.id);

// ---------------------------------------------------------------------------
// #3 — a guard entry never makes a mere session read "checked"
// ---------------------------------------------------------------------------

/** A door whose handler calls `call` first and then writes to the database. */
function writingDoor(call, extra = {}) {
  const nodes = [
    {
      id: 'endpoint:http-route:POST /api/notes', kind: 'endpoint', name: 'POST /api/notes', zone: 'server', path: 'src/app.ts', startLine: 3,
      meta: { method: 'POST', route: '/api/notes', framework: 'Hono', endpointKind: 'http-route', sites: [site('src/app.ts', 3)], guards: [], firstCalls: [call], ...extra },
    },
    { id: 'function:handler', kind: 'function', name: 'handler', zone: 'server', path: 'src/app.ts', startLine: 3, meta: {} },
    { id: 'store:db', kind: 'store', name: 'notes', zone: 'data', meta: { client: 'pg', storeKind: 'sql', tables: ['notes'], sites: [] } },
  ];
  const edges = [
    { id: 'e1', kind: 'exposed-by', fromId: nodes[0].id, toId: 'function:handler' },
    { id: 'e2', kind: 'writes-to', fromId: 'function:handler', toId: 'store:db' },
  ];
  return { nodes, edges };
}
const intentFile = (guards) => ({ path: 'atlas.json', guards, public: [], intended: {}, tables: {} });

test('#3 a session reader listed as a check is not counted, and atlas.json is told why', () => {
  const { nodes, edges } = writingDoor('auth.getSession', {
    guards: [{ name: 'auth.getSession', how: 'call', provider: null, path: 'src/app.ts', line: 4, confidence: 'likely', basis: 'session-read' }],
  });
  const without = computeAccess(nodes, edges).get(nodes[0].id);
  const withEntry = computeAccess(nodes, edges, { intent: intentFile(['getSession']) }).get(nodes[0].id);
  assert.equal(without.verdict, 'unknown');
  assert.equal(withEntry.verdict, 'unknown', 'the entry changes nothing');
  assert.deepEqual(verifyIntent(intentFile(['getSession']), nodes), [
    'atlas.json says getSession is a check, but it only reads who is signed in — it was not used',
  ]);
});

test('#3 a project function App Atlas read and saw refuse nobody is not counted — and never turns red on that', () => {
  const { nodes, edges } = writingDoor('audit', { firstCallsNotRefusing: ['audit'] });
  assert.equal(computeAccess(nodes, edges).get(nodes[0].id).verdict, 'open', 'without the entry the door is open');
  const access = computeAccess(nodes, edges, { intent: intentFile(['audit']) }).get(nodes[0].id);
  // The owner says it is a check, App Atlas read it and found no refusal: couldn't tell.
  assert.equal(access.verdict, 'unknown');
  assert.match(access.reason, /atlas\.json says audit is a check, but App Atlas read it and found no place where it turns a caller away/);
  assert.deepEqual(verifyIntent(intentFile(['audit']), nodes), [
    'atlas.json says audit is a check, but App Atlas read it and found no place where it turns a caller away — it was not used',
  ]);
});

test('#3 a check App Atlas can’t read (a package) still counts when it is called first', () => {
  const { nodes, edges } = writingDoor('requireMember');
  const access = computeAccess(nodes, edges, { intent: intentFile(['requireMember']) }).get(nodes[0].id);
  assert.equal(access.verdict, 'checked');
  assert.equal(access.source, 'intent-file');
  assert.deepEqual(verifyIntent(intentFile(['requireMember']), nodes), []);
});

test('#3 the analyzer records which first calls it read and found no refusal in', async (t) => {
  const root = fixture(t, {
    'package.json': JSON.stringify({ name: 'notes', dependencies: { hono: '4.0.0' } }),
    'src/index.ts': `import { Hono } from 'hono';
const app = new Hono();
function audit(c: any) { console.log(c.req.path); }
function requireUser(c: any) { if (!c.get('user')) return c.json({ error: 'no' }, 401); }
app.post('/api/notes', async (c) => { audit(c); return c.json({ ok: true }); });
app.post('/api/private', async (c) => { requireUser(c); return c.json({ ok: true }); });
export default app;
`,
    'atlas.json': JSON.stringify({ guards: ['audit'] }),
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const notes = result.nodes.find((n) => n.name === 'POST /api/notes');
  assert.deepEqual(notes.meta.firstCallsNotRefusing, ['audit']);
  assert.notEqual(notes.meta.access.verdict, 'checked');
  assert.ok(result.meta.warnings.some((w) => /says audit is a check, but App Atlas read it/.test(w)));
});


test('#5 public and intended entries that only match doors in tests are warned about', () => {
  const testDoor = { ...door('GET /fixtures/seed', unknown()), zone: 'test' };
  const declared = door('POST /test/reset', unknown(), { declaredInTest: true });
  const real = door('GET /health', unknown());
  const warnings = verifyIntent({
    path: 'atlas.json', guards: [], tables: {},
    public: ['/fixtures/*', '/health'],
    intended: { 'POST /test/reset': 'only for tests' },
  }, [testDoor, declared, real]);
  assert.deepEqual(warnings, [
    'atlas.json says /fixtures/* is public, but it only matches doors in tests — it was not used',
    'atlas.json explains POST /test/reset, but it only matches doors in tests — it was not used',
  ]);
});
