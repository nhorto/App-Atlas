/**
 * @fileoverview `app-atlas check` and `app-atlas intend` end to end, on a synthetic app
 * copied to a temporary folder (Week 3, WP7).
 *
 * What is protected, from the user's chair:
 *
 *   - the report leads with the headline, then at most five numbered problems with their
 *     receipts, then the six questions; plain text when the output is not a terminal;
 *   - each question shape lands under its question, and the near misses (a read of
 *     something that may be public, a write behind a real check) are never problems;
 *   - exit codes say what CI and agents need: 1 on problems by default, 0 with
 *     `--fail-on never`, 2 when App Atlas could not answer;
 *   - `--json` is the Report, `--prompt <n>` is one paste-ready prompt;
 *   - `--since <ref>` says what is new and what is fixed by item id;
 *   - `intend` writes atlas.json, checks again and says what changed;
 *   - a monorepo root gets one report per app under one headline;
 *   - `check` is the first command in `--help`.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'dist', 'node', 'cli.js');
const FIXTURE = path.join(here, 'fixtures', 'wp7check');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'app-atlas-wp7-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

/** A fresh copy of the fixture, so nothing is written into the repository. */
function copy(name) {
  const dir = path.join(scratch, name);
  fs.cpSync(FIXTURE, dir, { recursive: true });
  return dir;
}

/** Runs the CLI; returns stdout, stderr and the exit code. Never a terminal, so never colour. */
function run(args, cwd = scratch) {
  const out = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  return { stdout: out.stdout, stderr: out.stderr, code: out.status };
}

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const app = copy('app');
const first = run(['check', app]);
const json = JSON.parse(run(['check', app, '--json']).stdout);
const items = new Map(json.questions.flatMap((q) => q.items).map((item) => [item.title, item]));

// ---------------------------------------------------------------------------
// The report in the terminal
// ---------------------------------------------------------------------------

test('the headline comes first, then look at this, then the six questions', () => {
  const text = first.stdout;
  assert.match(text, /^App Atlas check · wp7check-fixture/);
  const headline = text.indexOf('3 problems to look at');
  const look = text.indexOf('Look at this');
  const six = text.indexOf('The six questions');
  assert.ok(headline > 0 && headline < look && look < six, text);
  // Every numbered problem carries its receipt and how to get its prompt.
  assert.match(text, /src\/index\.ts:18 {2}db\.note\.create/);
  assert.match(text, /Fix prompt: npx @app-atlas\/cli check --prompt 1/);
});

