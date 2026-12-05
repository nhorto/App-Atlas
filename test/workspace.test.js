/**
 * @fileoverview Tests for monorepo scopes.
 *
 * The promise in SPEC.md 5.6 is one atlas per app, each readable on its own — so what
 * is worth testing is that the apps are found, that they are analyzed separately, and
 * that nothing from one app leaks into another's map.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, findScopes, readScopes, writeScopes } from '../dist/node/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MONO = path.join(here, 'fixtures', 'mono');
const SAMPLE = path.join(here, 'fixtures', 'sample');

test('finds every package in an npm workspace, and sorts apps first', async () => {
  const scopes = await findScopes(MONO);
  assert.deepEqual(
    scopes.map((s) => `${s.name}:${s.kind}`),
    ['web:app', 'api:app', 'ui:library'],
  );
});

/**
 * Everything lands on `scopes[0]` — the CLI, the server and the web app all take the
 * first one — so the order *is* the answer to "which of these is the project".
 * Alphabetical made cal.com open on `api-proxy`, twelve files of URL rewriting, with
 * `apps/web` sixty packages down the list and never shown.
 */
test('the biggest app leads, and everything after it stays alphabetical', async () => {
  const scopes = await findScopes(MONO);
  // `web` has two source files to `api`'s one, and loses on the alphabet.
  assert.equal(scopes[0].name, 'web');
  assert.deepEqual(
    scopes.slice(1).map((s) => s.name),
    ['api', 'ui'],
    'only one scope moves — a switcher sorted by size would be unpredictable to scan',
  );
});

/**
 * The switcher is a list of names, and `@mono/web` next to `@mono/api` next to
 * `@mono/ui` is three copies of the same prefix and one useful word each.
 */
test('names a package by what makes it different', async () => {
  const scopes = await findScopes(MONO);
  assert.deepEqual(scopes.map((s) => s.name).sort(), ['api', 'ui', 'web']);
  assert.deepEqual(scopes.map((s) => s.id).sort(), ['apps-api', 'apps-web', 'packages-ui']);
});

test('an ordinary repo has no scopes at all, so nothing to switch between', async () => {
  assert.deepEqual(await findScopes(SAMPLE), []);
});

