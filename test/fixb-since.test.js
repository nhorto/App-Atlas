/**
 * @fileoverview `check --since` compares what was proven, door by door (Week 3, FIX-B,
 * review #11): a door that was already open and starts spending money is a new problem,
 * and a door that went from open to couldn't tell is "no longer proven" — never "fixed".
 * Every name here is made up.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReport, diffReports } from '../dist/node/index.js';
import { renderDiff } from '../dist/node/check/render.js';
import { tripped } from '../dist/node/check/command.js';

const site = (path, line, snippet) => ({ path, line, nodeId: null, ...(snippet ? { snippet } : {}) });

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
// #11 — --since compares what was proven, door by door
// ---------------------------------------------------------------------------

test('#11 an open door that starts spending money is a new problem; open to couldn’t tell is lost evidence, not a fix', () => {
  const before = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' })), door('POST /b', open({ kind: 'write', target: 'db' }))]));
  const after = buildReport(atlas([door('POST /a', open({ kind: 'paid', target: 'OpenAI' })), door('POST /b', unknown())]));
  const diff = diffReports(before, after, 'HEAD~1', null);
  assert.deepEqual(diff.newProblems.map((it) => it.title), ['POST /a']);
  assert.deepEqual(diff.fixed, []);
  assert.deepEqual(diff.lostEvidence.map((it) => it.title), ['POST /b']);
  assert.deepEqual(diff.newCouldntTell, []);
  const text = renderDiff(diff, { color: false, width: 200 }).join('\n');
  assert.match(text, /No longer proven — a problem before, couldn’t tell now \(not a fix\) \(1\)/);
  assert.doesNotMatch(text, /Fixed/);
  // An agent asking "did I make anything worse?" is told yes.
  assert.equal(tripped({ ...after, since: diff }, 'problems', true), true);
  const onlyLost = diffReports(before, buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' })), door('POST /b', unknown())])), 'x', null);
  assert.equal(tripped({ ...after, since: onlyLost }, 'couldnt-tell', true), true);
});

test('#11 the same door, reworded or moved question without a new effect, is unchanged; a door that became a problem is new', () => {
  const before = buildReport(atlas([door('POST /a', open({ kind: 'write', target: 'db' })), door('GET /b', unknown())]));
  const reworded = buildReport(atlas([
    door('POST /a', { ...open({ kind: 'write', target: 'notes' }), reason: 'anyone can send it and it writes notes' }),
    door('GET /b', open({ kind: 'write', target: 'db' })),
  ]));
  const diff = diffReports(before, reworded, 'x', null);
  assert.deepEqual(diff.newProblems.map((it) => it.title), ['GET /b']);
  assert.deepEqual(diff.clearedCouldntTell, [], 'it got worse, not cleared');
});
