/**
 * @fileoverview Checks that recording intent is never reported as a fix and never hides a
 * cost: a paid door marked open on purpose stays visible under the bill question, and a
 * comparison says "marked intended" rather than "fixed" when no code changed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, buildReport, diffReports, reportItems } from '../dist/node/index.js';

const demo = fileURLToPath(new URL('../examples/demo-app/', import.meta.url));

function copyDemo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-intent-honesty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(demo, root, { recursive: true, filter: (src) => !src.includes(`${path.sep}.app-atlas`) });
  return root;
}

async function report(root) {
  const { atlas } = await analyzeProject(root, { allLanguages: false, cache: 'off' });
  return buildReport(atlas);
}

test('a paid door marked open on purpose stays under the bill, as couldn’t tell', async (t) => {
  const root = copyDemo(t);
  const before = await report(root);
  assert.ok(reportItems(before).some((item) => item.id === 'bill:POST /api/summarize' && item.kind === 'problem'));

  fs.writeFileSync(path.join(root, 'atlas.json'), JSON.stringify({ intended: { 'POST /api/summarize': 'free summaries for visitors' } }));
  const after = await report(root);
  const bill = after.questions.find((q) => q.id === 'bill');
  const item = bill.items.find((one) => one.title === 'POST /api/summarize');
  assert.ok(item, 'the paid door is still under the bill question');
  assert.equal(item.kind, 'couldnt-tell');
  assert.match(item.sentence, /open on purpose: free summaries for visitors/);
  assert.match(item.sentence, /Workers AI/);
  assert.notEqual(bill.status, 'fine');
  assert.doesNotMatch(bill.answer, /No paid service can be reached/);

  const diff = diffReports(before, after, 'before', null);
  assert.deepEqual(diff.markedIntended.map((one) => one.title), ['POST /api/summarize']);
  assert.equal(diff.fixed.length, 0);
  assert.equal(diff.lostEvidence.length, 0);
});

test('a write marked open on purpose is "marked intended", not "fixed"', async (t) => {
  const root = copyDemo(t);
  const before = await report(root);
  fs.writeFileSync(path.join(root, 'atlas.json'), JSON.stringify({ intended: { 'POST /api/announcements': 'a public guestbook' } }));
  const after = await report(root);
  const diff = diffReports(before, after, 'before', null);
  assert.deepEqual(diff.markedIntended.map((one) => one.title), ['POST /api/announcements']);
  assert.equal(diff.fixed.length, 0);
});
