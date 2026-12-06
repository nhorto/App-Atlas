/**
 * @fileoverview The report says only what was proven, about every door (Week 3, FIX-B,
 * review #5, #6, #10 and #13): an approval to read a table never hides a write to it,
 * question 1 never says "every door is checked" beside an unknown door, two doors with one
 * title stay two, a webhook that spends money is a bill question too, and a table's name
 * alone is never proof that it records payments. Every name here is made up.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject, buildReport, findItem, numberedItems, reportItems } from '../dist/node/index.js';
import { recordsPayments } from '../dist/node/model/report.js';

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
// #5 — "shared on purpose" approves reading, nothing more
// ---------------------------------------------------------------------------

const menu = `CREATE TABLE public.menu (id uuid, dish text);
ALTER TABLE public.menu ENABLE ROW LEVEL SECURITY;
CREATE POLICY anyone ON public.menu FOR SELECT USING (true);
`;

test('#5 a table shared on purpose for reading still raises a later broad write', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_menu.sql': menu,
    'supabase/migrations/002_wipe.sql': 'CREATE POLICY wipe ON public.menu FOR DELETE TO anon USING (true);\n',
    'atlas.json': JSON.stringify({ tables: { menu: 'The menu is public to read' } }),
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const item = findItem(buildReport(result), 'menu table');
  assert.equal(item.kind, 'problem');
  assert.match(item.sentence, /delete every row in menu/);
});

test('#5 the same approval with only reading quiets the table', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_menu.sql': menu,
    'atlas.json': JSON.stringify({ tables: { menu: 'The menu is public to read' } }),
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  assert.equal(findItem(buildReport(result), 'menu table'), null);
});

// ---------------------------------------------------------------------------
// #6 — question 1 is answered from every door
// ---------------------------------------------------------------------------

test('#6 an unknown door filed under the bill is also under question 1, once', () => {
  const report = buildReport(atlas([door('POST /api/ask', unknown({ effect: { kind: 'paid', target: 'OpenAI' } }))]));
  const strangers = question(report, 'strangers');
  assert.equal(strangers.status, 'couldnt-tell');
  assert.doesNotMatch(strangers.answer, /checked or open on purpose/);
  assert.deepEqual(ids(report, 'strangers'), ids(report, 'bill'), 'the same item, by the same id');
  assert.equal(report.couldntTellCount, 1);
  assert.equal(numberedItems(report).length, 1, 'one number');
  assert.deepEqual(findItem(report, 'POST /api/ask').also, ['strangers']);
});

test('#6 unknown webhook and other-users doors are under question 1 too; "every door is checked" only when true', () => {
  const report = buildReport(atlas([
    door('POST /hooks/pay', unknown(), { endpointKind: 'webhook' }),
    door('GET /api/people/:id', unknown({ effect: { kind: 'read', target: 'people', anyUserId: true } })),
    door('GET /api/me', { verdict: 'checked', reason: 'requireUser', source: 'code', receipt: [], check: 'requireUser' }),
  ]));
  assert.equal(ids(report, 'strangers', 'couldnt-tell').length, 2);
  const fine = buildReport(atlas([door('GET /api/me', { verdict: 'checked', reason: 'x', source: 'code', receipt: [], check: 'x' })]));
  assert.match(question(fine, 'strangers').answer, /^No — all 1 door App Atlas found is checked or open on purpose\.$/);
});

// ---------------------------------------------------------------------------
// #10 — distinct doors stay distinct; a paid webhook is a bill question too
// ---------------------------------------------------------------------------

test('#10 two different doors with one title are two problems, each with its own receipt', () => {
  const report = buildReport(atlas([
    door('POST /same', open({ kind: 'write', target: 'db' }, 3), { id: 'endpoint:http-route:POST /same' }),
    door('POST /same', open({ kind: 'write', target: 'db' }, 9), { id: 'endpoint:webhook:POST /same' }),
  ]));
  assert.equal(report.problemCount, 2);
  const receipts = reportItems(report).filter((it) => it.kind === 'problem').map((it) => it.receipt[0].line).sort();
  assert.deepEqual(receipts, [3, 9]);
  assert.equal(new Set(report.lookAtThis).size, 2);
});

test('#10 a webhook whose effect is paid is listed under the bill too, counted once', () => {
  const report = buildReport(atlas([door('POST /hooks/ai', open({ kind: 'paid', target: 'OpenAI' }), { endpointKind: 'webhook' })]));
  for (const id of ['webhooks', 'bill', 'strangers']) assert.equal(question(report, id).status, 'problem', id);
  assert.equal(report.problemCount, 1);
  assert.deepEqual(findItem(report, 'POST /hooks/ai').also, ['bill', 'strangers']);
});

// ---------------------------------------------------------------------------
// #13 — a payment needs evidence, not a name
// ---------------------------------------------------------------------------

test('#13 a newsletter sign-up table is not a till; a table with a payment noun and a payment column is', async (t) => {
  assert.equal(recordsPayments('newsletter_subscriptions', ['id', 'email']), false);
  assert.equal(recordsPayments('repayment_plans', ['id', 'amount']), false, 'not a word of the name');
  assert.equal(recordsPayments('ticket_purchases', ['id', 'title']), false, 'no payment column');
  assert.equal(recordsPayments('ticket_purchases', ['id', 'amount_cents']), true);
  assert.equal(recordsPayments('Subscriptions', ['id', 'stripe_subscription_id']), true);

  const root = fixture(t, {
    'supabase/migrations/001.sql': `CREATE TABLE public.newsletter_subscriptions (id uuid, email text);
ALTER TABLE public.newsletter_subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY signup ON public.newsletter_subscriptions FOR INSERT TO anon WITH CHECK (true);
CREATE TABLE public.payments (id uuid, user_id uuid, amount int, stripe_payment_intent text);
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY record ON public.payments FOR INSERT TO anon WITH CHECK (true);
`,
  });
  const { atlas: result } = await analyzeProject(root, { cache: 'off' });
  const report = buildReport(result);
  const signup = findItem(report, 'newsletter_subscriptions table');
  assert.equal(signup.kind, 'problem', 'the broad insert is still what it is');
  assert.doesNotMatch(signup.sentence, /payment/);
  assert.deepEqual(signup.also, ['other-users']);
  const payments = findItem(report, 'payments table');
  assert.match(payments.sentence, /That includes recording a payment that never happened\.$/);
  assert.deepEqual(payments.also, ['other-users', 'webhooks']);
});
