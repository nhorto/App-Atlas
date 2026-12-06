/** @fileoverview Checks that the corpus measures route coverage and access claims independently. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRoute, scoreAtlas } from '../scripts/corpus.mjs';

const endpoint = (method, route, meta = {}) => ({
  id: `${method} ${route}`, kind: 'endpoint', name: `${method} ${route}`,
  meta: { endpointKind: 'http-route', method, route, ...meta },
});
const door = (method, route, truth) => ({ method, route, truth });
const score = (sheet, nodes, edges = []) => scoreAtlas({ id: 'fixture', complete: true, ...sheet }, { nodes, edges });

test('normalizes parameter spellings and trailing slashes while retaining literal case', () => {
  assert.equal(normalizeRoute('/Org/[user]/{item}/:file/'), '/Org/:/:/:');
  assert.equal(normalizeRoute('/docs/[[...slug]]/'), '/docs/*');
  assert.equal(normalizeRoute('*'), '/*');
  assert.notEqual(normalizeRoute('/docs/*'), normalizeRoute('/docs/:slug'));
});

test('claims exact matches first and scores unique missing prefixes as different paths', () => {
  const result = score({ doors: [
    door('GET', '/api/v2/items/:id', 'checked'),
    door('GET', '/items/:id', 'public-ok'),
  ] }, [
    endpoint('GET', '/items/{id}/', { open: { kind: 'declared-public' } }),
    endpoint('GET', '/v2/items/[id]', { access: { verdict: 'checked' } }),
  ]);
  assert.equal(result.counts.correct, 2);
  assert.equal(result.counts.differentPath, 1);
  assert.equal(result.counts.missed, 0);
  assert.equal(result.counts.extra, 0);
  assert.equal(result.doors[0].foundRoute, '/v2/items/[id]');
});

test('leaves ambiguous suffixes unmatched and suppresses extras for sampled sheets', () => {
  const result = score({ complete: false, doors: [
    door('GET', '/alpha/items', 'checked'), door('GET', '/beta/items', 'public-ok'),
  ] }, [endpoint('GET', '/items')]);
  assert.equal(result.counts.missed, 2);
  assert.equal(result.counts.extra, 0);
  assert.equal(result.counts.differentPath, 0);
});

test('scores both gates, explicit unknown, and old open classifications', () => {
  const labels = [
    door('GET', '/private', 'checked'), door('POST', '/write', 'open-problem'),
    door('GET', '/blind', 'checked'), door('GET', '/sign-in', 'public-ok'),
    door('POST', '/remove', 'open-problem'),
  ];
  const result = score({
    doors: labels,
    realProblems: [{ question: 1, door: labels[1] }, { question: 1, door: labels[4] }],
  }, [
    endpoint('GET', '/private', { open: { kind: 'identity-only' } }),
    endpoint('POST', '/write', { guards: [{ confidence: 'likely' }] }),
    endpoint('GET', '/blind', { access: { verdict: 'unknown' }, guards: [{ confidence: 'certain' }] }),
    endpoint('GET', '/sign-in', { open: { kind: 'auth-mount' } }),
    endpoint('POST', '/remove'),
    endpoint('GET', '/unexpected'),
  ]);
  assert.deepEqual(result.counts, {
    labelled: 5, correct: 2, falseRed: 1, falseGreen: 1, unknown: 1,
    other: 0, missed: 0, differentPath: 0, extra: 1,
  });
  assert.equal(result.unknownRate, 0.2);
  assert.equal(result.problems.found, 1);
});

test('scores named infrastructure and requires evidence for a table or service problem', () => {
  const labels = [door('POST', '/send', 'open-problem')];
  const result = score({
    doors: labels, stores: [{ kind: 'd1', name: 'DB', aliases: ['database'] }],
    env: ['API_KEY', 'OTHER_KEY'], inventoryComplete: { env: false },
    realProblems: [
      { question: 2, kind: 'table-rule', table: 'accounts' },
      { question: 2, kind: 'table-rule', table: 'profiles' },
      { question: 4, service: 'Resend', door: labels[0] },
    ],
  }, [
    endpoint('POST', '/send'),
    { id: 'store', kind: 'store', name: 'database', meta: { storeKind: 'sql', client: 'Cloudflare D1' } },
    { id: 'resend', kind: 'service', name: 'Resend' },
    { kind: 'type', name: 'accounts', meta: { typeKind: 'table', rls: { enabled: false } } },
    { kind: 'type', name: 'profiles', meta: { typeKind: 'table', rls: { enabled: true } } },
    { kind: 'endpoint', meta: { endpointKind: 'env', vars: [{ name: 'API_KEY' }, { name: 'OTHERKEY' }] } },
  ], [
    { fromId: 'POST /send', toId: 'handler', kind: 'exposed-by' },
    { fromId: 'handler', toId: 'resend', kind: 'writes-to' },
  ]);
  assert.equal(result.stores.found, 1);
  assert.equal(result.env.found, 1);
  assert.deepEqual(result.env.missed, ['OTHER_KEY']);
  assert.deepEqual(result.env.extra, []);
  assert.equal(result.problems.found, 2);
});

test('scores policy, payment, and credential findings only at their recorded locations', () => {
  const where = 'migrations/01.sql:4';
  const policy = (line) => ({ path: 'migrations/01.sql', line });
  const result = scoreAtlas({
    id: 'fixture', doors: [], realProblems: [
      { question: 5, kind: 'table-rule', where },
      { question: 2, kind: 'table-rule', where: 'migrations/01.sql:8' },
      { question: 2, kind: 'privilege-escalation', where: 'migrations/01.sql:12' },
      { question: 3, kind: 'secret-in-source', where: 'backend.ts:17' },
      { question: 3, kind: 'secret-in-source', where: 'backend.ts:18' },
    ],
  }, {
    meta: { secretFindings: [{ name: 'credential', kind: 'source-literal', path: 'backend.ts', line: 17 }] },
    nodes: [{
      kind: 'type', name: 'people', meta: { typeKind: 'table',
        tableRules: {
          insert: { kind: 'public-write', receipt: [policy(4)] },
          delete: { kind: 'owner-only', receipt: [policy(8)] },
        },
        writableEntitlements: [{ column: 'plan', receipt: [policy(12)] }],
      },
    }],
    edges: [],
  });
  assert.deepEqual(result.problems.details.map((problem) => problem.found), [true, false, true, true, false]);
});

test('scores what the report shows: under the sheet question, on its door or table, never on a fine one', () => {
  const where = 'supabase/migrations/01.sql:4';
  const sheet = {
    id: 'fixture', complete: true,
    doors: [door('POST', '/notes', 'open-problem'), door('POST', '/private', 'checked')],
    tables: [{ name: 'profiles', truth: 'owner-only' }],
    realProblems: [
      { question: 1, kind: 'door-access', door: door('POST', '/notes') },
      { question: 2, kind: 'table-rule', table: 'tasks' },
      { question: 2, kind: 'table-rule', where },
    ],
  };
  const atlas = {
    nodes: [
      endpoint('POST', '/notes', { access: { verdict: 'open' } }),
      endpoint('POST', '/private', { access: { verdict: 'checked' } }),
      { id: 'type:tasks', kind: 'type', name: 'app.tasks', meta: { typeKind: 'table', tableRules: {} } },
      { id: 'type:profiles', kind: 'type', name: 'profiles', meta: { typeKind: 'table' } },
    ],
    edges: [],
  };
  const item = (id, question, nodeId, receipt = [], also) => ({ id, question, kind: 'problem', nodeId, receipt, ...(also ? { also } : {}) });
  const report = {
    items: [
      // Under question 2 mainly, and also under 1: on the report for a question-1 sheet entry.
      item('other-users:POST /notes', 'other-users', 'POST /notes', [{ path: 'a.ts', line: 1 }], ['strangers']),
      item('other-users:table app.tasks', 'other-users', 'type:tasks', [{ path: 'b.sql', line: 2 }]),
      // A problem pointing at a door the sheet says is checked, and a table it says is owner-only.
      item('strangers:POST /private', 'strangers', 'POST /private'),
      item('strangers:table profiles', 'strangers', 'type:profiles', [{ path: 'supabase/migrations/01.sql', line: 4 }]),
    ],
    lookAtThis: ['strangers:POST /private'],
  };
  const result = scoreAtlas(sheet, atlas, report);
  assert.deepEqual(result.problems.details.map((p) => p.onReport), [true, true, false]);
  assert.equal(result.report.found, 2);
  // The receipt matches the third problem's line, but it is under question 1, not 2: not counted.
  assert.deepEqual(result.report.falseRed.map((red) => red.id), ['strangers:POST /private', 'strangers:table profiles']);
  assert.deepEqual(result.report.lookWithoutReceipt, ['strangers:POST /private']);
  // Without a report, the raw measure is unchanged and nothing report-side is claimed.
  assert.equal(scoreAtlas(sheet, atlas).report, null);
});
