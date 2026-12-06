/**
 * @fileoverview "This answer is wrong": the drafted issue carries what App Atlas said and
 * none of the owner's code, the CLI shows it before linking to it, and an unknown item is
 * an error rather than an empty draft.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { wrongAnswerIssue } from '../dist/node/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'dist', 'node', 'cli.js');
const FIXTURE = path.join(here, 'fixtures', 'wp7check');

const item = {
  kind: 'problem',
  title: 'POST /api/notes',
  sentence: 'Anyone can send POST /api/notes and it will write to the database.',
  receipt: [{ path: 'src/index.ts', line: 16, code: 'const SECRET_CODE_LINE = db.note.create(body);' }],
};

test('the issue says what App Atlas said, and no code', () => {
  const issue = wrongAnswerIssue(item, { toolVersion: '9.9.9', question: 'Can strangers get in where they shouldn’t?' });
  assert.match(issue.title, /POST \/api\/notes/);
  assert.match(issue.title, /a problem/);
  assert.match(issue.body, /Can strangers get in/);
  assert.match(issue.body, /Anyone can send POST \/api\/notes/);
  assert.match(issue.body, /v9\.9\.9/);
  assert.doesNotMatch(issue.body, /SECRET_CODE_LINE/);
  assert.doesNotMatch(issue.url, /SECRET_CODE_LINE/);

  const url = new URL(issue.url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://github.com/nhorto/App-Atlas/issues/new');
  assert.equal(url.searchParams.get('title'), issue.title);
  assert.equal(url.searchParams.get('body'), issue.body);
});

test('a couldn’t-tell is reported as couldn’t tell, never as a problem', () => {
  const issue = wrongAnswerIssue({ ...item, kind: 'couldnt-tell' }, { toolVersion: '1', question: 'q' });
  assert.match(issue.title, /couldn’t tell/);
  assert.doesNotMatch(issue.title, /problem/);
});

test('check --wrong shows the draft before the link, and says nothing was sent', () => {
  const run = spawnSync(process.execPath, [CLI, 'check', FIXTURE, '--wrong', '1'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^This is what the issue would say\. Nothing has been sent\./);
  const link = run.stdout.indexOf('https://github.com/nhorto/App-Atlas/issues/new?');
  assert.ok(link > run.stdout.indexOf('What App Atlas said'), 'the text comes before the link');
});

test('check --wrong with an unknown item exits 2', () => {
  const run = spawnSync(process.execPath, [CLI, 'check', FIXTURE, '--wrong', '99'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /No item "99"/);
});

test('anything key-shaped is masked before it leaves the machine', () => {
  const secretPath = 'POST /api/hooks/Xk29fQ7vLmN3pR8sT4wZ';
  const issue = wrongAnswerIssue({ kind: 'problem', title: secretPath, sentence: `Anyone can send ${secretPath} and it will write to the database.` },
    { toolVersion: '1', question: 'q' });
  assert.doesNotMatch(issue.title + issue.body + issue.url, /Xk29fQ7vLmN3pR8sT4wZ/);
  assert.match(issue.title, /\/api\/hooks\//, 'the readable part of the door stays');
});

test('a very long sentence is shortened so the link still opens on GitHub', () => {
  const sentence = 'Anyone can read this table. '.repeat(600);
  const issue = wrongAnswerIssue({ kind: 'couldnt-tell', title: 'notes table', sentence }, { toolVersion: '1', question: 'q' });
  assert.ok(issue.url.length <= 6000, `url is ${issue.url.length} characters`);
  assert.match(issue.body, /\(shortened\)/);
});

test('check --wrong q2 drafts an issue about a whole question, for a missed problem', () => {
  const demo = path.join(here, '..', 'examples', 'demo-app');
  const run = spawnSync(process.execPath, [CLI, 'check', demo, '--wrong', 'q2'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Wrong answer to question 2 \(App Atlas said: no issue found\)/);
  assert.match(run.stdout, /Can one user see or change another user’s data\?/);
});