test('a workspace with one package is not a monorepo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-one-'));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'solo', workspaces: ['apps/*'] }),
  );
  fs.mkdirSync(path.join(dir, 'apps', 'only'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps', 'only', 'package.json'), JSON.stringify({ name: 'only' }));

  assert.deepEqual(await findScopes(dir), [], 'one app needs no switcher');
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * Sentry declares three workspace packages — `api-docs` and two eslint plugins, sixty
 * files between them — and its actual application, several thousand Python files, is in
 * none of them. The switcher offered those three and nothing else, so the tool reported
 * on sixty files of tooling and called it Sentry.
 */
test('the repo itself is a scope when most of the code is not in any package', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-root-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sentinel', workspaces: ['tools/*'] }));
  fs.mkdirSync(path.join(dir, 'tools', 'lint'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'lint', 'package.json'), JSON.stringify({ name: 'lint' }));
  fs.writeFileSync(path.join(dir, 'tools', 'lint', 'index.js'), 'export const rule = 1;\n');
  fs.mkdirSync(path.join(dir, 'tools', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'tools', 'docs', 'package.json'), JSON.stringify({ name: 'docs' }));
  fs.writeFileSync(path.join(dir, 'tools', 'docs', 'index.js'), 'export const page = 1;\n');
  fs.mkdirSync(path.join(dir, 'src', 'app'), { recursive: true });
  for (const name of ['a', 'b', 'c', 'd']) {
    fs.writeFileSync(path.join(dir, 'src', 'app', `${name}.py`), 'x = 1\n');
  }

  const scopes = await findScopes(dir);
  assert.equal(scopes[0].name, 'sentinel', 'the repo leads its own packages');
  assert.equal(scopes[0].dir, '.');
  assert.deepEqual(scopes.map((s) => s.name), ['sentinel', 'docs', 'lint']);
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * The other half of the rule. Every monorepo has a build script and a config file at
 * the root, and a scope for those would be one more wrong entry in the list rather than
 * one less — so the leftovers have to outweigh every package, not merely exist.
 */
test('a root with less code than its packages is not a scope', async () => {
  const scopes = await findScopes(MONO);
  assert.ok(!scopes.some((s) => s.dir === '.'), scopes.map((s) => s.dir).join(', '));
});

test('reads pnpm workspaces too', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pnpm-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', private: true }));
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n  - "libs/*"\n');
  for (const rel of ['apps/site', 'libs/shared']) {
    fs.mkdirSync(path.join(dir, rel), { recursive: true });
    fs.writeFileSync(path.join(dir, rel, 'package.json'), JSON.stringify({ name: path.basename(rel) }));
  }

  const scopes = await findScopes(dir);
  assert.deepEqual(scopes.map((s) => s.dir).sort(), ['apps/site', 'libs/shared']);
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * The whole point of separate scopes: the API's map must not contain the web app's
 * files. A single map of everything is the hairball this design exists to avoid.
 */
test('each app is analyzed on its own, with nothing from its neighbours', async () => {
  const scopes = await findScopes(MONO);
  const web = scopes.find((s) => s.name === 'web');
  const api = scopes.find((s) => s.name === 'api');

  const webAtlas = (await analyzeProject(path.join(MONO, web.dir), { cache: 'off' })).atlas;
  const apiAtlas = (await analyzeProject(path.join(MONO, api.dir), { cache: 'off' })).atlas;

  const paths = (atlas) => atlas.nodes.filter((n) => n.kind === 'file').map((n) => n.path).sort();
  assert.deepEqual(paths(webAtlas), ['src/app/api/notes/route.ts', 'src/app/page.tsx']);
  assert.deepEqual(paths(apiAtlas), ['src/server.ts']);

  // And each one still knows what it is: the framework detection is per package.
  assert.ok(webAtlas.meta.frameworks.includes('Next.js'));
  assert.ok(apiAtlas.meta.frameworks.includes('Express'));
});

test('the manifest survives a round trip', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-manifest-'));
  const scopes = [
    { id: 'apps-web', name: 'web', dir: 'apps/web', kind: 'app' },
    { id: 'packages-ui', name: 'ui', dir: 'packages/ui', kind: 'library' },
  ];
  writeScopes(dir, scopes);
  assert.deepEqual(readScopes(dir), scopes);

  // A project that has never been analyzed answers with an empty list, not an error.
  assert.deepEqual(readScopes(path.join(dir, 'nowhere')), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

const CLI = path.resolve(here, '../dist/node/cli.js');

function tempWorkspace(t, fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-workspace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(fixture, dir, { recursive: true });
  return dir;
}

function cli(root, ...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

test('workspace export indexes all packages and the repository files outside them', (t) => {
  const root = tempWorkspace(t, path.join(here, 'fixtures', 'composemono'));
  fs.writeFileSync(path.join(root, 'shared.ts'), '/** @fileoverview Provides shared code. */\nexport function shared() {}\n');

  cli(root, 'analyze', '--no-ai', '--json', 'out/map.json', '.');
  const json = JSON.parse(fs.readFileSync(path.join(root, 'out', 'map.json'), 'utf8'));
  assert.equal(json.kind, 'workspace');
  assert.deepEqual(json.scopes.map(({ scope }) => scope.dir).sort(), ['.', 'packages/api', 'packages/web']);
  for (const { scope, atlas } of json.scopes) {
    assert.equal(atlas.meta.root, path.join(root, scope.dir));
    assert.equal(atlas.meta.coverage.wholeRepo, false);
    const files = atlas.nodes.filter((node) => node.kind === 'file').map((node) => node.path);
    if (scope.dir === '.') assert.deepEqual(files, ['shared.ts']);
    else assert.ok(files.length > 0 && files.every((file) => file.startsWith('src/')));
    assert.equal(atlas.nodes.some((node) => node.meta?.endpointKind === 'port'), scope.dir === '.');
  }

  cli(root, 'export', '.');
  const markdown = fs.readFileSync(path.join(root, 'ATLAS.md'), 'utf8');
  assert.match(markdown, /workspace map/);
  assert.match(markdown, /## api · `packages\/api`/);
  assert.match(markdown, /## web · `packages\/web`/);
  assert.match(markdown, /## Repository root · `\.`/);
  assert.match(markdown, /docker-compose\.yml publishes 5432/);
  assert.equal(cli(root, 'export', '.', '--stdout'), markdown);
  assert.match(cli(root, 'export', '.', '--scope', 'api', '--stdout'), /^# api — map\n/);
});

test('workspace JSON on stdout contains every scope and scoped JSON keeps the atlas shape', (t) => {
  const root = tempWorkspace(t, MONO);
  const json = JSON.parse(cli(root, 'analyze', '.', '--no-ai', '--json'));
  assert.equal(json.kind, 'workspace');
  assert.deepEqual(json.scopes.map(({ scope }) => scope.name).sort(), ['api', 'ui', 'web']);
  assert.ok(json.scopes.every(({ atlas }) => atlas.nodes.length > 0));

  const scoped = JSON.parse(cli(root, 'analyze', '.', '--no-ai', '--scope', 'api', '--json'));
  assert.equal(scoped.meta.root, path.join(root, 'apps/api'));
  assert.ok(scoped.nodes.some((node) => node.kind === 'endpoint'));
  assert.equal(scoped.scopes, undefined);
});

test('workspace export records a missing scope even if an app already has a saved map', (t) => {
  const root = tempWorkspace(t, MONO);
  cli(root, 'analyze', '.', '--no-ai', '--scope', 'api');
  const markdown = cli(root, 'export', '.', '--stdout');
  assert.match(markdown, /## api · `apps\/api`\n\n- /);
  assert.match(markdown, /## web · `apps\/web`\n\nNo saved analysis for this scope/);
});

test('a single app keeps its JSON and Markdown export formats', (t) => {
  const root = tempWorkspace(t, SAMPLE);
  const json = JSON.parse(cli(root, 'analyze', '.', '--no-ai', '--json'));
  assert.equal(json.meta.root, root);
  assert.ok(Array.isArray(json.nodes));
  assert.equal(json.scopes, undefined);
  assert.match(cli(root, 'export', '.', '--stdout'), /^# sample[^\n]* — map\n/);
});