test('plain text when the output is not a terminal, and about one screen', () => {
  assert.ok(!/\u001b\[/.test(first.stdout), 'no colour codes in piped output');
  assert.ok(first.stdout.split('\n').length < 50, `${first.stdout.split('\n').length} lines`);
});

test('each question shape lands under its question', () => {
  const byQuestion = Object.fromEntries(json.questions.map((q) => [q.id, q]));
  assert.equal(items.get('POST /api/notes').question, 'strangers');
  assert.equal(items.get('GET /api/people/:userId/notes').question, 'other-users');
  assert.deepEqual(items.get('GET /api/people/:userId/notes').also, ['strangers']);
  assert.equal(items.get('POST /api/ask').question, 'bill');
  assert.deepEqual(items.get('POST /api/ask').also, ['strangers']);
  // An open door filed elsewhere is still a place a stranger gets in.
  assert.equal(byQuestion.strangers.items.filter((it) => it.kind === 'problem').length, 3);
  assert.equal(byQuestion.bill.status, 'problem');
  assert.equal(byQuestion.webhooks.status, 'not-applicable');
  assert.equal(byQuestion['data-goes'].status, 'info');
});

test('the near misses are never problems', () => {
  // A read of what may be a public menu: couldn't tell.
  assert.equal(items.get('GET /api/menu').kind, 'couldnt-tell');
  // A write behind requireUser: checked, so not on the report at all.
  assert.equal(items.get('POST /api/notes/private'), undefined);
  assert.equal(json.problemCount, 3);
  assert.equal(json.couldntTellCount, 1);
});

test('the JSON is the Report, with its stable shape', () => {
  for (const key of ['format', 'app', 'headline', 'gate', 'doors', 'questions', 'lookAtThis', 'problemCount', 'couldntTellCount', 'intentWarnings']) {
    assert.ok(key in json, `missing ${key}`);
  }
  assert.deepEqual(json.questions.map((q) => q.id), ['strangers', 'other-users', 'secrets', 'bill', 'webhooks', 'data-goes']);
  assert.ok(json.lookAtThis.length <= 5);
  for (const id of json.lookAtThis) {
    const item = json.questions.flatMap((q) => q.items).find((it) => it.id === id);
    assert.ok(item.receipt.length > 0, `${id} has no receipt`);
    assert.ok(item.receipt.every((r) => r.code), `${id}: every receipt line carries its code`);
  }
});

// ---------------------------------------------------------------------------
// Exit codes, prompts
// ---------------------------------------------------------------------------

test('exit codes: 1 on problems, 0 with --fail-on never, 2 when it cannot answer', () => {
  assert.equal(first.code, 1);
  assert.equal(run(['check', app, '--fail-on', 'never']).code, 0);
  assert.equal(run(['check', app, '--fail-on', 'sometimes']).code, 2);
  assert.equal(run(['check', app, '--prompt', '99']).code, 2);
});

test('--prompt prints one fix prompt, ready to paste, by number or id', () => {
  const byNumber = run(['check', app, '--prompt', '1']);
  assert.equal(byNumber.code, 0);
  assert.match(byNumber.stdout, /^App Atlas found a problem at GET \/api\/people\/:userId\/notes/);
  assert.match(byNumber.stdout, /signed-in caller’s own id/);
  assert.match(byNumber.stdout, /npx @app-atlas\/cli check/);
  const byId = run(['check', app, '--prompt', 'bill:POST /api/ask']);
  assert.match(byId.stdout, /require a signed-in caller before it calls the paid service/);
});

test('--all lists the couldn’t-tells; without it they are a count', () => {
  assert.ok(!/GET \/api\/menu/.test(first.stdout));
  assert.match(first.stdout, /1 couldn’t-tell folded away/);
  const all = run(['check', app, '--all']).stdout;
  assert.match(all, /\? 4\. GET \/api\/menu/);
});

test('check is the first command in --help', () => {
  const help = run(['--help']).stdout;
  const commands = help.slice(help.indexOf('Commands:'));
  assert.match(commands, /^Commands:\s+check\b/);
});

// ---------------------------------------------------------------------------
// --since: what did my agent just change
// ---------------------------------------------------------------------------

test('--since says what is new and what is fixed, by item id', () => {
  const dir = copy('since');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  const index = path.join(dir, 'src', 'index.ts');
  // A Windows checkout with core.autocrlf (the CI runners) has CRLF fixtures; the edits
  // below look for LF line ends, so read the file the same way on every machine.
  let source = fs.readFileSync(index, 'utf8').replace(/\r\n/g, '\n');
  // The "agent" closes the open write and opens a new one.
  source = source.replace("app.post('/api/notes', async (c) => {\n", "app.post('/api/notes', async (c) => {\n  await requireUser(c);\n");
  source = source.replace('export default app;', "app.delete('/api/notes/:id', async (c) => c.json(await db.note.delete({ where: { id: c.req.param('id') } })));\n\nexport default app;");
  fs.writeFileSync(index, source);

  const result = run(['check', dir, '--since', 'HEAD', '--json']);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.since.newProblems.map((it) => it.title), ['DELETE /api/notes/:id']);
  assert.deepEqual(report.since.fixed.map((it) => it.title), ['POST /api/notes']);
  assert.equal(result.code, 1, 'a new problem trips --fail-on');

  const text = run(['check', dir, '--since', 'HEAD']).stdout;
  assert.match(text, /Since HEAD \([0-9a-f]{7}\)/);
  assert.match(text, /New problems \(1\)/);
  assert.match(text, /Fixed \(1\)/);
  // The worktree it compared against is gone, and the working tree is untouched.
  assert.equal(git(dir, 'worktree', 'list').trim().split('\n').length, 1);
  assert.match(fs.readFileSync(index, 'utf8'), /DELETE|app\.delete/);
});

test('--since counts only what is new for --fail-on', () => {
  const dir = copy('since-same');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'start');
  const result = run(['check', dir, '--since', 'HEAD']);
  assert.match(result.stdout, /Nothing in the report changed/);
  assert.match(result.stdout, /3 problems to look at/, 'the report itself is still printed in full');
  assert.equal(result.code, 0, 'problems that were already there are not this change’s');
  assert.equal(run(['check', dir, '--since', 'no-such-ref']).code, 2);
});

