/**
 * @fileoverview What the migrations really prove about views and about tables with row
 * security off (Week 3, FIX-B, review #7 and #8): a view that only mentions a table, or
 * shows nothing, is not a leak; grants are replayed in order for reading alone; SQL that
 * can't be read confidently is "couldn't tell"; and with row security off, nothing is
 * claimed for a browser role the table's permissions no longer let in. Every name here is
 * made up.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject, buildReport, findItem, reportItems } from '../dist/node/index.js';
import { readViewQuery } from '../dist/node/analyze/sql-views.js';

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
// #7 — views: only what a view really shows, and only to whom it is really granted
// ---------------------------------------------------------------------------

const readings = `CREATE TABLE public.readings (id uuid, owner_id uuid, value int, created_at timestamptz);
ALTER TABLE public.readings ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.readings FOR ALL TO authenticated USING (auth.uid() = owner_id);
CREATE TABLE public.menu (id uuid, dish text);
ALTER TABLE public.menu ENABLE ROW LEVEL SECURITY;
CREATE POLICY anyone ON public.menu FOR SELECT USING (true);
`;

test('#7 views that only mention a table, or show nothing, are not leaks', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_tables.sql': readings,
    'supabase/migrations/002_views.sql': `
CREATE VIEW public.empty_view AS SELECT r.id FROM public.readings r WHERE false;
CREATE VIEW public.none_view AS SELECT id, value FROM public.readings LIMIT 0;
CREATE VIEW public.string_view AS SELECT 'select * from public.readings' AS hint;
CREATE VIEW public.comment_view AS SELECT dish /* from public.readings */ FROM public.menu -- join readings
;
CREATE VIEW public.extract_view AS SELECT extract(epoch FROM created_at) AS t FROM public.menu, LATERAL (SELECT now() AS created_at) x;
CREATE VIEW public.constant_view AS SELECT 1 AS one, 'x' AS two FROM public.readings;
CREATE VIEW public.fn_view AS SELECT * FROM generate_series(1, 3) AS readings;
`,
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const table = result.nodes.find((n) => n.kind === 'type' && n.name === 'readings');
  assert.equal(table.meta.exposedByViews, undefined, JSON.stringify(table.meta.exposedByViews));
  assert.deepEqual(reportItems(buildReport(result)).filter((it) => / view$/.test(it.title)), []);
});

test('#7 grants are replayed in order, SELECT only: a later grant re-opens, an UPDATE revoke changes nothing', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_tables.sql': readings,
    'supabase/migrations/002_views.sql': `
CREATE VIEW public.regranted AS SELECT id, value FROM public.readings;
REVOKE ALL ON public.regranted FROM anon, authenticated;
GRANT SELECT ON public.regranted TO anon;
CREATE VIEW public.update_revoked AS SELECT id, value FROM public.readings;
REVOKE UPDATE, INSERT, DELETE ON public.update_revoked FROM anon, authenticated;
CREATE VIEW public.closed AS SELECT id, value FROM public.readings;
REVOKE SELECT ON public.closed FROM anon, authenticated;
CREATE VIEW public.public_only AS SELECT id, value FROM public.readings;
REVOKE ALL ON public.public_only FROM PUBLIC;
`,
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const report = buildReport(result);
  assert.equal(findItem(report, 'regranted view').kind, 'problem');
  assert.equal(findItem(report, 'regranted view').question, 'strangers');
  assert.equal(findItem(report, 'update_revoked view').kind, 'problem');
  assert.equal(findItem(report, 'closed view'), null);
  // Revoked from PUBLIC only: Supabase's own grants to the roles may remain — couldn't tell.
  assert.equal(findItem(report, 'public_only view').kind, 'couldnt-tell');
});

test('#7 a table named only in a condition, or SQL that can’t be read, is couldn’t tell, not a problem', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_tables.sql': readings,
    'supabase/migrations/002_views.sql': `
