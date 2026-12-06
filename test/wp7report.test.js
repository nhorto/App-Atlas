/**
 * @fileoverview The Report builder on hand-made atlases, one shape per test (Week 3, WP7).
 *
 * `buildReport` restates verdicts; these tests pin how it restates them, from the reader's
 * chair: the right question for each item (read from the door's structured effect, never
 * its sentence), a problem answering two questions listed under both but counted once,
 * table rules said once per audience with readable names, couldn't-tells that are never
 * problems, nothing rounded up to "fine" when the door questions can't be answered, and
 * no secret value anywhere. Every atlas here is synthetic.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildReport, buildWorkspaceReport, diffReports, findItem, numberedItems, reportItems,
  renderReport, renderWorkspaceReport,
} from '../dist/node/index.js';
import { redactSecrets } from '../dist/node/model/report.js';

const site = (path, line, snippet) => ({ path, line, nodeId: null, ...(snippet ? { snippet } : {}) });

function atlas(nodes, meta = {}) {
  return {
    meta: {
      name: 'demo', root: '/demo', generatedAt: '2026-12-05T00:00:00.000Z', toolVersion: '0.0.0',
      stats: { accessGate: { readable: true, reason: null }, access: null }, warnings: [], ...meta,
    },
    nodes,
    edges: [],
  };
}

function door(name, access, extra = {}) {
  const [method, route] = name.split(' ');
  return {
    id: `endpoint:${name}`, kind: 'endpoint', name, zone: 'server', path: 'src/app.ts', startLine: 1,
    meta: { method, route, framework: 'Hono', endpointKind: 'http-route', guards: [], sites: [site('src/app.ts', 1)], access, ...extra },
  };
}

const open = (effect, reason = 'anyone can send it and it will do something') => ({
  verdict: 'open', reason, source: 'code', receipt: [site('src/app.ts', 1, "app.post('/x', …)"), site('src/app.ts', 2)], effect,
});
const unknown = (reason, extra = {}) => ({ verdict: 'unknown', reason, source: 'code', receipt: [site('src/app.ts', 1)], ...extra });

function table(name, rules, extra = {}) {
  const rule = (kind) => ({ kind, reason: kind, receipt: [site('supabase/migrations/001.sql', 10)] });
  return {
    id: `type:${name}`, kind: 'type', name, zone: 'data', path: 'supabase/migrations/001.sql', startLine: 1,
    meta: {
      typeKind: 'table', fields: [{ name: 'id' }, { name: 'title' }],
      tableRules: Object.fromEntries(Object.entries(rules).map(([op, kind]) => [op, rule(kind)])),
      ...extra,
    },
  };
}
const allOps = (kind) => ({ select: kind, insert: kind, update: kind, delete: kind });

const question = (report, id) => report.questions.find((q) => q.id === id);
const titles = (report, id, kind = 'problem') => question(report, id).items.filter((it) => it.kind === kind).map((it) => it.title);

// ---------------------------------------------------------------------------
// The right question, from the structured effect
// ---------------------------------------------------------------------------

test('a door per question shape lands under its question', () => {
  const report = buildReport(atlas([
    door('POST /api/notes', open({ kind: 'write', target: 'the database' })),
    door('GET /api/people/:id', open({ kind: 'read', target: 'people', anyUserId: true })),
    door('POST /api/ask', open({ kind: 'paid', target: 'OpenAI' })),
    door('POST /api/hooks/pay', open({ kind: 'write', target: 'orders' }), { endpointKind: 'webhook' }),
  ]));
  assert.deepEqual(titles(report, 'other-users'), ['GET /api/people/:id']);
  assert.deepEqual(titles(report, 'bill'), ['POST /api/ask']);
  assert.deepEqual(titles(report, 'webhooks'), ['POST /api/hooks/pay']);
  // Every open door is a place a stranger gets in, whichever question it is mainly about.
  assert.equal(titles(report, 'strangers').length, 4);
  assert.equal(report.problemCount, 4, 'one problem each, however many questions list it');
  assert.equal(new Set(report.lookAtThis).size, 4);
  assert.match(question(report, 'strangers').answer, /4 places a stranger can get in \(3 are also under questions 2, 4 and 5\)/);
});

test('the question comes from the effect, never from the wording of the sentence', () => {
  // A sentence that mentions a paid service by name, on a door whose effect is a plain write.
  const report = buildReport(atlas([
    door('POST /api/log', open({ kind: 'write', target: 'logs' }, 'anyone can send it and it will call OpenAI for any user id they choose')),
  ]));
  assert.deepEqual(titles(report, 'strangers'), ['POST /api/log']);
  assert.equal(question(report, 'bill').status, 'not-applicable');
  assert.equal(question(report, 'other-users').status, 'fine');
});

test("a couldn't-tell is never a problem, and an agent is told what to read", () => {
  const report = buildReport(atlas([
    door('GET /api/menu', unknown("anyone can send GET /api/menu and it will read dishes — couldn't tell whether that is public", { effect: { kind: 'read', target: 'dishes' } })),
    door('POST /api/team', unknown("calls requireTeam first, and App Atlas couldn't follow it", { unreadCheck: 'auth.requireTeam' })),
    door('POST /api/try', unknown('anyone can make it call OpenAI, but only 3 times a day', { effect: { kind: 'paid', target: 'OpenAI' } })),
  ]));
  assert.equal(report.problemCount, 0);
  assert.equal(report.couldntTellCount, 3);
  assert.equal(question(report, 'strangers').status, 'couldnt-tell');
  assert.deepEqual(titles(report, 'bill', 'couldnt-tell'), ['POST /api/try']);
  const team = findItem(report, 'POST /api/team');
  assert.deepEqual(team.intent, { key: 'guards', value: 'requireTeam' });
  assert.match(team.fixPrompt, /Read auth\.requireTeam/);
  assert.match(team.fixPrompt, /intend --guard requireTeam/);
  assert.deepEqual(findItem(report, 'GET /api/menu').intent, { key: 'intended', value: 'GET /api/menu', reason: 'open on purpose: <say why>' });
  assert.equal(report.headline, 'No problems found · 3 things App Atlas couldn’t tell');
});

test('checked and open-on-purpose doors say nothing; repeats of other lines are left out', () => {
  const report = buildReport(atlas([
    door('POST /api/private', { verdict: 'checked', reason: 'requireUser turns strangers away', source: 'code', receipt: [], check: 'requireUser' }),
    door('GET /health', { verdict: 'intended-open', reason: 'a health check', source: 'convention', receipt: [] }),
    // Supabase's per-table address says what the table's rules say, once, per table.
    door('POST /rest/v1/tasks', open({ kind: 'write', target: 'tasks' }), { framework: 'Supabase PostgREST' }),
    // A Worker's catch-all entry, when the routes behind it were read.
    door('ANY /*', unknown("nothing found turns a stranger away, but App Atlas doesn't read Cloudflare Workers routing"), { framework: 'Cloudflare Workers' }),
    door('GET /api/items', unknown('reads who is signed in but turns nobody away')),
  ]));
  assert.deepEqual(reportItems(report).filter((it) => it.kind !== 'info').map((it) => it.title), ['GET /api/items']);
  assert.match(question(report, 'strangers').answer, /couldn’t tell about 1 thing/);
});

test('doors are titled the way their owner knows them', () => {
  const report = buildReport(atlas([
    door('ANY /functions/v1/answer', open({ kind: 'paid', target: 'OpenAI' }), { framework: 'Supabase Edge Function' }),
    door('PAGE /pricing', unknown('the page reads who is signed in')),
    door('PAGE /', unknown('the page reads who is signed in')),
    { ...door('ACTION x', unknown('nothing found turns a stranger away'), { endpointKind: 'server-action', route: null }), name: 'updateEmail()' },
  ]));
  const names = reportItems(report).filter((it) => it.kind !== 'info').map((it) => it.title).sort();
  assert.deepEqual(names, ['/pricing page', 'answer function', 'home page (/)', 'updateEmail (server action)']);
  // An entry for atlas.json names the address, not the title.
  assert.deepEqual(findItem(report, 'answer function').intent.value, '/functions/v1/answer');
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

test('a table any signed-in user can change is question 2, said once per audience', () => {
  const report = buildReport(atlas([table('app.tasks', allOps('signed-in-all-rows'))]));
  const item = findItem(report, 'tasks table');
  assert.equal(item.question, 'other-users');
  assert.equal(item.also, undefined);
  assert.equal(item.sentence, 'Any signed-in user can read, change and delete every row in tasks, and add rows.');
  assert.ok(!/app\.tasks/.test(item.title), 'the schema is plumbing');
  assert.deepEqual(item.intent, { key: 'tables', value: 'app.tasks', read: 'signed-in', reason: 'shared on purpose: <say why>' });
});

test('a table anyone can write to is question 1 and 2; payment records are question 5 too', () => {
  const report = buildReport(atlas([
    table('notes', { select: 'owner-only', insert: 'public-write', update: 'owner-only', delete: 'owner-only' }),
    // A payment needs a payment noun in the name *and* a column that holds a payment fact.
    table('ticket_purchases', { select: 'owner-only', insert: 'public-write', update: 'service-only', delete: 'service-only' },
      { fields: [{ name: 'id' }, { name: 'amount_cents' }] }),
  ]));
  assert.deepEqual(findItem(report, 'notes table').also, ['other-users']);
  const purchases = findItem(report, 'ticket_purchases table');
  assert.deepEqual(purchases.also, ['other-users', 'webhooks']);
  assert.match(purchases.sentence, /^Anyone who opens your app can add rows to ticket_purchases\. That includes recording a payment that never happened\.$/);
  assert.equal(question(report, 'webhooks').status, 'problem');
});

test('a table anyone can read is a couldn’t-tell that names its columns; shared on purpose says nothing', () => {
  const read = buildReport(atlas([table('dishes', { select: 'public-read', insert: 'service-only', update: 'service-only', delete: 'service-only' })]));
  const item = findItem(read, 'dishes table');
  assert.equal(item.kind, 'couldnt-tell');
  assert.match(item.sentence, /^Anyone who opens your app can read every row in dishes\. It holds id, title\. Couldn't tell/);
  const shared = buildReport(atlas([table('dishes', { select: 'public-read', insert: 'service-only', update: 'service-only', delete: 'service-only' },
    { sharedOnPurpose: { reason: 'the menu is public', file: 'atlas.json' } })]));
  assert.equal(reportItems(shared).filter((it) => it.kind !== 'info').length, 0);
});

test('a view past a table’s row rules is a problem with the view as its receipt', () => {
  const report = buildReport(atlas([table('readings', allOps('owner-only'), {
    exposedByViews: [{ view: 'readings_summary', audience: 'anon', receipt: [site('supabase/migrations/002.sql', 4, 'CREATE VIEW public.readings_summary')] }],
  })]));
  const item = findItem(report, 'readings_summary view');
  assert.equal(item.question, 'strangers');
  assert.match(item.sentence, /security_invoker/);
  assert.deepEqual(item.receipt, [{ path: 'supabase/migrations/002.sql', line: 4, code: 'CREATE VIEW public.readings_summary' }]);
  assert.match(item.fixPrompt, /security_invoker = true/);
});

// ---------------------------------------------------------------------------
// Secrets, where data goes, the gate
// ---------------------------------------------------------------------------

test('a key named in browser code and written on the same line is one problem; values never appear', () => {
  const report = buildReport(atlas([], {
    secretFindings: [
      { name: 'VITE_PAY_SECRET', kind: 'browser-secret-reference', path: 'src/pay.ts', line: 7 },
      { name: 'Signing secret literal', kind: 'source-literal', path: 'src/pay.ts', line: 7 },
      { name: 'jwtSecret literal', kind: 'source-literal', path: 'functions/register/index.ts', line: 3 },
    ],
  }));
  const items = titles(report, 'secrets');
  assert.deepEqual(items, ['Secret written into register/index.ts', 'VITE_PAY_SECRET']);
  assert.match(findItem(report, 'VITE_PAY_SECRET').sentence, /is written into src\/pay\.ts, which ships to the browser/);
  assert.match(findItem(report, 'Secret written into register/index.ts').sentence, /^A secret \(jwtSecret\) is written into/);
  const exampleKey = ['sk', 'live1234567890abcdefXYZ'].join('-');
  assert.equal(redactSecrets(`const key = "${exampleKey}"`), 'const key = "•••"');
  assert.equal(redactSecrets('headers: { Authorization: process.env.OPENAI_API_KEY }'), 'headers: { Authorization: process.env.OPENAI_API_KEY }');
  assert.equal(redactSecrets("import x from './components/a-really-long-kebab-case-file-name'"), "import x from './components/a-really-long-kebab-case-file-name'");
});

test('question 6 is where data goes — not the visitor’s own browser storage', () => {
  const report = buildReport(atlas([
    { id: 'store:local', kind: 'store', name: 'Browser storage', meta: { client: 'localStorage', storeKind: 'kv', tables: [], sites: [] } },
    { id: 'store:pg', kind: 'store', name: 'Postgres', meta: { client: 'pg', storeKind: 'sql', tables: ['public.notes'], sites: [] } },
    { id: 'service:x', kind: 'service', name: 'Mailer', meta: { category: 'email', external: true, sites: [] } },
    { id: 'service:y', kind: 'service', name: 'api.example.com', meta: { category: 'other', external: true, sites: [] } },
  ]));
  const goes = question(report, 'data-goes');
  assert.deepEqual(goes.items.map((it) => it.sentence).sort(), [
    'Your app keeps data in Postgres: notes.', 'Your app sends data to Mailer (email).', 'Your app sends data to api.example.com.',
  ]);
});

test('when the door questions can’t be answered, nothing is rounded up to fine', () => {
  const report = buildReport(atlas([door('GET /x', unknown('I found Hono and no routes'))], {
    stats: { accessGate: { readable: false, reason: "I found Hono and no routes in 40 files, so I can't read how this app registers routes yet" } },
  }));
  assert.equal(report.headline, 'No problems found in what App Atlas could read · 1 thing App Atlas couldn’t tell · the door questions are not answered');
  for (const id of ['strangers', 'other-users', 'bill', 'webhooks']) assert.equal(question(report, id).status, 'no-verdict');
  // The reason is said once, not under every question.
  assert.ok(!report.questions.some((q) => q.answer.includes('40 files')));
});

// ---------------------------------------------------------------------------
// Numbers, diffs, monorepos, rendering
// ---------------------------------------------------------------------------

test('numbers run look-at-this first, then the other problems, then couldn’t-tells', () => {
  const doors = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => door(`POST /api/${x}`, open({ kind: 'write', target: 'db' })));
  const report = buildReport(atlas([...doors, door('GET /api/z', unknown('read'))]));
  assert.equal(report.lookAtThis.length, 5);
  const numbered = numberedItems(report);
  assert.deepEqual(numbered.slice(0, 5).map((it) => it.id), report.lookAtThis);
  assert.equal(numbered[5].kind, 'problem');
  assert.equal(numbered[6].title, 'GET /api/z');
  assert.equal(findItem(report, '7').title, 'GET /api/z');
  assert.equal(findItem(report, '8'), null);
});

test('diffReports compares door by door: new, fixed, and couldn’t-tells that came or went', () => {
  const before = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' })), door('GET /b', unknown('read'))]));
  const after = buildReport(atlas([door('POST /c', open({ kind: 'write', target: 'db' })), door('GET /d', unknown('read'))]));
  const diff = diffReports(before, after, 'HEAD~1', 'abc');
  assert.deepEqual(diff.newProblems.map((it) => it.title), ['POST /c']);
  assert.deepEqual(diff.fixed.map((it) => it.title), ['POST /a']);
  assert.deepEqual(diff.newCouldntTell.map((it) => it.title), ['GET /d']);
  assert.deepEqual(diff.clearedCouldntTell.map((it) => it.title), ['GET /b']);
  // A door that started calling a paid API is the same door, and a new problem: it can now
  // run up the bill (FIX-B, review #11).
  const moved = buildReport(atlas([door('POST /a', open({ kind: 'paid', target: 'OpenAI' })), door('GET /b', unknown('read'))]));
  assert.deepEqual(diffReports(before, moved, 'x', null).newProblems.map((it) => it.title), ['POST /a']);
  // Reworded, same effect: nothing new.
  const reworded = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' }, 'a different sentence')), door('GET /b', unknown('read'))]));
  assert.equal(diffReports(before, reworded, 'x', null).newProblems.length, 0);
});

test('a monorepo report adds the apps up under one headline', () => {
  const api = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' }))]));
  const web = buildReport(atlas([]));
  const ws = buildWorkspaceReport('repo', '/repo', [
    { id: 'api', name: 'api', dir: 'apps/api', report: api },
    { id: 'web', name: 'web', dir: 'apps/web', report: web },
    { id: 'docs', name: 'docs', dir: 'apps/docs', report: null, reason: 'did not parse' },
  ]);
  assert.equal(ws.headline, '1 problem to look at in 1 of 3 apps · 1 app could not be read');
  const text = renderWorkspaceReport(ws, { color: false });
  assert.match(text, /━━ api {2}apps\/api/);
  assert.match(text, /Could not be read: did not parse/);
});

test('colour only when asked for, and only for state', () => {
  const report = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' }))]));
  assert.ok(!/\u001b\[/.test(renderReport(report, { color: false })));
  const coloured = renderReport(report, { color: true });
  assert.match(coloured, /\u001b\[31m/, 'red marks the problem');
  assert.ok(!/\u001b\[3[4-6]m/.test(coloured), 'no blue, magenta or cyan: colour means state');
});