// ---------------------------------------------------------------------------
// intend
// ---------------------------------------------------------------------------

test('intend records the reason, checks again and says what changed', () => {
  const dir = copy('intend');
  const refused = run(['intend', '1', '-C', dir]);
  assert.equal(refused.code, 2, 'a door needs a reason');
  assert.match(refused.stderr, /--reason/);

  const done = run(['intend', 'POST /api/ask', '--reason', 'a free demo with a budget cap at the provider', '-C', dir]);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /Recorded in atlas\.json: POST \/api\/ask is open on purpose/);
  // Recording intent is not a fix, and a paid door open on purpose still asks about the bill.
  assert.match(done.stdout, /Marked intended in atlas\.json \(no code changed\) \(1\)/);
  assert.doesNotMatch(done.stdout, /Fixed \(/);
  assert.match(done.stdout, /Now: 2 problems to look at/);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'atlas.json'), 'utf8'));
  assert.deepEqual(saved.intended, { 'POST /api/ask': 'a free demo with a budget cap at the provider' });

  const after = JSON.parse(run(['check', dir, '--json']).stdout);
  const ask = after.questions.flatMap((q) => q.items).filter((it) => it.title === 'POST /api/ask');
  // No longer a problem; but it calls a paid service with no limit in the code, so the
  // bill question still says it couldn't tell, with the owner's reason in the sentence.
  assert.ok(ask.every((it) => it.kind !== 'problem'));
  assert.ok(ask.some((it) => it.question === 'bill' && it.kind === 'couldnt-tell' && /budget cap at the provider/.test(it.sentence)));
});

test('intend --guard and --table write their keys, and an entry that matches nothing is said', () => {
  const dir = copy('intend-guard');
  const result = run(['intend', '--guard', 'requireNothing', '-C', dir]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /requireNothing is one of this project's checks/);
  assert.match(result.stdout, /says requireNothing is a check, but no handler calls it first/);
  const table = run(['intend', '--table', 'menus', '--reason', 'the menu is public', '-C', dir]);
  assert.match(table.stdout, /says the menus table is shared on purpose, but App Atlas found no table by that name/);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'atlas.json'), 'utf8'));
  assert.deepEqual(saved, { guards: ['requireNothing'], tables: { menus: 'the menu is public' } });
});

// ---------------------------------------------------------------------------
// A monorepo root
// ---------------------------------------------------------------------------

test('a monorepo root gets one report per app under one headline', () => {
  const root = path.join(scratch, 'mono');
  fs.mkdirSync(path.join(root, 'apps'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'mono', private: true, workspaces: ['apps/*'] }));
  fs.cpSync(FIXTURE, path.join(root, 'apps', 'api'), { recursive: true });
  // Named like an app: a package called "…-fixture" is rightly left out of a workspace as a test fixture.
  fs.writeFileSync(path.join(root, 'apps', 'api', 'package.json'),
    JSON.stringify({ name: 'api', private: true, dependencies: { hono: '^4.6.0', '@prisma/client': '^5.0.0' } }));
  fs.mkdirSync(path.join(root, 'apps', 'site', 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'apps', 'site', 'package.json'), JSON.stringify({ name: 'site', private: true, dependencies: { hono: '^4.6.0' } }));
  fs.writeFileSync(path.join(root, 'apps', 'site', 'src', 'index.ts'),
    "import { Hono } from 'hono';\nconst app = new Hono();\napp.get('/', (c) => c.text('Hi'));\nexport default app;\n");

  const report = JSON.parse(run(['check', root, '--json']).stdout);
  assert.equal(report.kind, 'workspace');
  assert.deepEqual(report.apps.map((a) => a.name).sort(), ['api', 'site']);
  assert.match(report.headline, /^3 problems to look at in 1 of 2 apps/);
  const text = run(['check', root]).stdout;
  assert.match(text, /━━ api/);
  assert.match(text, /━━ site/);
  // Numbers run across the apps, and --prompt reads the same numbers.
  assert.match(run(['check', root, '--prompt', '1']).stdout, /^App Atlas found a problem at /);
});
