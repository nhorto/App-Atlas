/** @fileoverview Checks that the launch report for the README demo matches what its code does. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, buildReport, reportItems } from '../dist/node/index.js';

const root = fileURLToPath(new URL('../examples/demo-app/', import.meta.url));
const { atlas } = await analyzeProject(root, { allLanguages: false, cache: 'off' });
const report = buildReport(atlas);

test('the demo reports the unchecked database write and paid call with receipts', () => {
  // An item can sit under more than one question (an open paid door is also question 1), so count it once.
  const problems = reportItems(report).filter(({ kind }) => kind === 'problem');
  const expected = ['bill:POST /api/summarize', 'strangers:POST /api/announcements'];
  assert.deepEqual([...report.lookAtThis].sort(), expected);
  assert.deepEqual(problems.map(({ id }) => id).sort(), expected);

  const source = fs.readFileSync(new URL('../examples/demo-app/src/worker.ts', import.meta.url), 'utf8').split('\n');
  for (const [id, call] of [['strangers:POST /api/announcements', 'DB.prepare'], ['bill:POST /api/summarize', 'AI.run']]) {
    const item = problems.find((problem) => problem.id === id);
    const receipt = item.receipt.find(({ code }) => code?.includes(call));
    assert.equal(receipt?.path, 'src/worker.ts', id);
    assert.ok(source[receipt.line - 1].includes(receipt.code), id);
    assert.ok(item.fixPrompt);
  }
});

test('the demo also shows two checks and a public health page', () => {
  const verdicts = new Map(atlas.nodes.flatMap((node) => node.kind === 'endpoint' && node.meta.access
    ? [[node.name, node.meta.access.verdict]]
    : []));
  assert.equal(verdicts.get('GET /api/staff/drafts'), 'checked');
  assert.equal(verdicts.get('POST /api/staff/drafts'), 'checked');
  assert.equal(verdicts.get('GET /health'), 'intended-open');
});
