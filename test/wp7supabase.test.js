/**
 * @fileoverview What the analyzer now tells the report about Supabase apps (Week 3, WP7),
 * through the real atlas on synthetic migrations and functions:
 *
 *   - a function that writes or reads rows picked by a user id or email from the request
 *     carries `effect.anyUserId`, so the report files it under "other users' data" (and
 *     under strangers too, because anyone can send it), while one that only writes is
 *     question 1 alone;
 *   - a view over a row-protected table that runs as its owner shows those rows to anyone,
 *     and the near misses — `security_invoker`, a view revoked from the browser roles, a
 *     table anyone may read anyway — are not raised;
 *   - atlas.json "tables" can say a table, or a view, is shared on purpose: the report
 *     stops raising it, and an entry naming nothing is a warning.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject, buildReport, findItem, parseIntent, writeIntent } from '../dist/node/index.js';

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-wp7-supabase-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

const db = `import { createClient } from 'npm:@supabase/supabase-js';
const supabase = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'));
`;
const fn = (body) => `/** @fileoverview Runs an example request handler. */\n${db}Deno.serve(async (req) => { ${body} });`;

test('a function that changes rows for a user the caller names is question 2 as well as 1', async (t) => {
  const functions = {
    'update-profile': `const { user_id, name } = await req.json();
      await supabase.from('profiles').update({ name }).eq('id', user_id);
      return Response.json({ ok: true });`,
    'by-email': `const { email } = await req.json();
      const { data } = await supabase.from('purchases').select('*').eq('email', email);
      return Response.json({ data });`,
    'add-word': `const { word } = await req.json();
      await supabase.from('words').insert({ word });
      return Response.json({ ok: true });`,
  };
  const root = fixture(t, {
    'supabase/config.toml': Object.keys(functions).map((name) => `[functions."${name}"]\nverify_jwt = false\n`).join('\n'),
    ...Object.fromEntries(Object.entries(functions).map(([name, body]) => [`supabase/functions/${name}/index.ts`, fn(body)])),
  });
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const access = (name) => atlas.nodes.find((n) => n.meta.route === `/functions/v1/${name}`).meta.access;
  assert.deepEqual(access('update-profile').effect, { kind: 'write', target: 'profiles', anyUserId: true });
  assert.match(access('update-profile').reason, /write to profiles for any user they name/);
  assert.deepEqual(access('by-email').effect, { kind: 'read', target: 'purchases', anyUserId: true });
  assert.deepEqual(access('add-word').effect, { kind: 'write', target: 'words' });

  const report = buildReport(atlas);
  assert.equal(findItem(report, 'update-profile function').question, 'other-users');
  assert.deepEqual(findItem(report, 'update-profile function').also, ['strangers']);
  assert.equal(findItem(report, 'by-email function').question, 'other-users');
  assert.equal(findItem(report, 'add-word function').question, 'strangers');
  // The receipt reads in the order of the sentence: the function, what it does, the setting.
  const receipt = findItem(report, 'add-word function').receipt.map((r) => r.path);
  assert.deepEqual(receipt, ['supabase/functions/add-word/index.ts', 'supabase/functions/add-word/index.ts', 'supabase/config.toml']);
});

const migrations = {
  'supabase/migrations/001_tables.sql': `-- Example tables.
CREATE TABLE public.readings (id uuid, owner_id uuid, value int);
ALTER TABLE public.readings ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.readings FOR ALL TO authenticated USING (auth.uid() = owner_id);
CREATE TABLE public.notes (id uuid, owner_id uuid, body text);
ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.notes FOR ALL TO authenticated USING (auth.uid() = owner_id);
CREATE TABLE public.secrets (id uuid, owner_id uuid);
ALTER TABLE public.secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY own ON public.secrets FOR ALL TO authenticated USING (auth.uid() = owner_id);
CREATE TABLE public.menu (id uuid, dish text);
ALTER TABLE public.menu ENABLE ROW LEVEL SECURITY;
CREATE POLICY anyone ON public.menu FOR SELECT USING (true);
`,
  'supabase/migrations/002_views.sql': `-- Views over them.
