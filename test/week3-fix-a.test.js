/** @fileoverview Exercises Week 3's local reads, intent writes and check command in temporary projects. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/analyze/index.js';
import { loadIntent, writeIntent } from '../dist/node/analyze/intent.js';
import { runCheck } from '../dist/node/check/command.js';
import { checkoutSnapshot, fillReceiptCode } from '../dist/node/check/source.js';
import { initSkill } from '../dist/node/init.js';
import { checkTool, intendTool } from '../dist/node/mcp/report-tools.js';
import { AtlasGraph } from '../dist/node/model/graph.js';
import { renderAtlasMarkdown } from '../dist/node/export/markdown.js';
import { loadAtlas } from '../dist/node/model/store.js';
import { startServer } from '../dist/node/server/index.js';
import { readSource } from '../dist/node/server/source.js';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/wp7check/', import.meta.url));
const snapshotModule = new URL('../dist/node/check/source.js', import.meta.url).href;

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fix-a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitFixture(dir) {
  git(dir, 'init', '-q');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'fixture');
}

function link(t, destination, target, type) {
  try {
    fs.symlinkSync(destination, target, type);
    return true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip('symlinks are unavailable');
    return false;
  }
}

function receipt(code, file = 'app.ts', line = 1) {
  return { path: file, line, code };
}

function reportWith(evidence) {
  return { questions: [{ items: [{ question: 'strangers', receipt: [evidence] }] }] };
}

test('a new lowercase key after analysis is hidden before a CLI or MCP receipt is clipped', (t) => {
  const dir = temp(t);
  const code = receipt(undefined);
  const token = 'abcdefghijklmnopqrstuvwxyzabcdefghi';
  fs.writeFileSync(path.join(dir, code.path), `const api_key = "${token}";`);
  fillReceiptCode(reportWith(code), dir);
  assert.ok(!code.code.includes(token), 'the lowercase value must be hidden');
  const long = receipt(undefined);
  fs.writeFileSync(path.join(dir, long.path), 'x '.repeat(75) + `const api_key = "${token}";`);
  fillReceiptCode(reportWith(long), dir);
  assert.ok(!long.code.includes(token.slice(0, 6)), 'clipping must follow detection');
  assert.equal(long.code, '(line hidden: it contains a secret)');
});

test('captured evidence at a flagged location is withheld in MCP and Markdown', async (t) => {
  const dir = temp(t);
  fs.cpSync(fixture, dir, { recursive: true });
  const { atlas } = await analyzeProject(dir);
  const door = atlas.nodes.find((node) => node.name === 'POST /api/notes');
  const site = door.meta.access.receipt[0];
  const synthetic = 'shortfakevalue';
  site.snippet = `const data = "${synthetic}";`;
  atlas.meta.secretFindings = [{ name: 'data', kind: 'source-literal', path: site.path, line: site.line }];
  const graph = new AtlasGraph(atlas);
  const mcp = checkTool(graph, { id: 'app', name: 'app', dir }, { all: true }, [], {});
  for (const output of [JSON.stringify(mcp), renderAtlasMarkdown(graph)]) {
    assert.ok(!output.includes(synthetic), 'captured source must be hidden before building prompts');
    assert.match(output, /line hidden: it contains a secret/);
  }
});

test('a similarly named sibling is outside the project', (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'app');
  const sibling = path.join(dir, 'app-more');
  fs.mkdirSync(root);
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'app.ts'), 'const sibling = true;');
  const node = { path: '../app-more/app.ts', startLine: 1 };
  assert.ok(readSource(root, node) === null, 'source outside the project must be refused');
});

test('a source file linked outside the project is refused by the browser and CLI/MCP', (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'app');
  const outside = path.join(dir, 'app.ts');
  fs.mkdirSync(root);
  fs.writeFileSync(outside, 'const outside = true;');
  if (!link(t, outside, path.join(root, 'app.ts'), 'file')) return;
  const code = receipt(undefined);
  assert.ok(readSource(root, { path: code.path, startLine: 1 }) === null, 'the browser must refuse the link');
  fillReceiptCode(reportWith(code), root);
  assert.ok(code.code === undefined, 'the receipt must refuse the link');
});

test('broken atlas.json diagnostics omit the input', (t) => {
  const dir = temp(t);
  const input = 'qwertyui';
  fs.writeFileSync(path.join(dir, 'atlas.json'), input);
  const { warnings } = loadIntent(dir);
  assert.ok(!warnings.join(' ').includes(input), 'the broken input must be hidden');
  assert.equal(warnings[0], 'atlas.json could not be read as JSON, so it was ignored');
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};');
  const json = JSON.parse(run('check', dir, '--json').stdout);
  assert.deepEqual(json.intentWarnings, warnings);
});

function workspace(t) {
  const dir = temp(t);
  for (const name of ['one', 'two']) {
    const app = path.join(dir, 'apps', name);
    fs.cpSync(fixture, app, { recursive: true });
    const file = path.join(app, 'package.json');
    const json = JSON.parse(fs.readFileSync(file));
    fs.writeFileSync(file, JSON.stringify({ ...json, name }));
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'workspace', workspaces: ['apps/*'] }));
  return dir;
}

test('scoped CLI, MCP and browser saves leave inherited intent and sibling apps alone', async (t) => {
  const root = workspace(t);
  const shared = path.join(root, 'atlas.json');
  const parent = JSON.stringify({ intended: { 'GET /health': 'Shared health check' } });
  fs.writeFileSync(shared, parent);
  const action = { item: 'POST /api/notes', reason: 'This notice board is shared.' };
  const cliResult = run('intend', action.item, '-C', root, '--scope', 'one', '--reason', action.reason);
  assert.equal(cliResult.status, 0);
  assert.equal(fs.readFileSync(shared, 'utf8'), parent);
  const one = path.join(root, 'apps', 'one');
  assert.equal(loadIntent(one).intent?.intended[action.item], action.reason);
  const two = path.join(root, 'apps', 'two');
  assert.ok(!fs.existsSync(path.join(two, 'atlas.json')));
  const { atlas } = await analyzeProject(two, { repoRoot: root });
  const scope = { id: 'two', name: 'two', dir: 'apps/two', kind: 'app' };
  const server = await startServer({ atlas: loadAtlas(one), scopes: [{ scope, atlas }], repoRoot: root, port: 0, ai: { enabled: false } });
  try {
    const response = await fetch(`${server.url}/api/intent?scope=two`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: { key: 'intended', value: action.item, reason: action.reason } }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).applied, true);
    assert.equal(loadIntent(two).intent?.intended[action.item], action.reason);
    assert.equal(loadIntent(two).intent?.intended['GET /health'], 'Shared health check');
    assert.equal(fs.readFileSync(shared, 'utf8'), parent);
  } finally {
    await server.close();
  }

  fs.unlinkSync(path.join(two, 'atlas.json'));
  assert.equal(intendTool(new AtlasGraph(atlas), { ...scope, dir: two }, root, action, [], {}).isError, undefined);
  assert.equal(loadIntent(two).intent?.intended[action.item], action.reason);
  assert.equal(fs.readFileSync(shared, 'utf8'), parent);
});

const action = { key: 'tables', value: 'menu', read: 'anyone', reason: 'Anyone can read the menu.' };

test('intent rejects an invalid target map and atomically replaces a valid file', (t) => {
  const dir = temp(t);
  const file = path.join(dir, 'atlas.json');
  const invalid = '{"tables":{"older":42}}';
  fs.writeFileSync(file, invalid);
  assert.throws(() => writeIntent(dir, action), /tables.*map/);
  assert.equal(fs.readFileSync(file, 'utf8'), invalid);
  fs.writeFileSync(file, '{"tables":{"older":"Earlier reason"},"custom":1}');
  // Windows refuses to replace a file another program holds open, and says so in words
  // (checked below); everywhere else the reader keeps the old contents it opened.
  if (process.platform === 'win32') {
    const held = fs.openSync(file, 'r');
    try {
      assert.throws(() => writeIntent(dir, action), /open in another program/);
    } finally {
      fs.closeSync(held);
    }
  }
  const before = process.platform === 'win32' ? null : fs.openSync(file, 'r');
  try {
    assert.equal(writeIntent(dir, action).changed, true);
    if (before !== null) assert.equal(JSON.parse(fs.readFileSync(before, 'utf8')).tables.menu, undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      tables: { older: 'Earlier reason', menu: { read: action.read, reason: action.reason } }, custom: 1,
    });
  } finally {
    if (before !== null) fs.closeSync(before);
  }
});

test('intent refuses a linked atlas.json and a linked app outside the workspace', (t) => {
  const dir = temp(t);
  const root = path.join(dir, 'app');
  const outside = path.join(dir, 'atlas.json');
  fs.mkdirSync(root);
  fs.writeFileSync(outside, '{}');
  if (!link(t, outside, path.join(root, 'atlas.json'), 'file')) return;
  assert.throws(() => writeIntent(root, action), /linked|link/);
  assert.equal(fs.readFileSync(outside, 'utf8'), '{}');
  const app = path.join(root, 'nested');
  if (!link(t, dir, app, 'junction')) return;
  assert.throws(() => writeIntent(app, action, root), /outside/);
});

test('check and the browser report skipped languages in the selected app', async (t) => {
  const root = workspace(t);
  const one = path.join(root, 'apps/one');
  fs.writeFileSync(path.join(one, 'requirements.txt'), 'fastapi\n');
  fs.writeFileSync(path.join(one, 'service.py'), 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/kitchen")\ndef kitchen():\n    return {}\n');
  const migrations = path.join(one, 'supabase', 'migrations');
  fs.mkdirSync(migrations, { recursive: true });
  fs.writeFileSync(path.join(migrations, '001_menu.sql'), 'CREATE TABLE menu (dish text);\nALTER TABLE menu ENABLE ROW LEVEL SECURITY;\nCREATE POLICY browse ON menu FOR SELECT USING (true);\n');
  commitFixture(root);
  const selected = ['check', root, '--scope', 'one', '--fail-on', 'never'];
  const regular = run(...selected, '--json');
  assert.equal(regular.status, 0);
  const report = JSON.parse(regular.stdout);
  assert.deepEqual(report.coverage?.skippedLanguages, ['Python']);
  assert.match(report.questions[0].answer, /Python.*--all-languages/);
  assert.match(run(...selected).stdout.split('The six questions')[0], /Python.*--all-languages/);
  const server = await startServer({ atlas: loadAtlas(one), port: 0, ai: { enabled: false } });
  try {
    const browser = await (await fetch(`${server.url}/api/report`)).json();
    assert.deepEqual(browser.coverage, report.coverage);
    assert.equal(browser.questions[0].answer, report.questions[0].answer);
  } finally {
    await server.close();
  }
  const full = run(...selected, '--all-languages', '--since', 'HEAD', '--json');
  assert.equal(full.status, 0);
  const complete = JSON.parse(full.stdout);
  assert.equal(complete.coverage?.skippedLanguages?.length ?? 0, 0);
  const atlas = loadAtlas(one);
  assert.ok(atlas.nodes.some((node) => node.kind === 'file' && node.path === 'service.py') ||
    atlas.meta.warnings.some((warning) => /Python/i.test(warning)));
  assert.deepEqual(complete.since.newProblems, []);
  assert.deepEqual(complete.since.newCouldntTell, []);
  assert.equal(run('intend', action.value + ' table', '-C', root, '--scope', 'one', '--reason', action.reason, '--all-languages').status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(one, 'atlas.json'), 'utf8')).tables.menu, { read: action.read, reason: action.reason });
});

test('a failed current app or baseline and a CLI usage error all exit 2', async (t) => {
  const dir = temp(t);
  fs.cpSync(fixture, dir, { recursive: true });
  commitFixture(dir);
  const { atlas } = await analyzeProject(dir);
  const app = { kind: 'app', root: dir, atlas };
  const partial = {
    kind: 'workspace', root: dir, name: 'workspace',
    apps: [{ id: 'one', name: 'one', dir: '.', atlas }, { id: 'two', name: 'two', dir: 'two', atlas: null }],
  };
  const deps = { out: () => {}, err: () => {}, tty: false };
  assert.equal(await runCheck(dir, { failOn: 'never' }, { ...deps, analyze: async () => partial }), 2);
  const seen = [];
  assert.equal(await runCheck(dir, { failOn: 'never', since: 'HEAD', scope: 'one', allLanguages: true }, {
    ...deps, analyze: async (target, scope, allLanguages) => {
      seen.push({ scope, allLanguages });
      return target === dir ? app : partial;
    },
  }), 2);
  assert.deepEqual(seen, [{ scope: 'one', allLanguages: true }, { scope: 'one', allLanguages: true }]);
  assert.equal(run('check', '--not-an-option').status, 2);
});

test('an interrupted snapshot leaves no temporary worktree', { skip: process.platform === 'win32', timeout: 5000 }, async (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};');
  commitFixture(dir);
  for (const [signal, status] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { checkoutSnapshot } from ${JSON.stringify(snapshotModule)};
      const snapshot = await checkoutSnapshot(process.cwd(), 'HEAD');
      console.log(snapshot.dir);
      setInterval(() => {}, 1000);
    `], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill());
    const exited = once(child, 'exit');
    const [data] = await once(child.stdout, 'data');
    const holder = path.dirname(data.toString().trim());
    t.after(() => fs.rmSync(holder, { recursive: true, force: true }));
    child.kill(signal);
    const [code] = await exited;
    assert.equal(code, status);
    assert.ok(!fs.existsSync(holder), 'the temporary directory must be removed');
    assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
  }
});

test('a failed worktree checkout cleans up after failed setup', { skip: process.platform === 'win32' }, (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};');
  commitFixture(dir);
  const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const tmp = temp(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { checkoutSnapshot } from ${JSON.stringify(snapshotModule)};
    await checkoutSnapshot(process.cwd(), 'HEAD');
  `], { cwd: dir, env: { ...process.env, TMPDIR: tmp }, encoding: 'utf8' });
  assert.equal(child.status, 1);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
});

test('a signal during git worktree add cancels setup and removes temporary state', { skip: process.platform === 'win32', timeout: 5000 }, async (t) => {
  const dir = temp(t);
  const tmp = temp(t);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};');
  commitFixture(dir);
  const ready = path.join(dir, 'hook-started');
  git(dir, 'config', 'atlas.testReady', ready);
  fs.writeFileSync(path.join(dir, '.git/hooks/post-checkout'), `#!/bin/sh
touch "$(git config atlas.testReady)"
exec sleep 30
`, { mode: 0o755 });
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { checkoutSnapshot } from ${JSON.stringify(snapshotModule)};
    await checkoutSnapshot(process.cwd(), 'HEAD');
  `], { cwd: dir, env: { ...process.env, TMPDIR: tmp }, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  for (let i = 0; i < 100 && !fs.existsSync(ready); i++) await delay(20);
  assert.ok(fs.existsSync(ready), 'Git started the checkout hook');
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 143);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(git(dir, 'worktree', 'list').split('\n').length, 1);
});

test('a worktree that Git refuses to remove reports the failure', async (t) => {
  const dir = temp(t);
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export {};');
  commitFixture(dir);
  const warnings = [];
  const snapshot = await checkoutSnapshot(dir, 'HEAD', (warning) => warnings.push(warning));
  git(dir, 'worktree', 'lock', snapshot.dir);
  try {
    assert.equal(snapshot.dispose(), false);
    assert.match(warnings[0], /couldn’t remove.*temporary worktree/);
  } finally {
    git(dir, 'worktree', 'unlock', snapshot.dir);
    git(dir, 'worktree', 'remove', '--force', snapshot.dir);
    fs.rmSync(path.dirname(snapshot.dir), { recursive: true, force: true });
  }
});

test('init --skill refuses an outside parent before writing either copy', (t) => {
  const root = temp(t);
  const outside = temp(t);
  fs.mkdirSync(path.join(root, '.agents'));
  if (!link(t, outside, path.join(root, '.agents', 'skills'), 'junction')) return;
  assert.throws(() => initSkill(root, true), /outside/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(!fs.existsSync(path.join(root, '.claude')));
});

test('a route or a plain word beside a credential-sounding name is not a credential', async () => {
  const { credentialSpans } = await import('../dist/node/model/credentials.js');
  for (const line of [
    "const RESET_PASSWORD_PATH = '/api/password/reset/confirm';",
    "const TOKEN_HEADER = 'x-session-token';",
    "const SECRET_DOCS = 'https://example.com/docs/secrets';",
    "const passwordHint = 'use at least twelve characters';",
  ]) assert.deepEqual(credentialSpans(line), [], line);
  assert.equal(credentialSpans("const apiKey = 'q8Zr2LmX0vT4nB7pK1sW';").length, 1);
});