CREATE VIEW public.filtered AS SELECT dish FROM public.menu m WHERE EXISTS (SELECT 1 FROM public.readings r WHERE r.id = m.id);
CREATE VIEW public.derived AS SELECT s.value FROM (SELECT value FROM public.readings) s;
`,
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const report = buildReport(result);
  const filtered = findItem(report, 'filtered view');
  assert.equal(filtered.kind, 'couldnt-tell');
  assert.match(filtered.sentence, /uses readings only to filter or look something up/);
  assert.equal(findItem(report, 'derived view').kind, 'problem', 'a sub-query in FROM is shown rows');
  const unbalanced = readViewQuery('SELECT id FROM readings WHERE (a = 1', (n) => n.toLowerCase());
  assert.match(unbalanced.unsure, /couldn’t read its SQL/);
});

// ---------------------------------------------------------------------------
// #8 — row security off: the table privileges decide, per operation and role
// ---------------------------------------------------------------------------

const logs = 'CREATE TABLE public.logs (id uuid, body text);\n';

test('#8 row security off but every privilege revoked from both browser roles: no claim', async (t) => {
  const root = fixture(t, { 'supabase/migrations/001.sql': logs + 'REVOKE ALL ON public.logs FROM anon, authenticated;\n' });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  assert.equal(findItem(buildReport(result), 'logs table'), null);
});

test('#8 row security off with only reading left is couldn’t tell; with writes left to signed-in users it is question 2', async (t) => {
  const readOnly = fixture(t, { 'supabase/migrations/001.sql': logs + 'REVOKE INSERT, UPDATE, DELETE ON public.logs FROM anon, authenticated;\n' });
  const { atlas: a } = await analyzeProject(readOnly, { cache: 'off' });
  const read = findItem(buildReport(a), 'logs table');
  assert.equal(read.kind, 'couldnt-tell');
  assert.match(read.sentence, /permissions still let people in: anyone who opens your app can read every row in logs/);

  const signedIn = fixture(t, { 'supabase/migrations/001.sql': logs + 'REVOKE ALL ON public.logs FROM anon;\n' });
  const { atlas: b } = await analyzeProject(signedIn, { cache: 'off' });
  const write = findItem(buildReport(b), 'logs table');
  assert.equal(write.kind, 'problem');
  assert.equal(write.question, 'other-users');
  assert.match(write.sentence, /any signed-in user can read, change and delete every row in logs, and add rows/);
  assert.doesNotMatch(write.sentence, /anyone who opens/);
});

test('#8 privileges App Atlas can’t establish say so; untouched defaults are still a problem; a later grant re-opens', async (t) => {
  const unsure = fixture(t, { 'supabase/migrations/001.sql': logs + 'REVOKE ALL ON public.logs FROM PUBLIC;\n' });
  const { atlas: a } = await analyzeProject(unsure, { cache: 'off' });
  const item = findItem(buildReport(a), 'logs table');
  assert.equal(item.kind, 'couldnt-tell');
  assert.match(item.sentence, /^Row rules are off on logs.*couldn’t tell who can reach it/);

  const plain = fixture(t, { 'supabase/migrations/001.sql': logs });
  const { atlas: b } = await analyzeProject(plain, { cache: 'off' });
  assert.equal(findItem(buildReport(b), 'logs table').sentence, 'Row security is off on logs, so anyone who opens your app can read and change every row.');

  const reopened = fixture(t, { 'supabase/migrations/001.sql': logs + 'REVOKE ALL ON public.logs FROM anon, authenticated;\nGRANT INSERT ON public.logs TO anon;\n' });
  const { atlas: c } = await analyzeProject(reopened, { cache: 'off' });
  const back = findItem(buildReport(c), 'logs table');
  assert.equal(back.kind, 'problem');
  assert.match(back.sentence, /anyone who opens your app can add rows to logs\.$/);
});