CREATE OR REPLACE VIEW public.readings_summary AS
SELECT r.id, r.value FROM public.readings r;
CREATE VIEW public.notes_safe WITH (security_invoker = true) AS SELECT id, body FROM public.notes;
CREATE VIEW public.secret_list AS SELECT id FROM public.secrets;
REVOKE ALL ON public.secret_list FROM anon;
CREATE VIEW public.menu_view AS SELECT dish FROM public.menu;
`,
};

test('a view that runs as its owner shows a protected table’s rows; the near misses are quiet', async (t) => {
  const root = fixture(t, migrations);
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const table = (name) => atlas.nodes.find((n) => n.kind === 'type' && n.meta.typeKind === 'table' && n.name === name);
  assert.deepEqual(table('readings').meta.exposedByViews.map(({ view, audience }) => [view, audience]), [['readings_summary', 'anon']]);
  assert.deepEqual(table('readings').meta.exposedByViews[0].receipt.map((s) => `${s.path}:${s.line}`), ['supabase/migrations/002_views.sql:2']);
  assert.equal(table('notes').meta.exposedByViews, undefined, 'security_invoker: the rules apply to the reader');
  assert.deepEqual(table('secrets').meta.exposedByViews.map(({ audience }) => audience), ['authenticated'], 'revoked from anon only');
  assert.equal(table('menu').meta.exposedByViews, undefined, 'anyone could read the menu anyway');

  const report = buildReport(atlas);
  assert.equal(findItem(report, 'readings_summary view').question, 'strangers');
  assert.equal(findItem(report, 'secret_list view').question, 'other-users');
  assert.equal(findItem(report, 'notes_safe view'), null);
});

test('atlas.json "tables" quiets a table or a view the owner shares on purpose, and says when it names nothing', async (t) => {
  const root = fixture(t, migrations);
  writeIntent(root, { key: 'tables', value: 'readings_summary', read: 'anyone', reason: 'the summary is public on purpose' });
  writeIntent(root, { key: 'tables', value: 'menu', read: 'anyone', reason: 'the menu is public' });
  writeIntent(root, { key: 'tables', value: 'ghosts', read: 'signed-in', reason: 'nothing' });
  assert.throws(() => writeIntent(root, { key: 'tables', value: 'menu', reason: ' ' }), /Say why the menu table is shared/);
  const saved = JSON.parse(fs.readFileSync(path.join(root, 'atlas.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved.tables), ['readings_summary', 'menu', 'ghosts']);

  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const report = buildReport(atlas);
  assert.equal(findItem(report, 'readings_summary view'), null);
  assert.equal(findItem(report, 'menu table'), null);
  assert.equal(atlas.nodes.find((n) => n.name === 'menu' && n.kind === 'type').meta.sharedOnPurpose.reason, 'the menu is public');
  assert.deepEqual(report.intentWarnings, ['atlas.json says the ghosts table is shared on purpose, but App Atlas found no table by that name']);
});

test('parseIntent reads "tables" and refuses a malformed one without losing the rest', () => {
  const ok = parseIntent({ tables: { menu: 'public' }, guards: ['requireUser'] }, 'atlas.json');
  assert.deepEqual(ok.intent.tables, { menu: 'public' });
  assert.deepEqual(ok.warnings, []);
  const bad = parseIntent({ tables: ['menu'], guards: ['requireUser'] }, 'atlas.json');
  assert.deepEqual(bad.intent.tables, {});
  assert.deepEqual(bad.intent.guards, ['requireUser']);
  assert.match(bad.warnings[0], /"tables" should map a table to the reason its rows are shared/);
  assert.equal(parseIntent({ tables: {} }, 'atlas.json').intent.path, 'atlas.json', 'a file with only "tables" is ours');
});
