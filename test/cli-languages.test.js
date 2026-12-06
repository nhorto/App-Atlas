/** @fileoverview Checks the languages read by the CLI and the notice for files it skips. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));

function analyze(root, ...flags) {
  const result = spawnSync(process.execPath, [cli, 'analyze', '--no-ai', '--json', ...flags], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return { atlas: JSON.parse(result.stdout), notice: result.stderr.trim() };
}

test('the CLI defaults to JS and TS, and --all-languages turns on each experimental reader', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-languages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = {
    'index.ts': 'export const count: number = 1;\n',
    'util.js': 'export const label = "count";\n',
    'example.py': 'def count():\n    return 1\n',
    'example.go': 'package example\nfunc Count() int { return 1 }\n',
    'example.cs': 'public class Example { public int Count() { return 1; } }\n',
    'example.rs': 'pub fn count() -> u32 { 1 }\n',
    'requirements.txt': 'fastapi\n',
  };
  for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), source);
  const paths = (atlas) => atlas.nodes.filter(({ kind }) => kind === 'file').map(({ path }) => path).sort();

  const enabled = analyze(root, '--all-languages');
  assert.equal(enabled.notice, '');
  assert.ok(enabled.atlas.meta.frameworks.includes('FastAPI'));
  for (const file of ['example.go', 'example.cs', 'example.rs']) assert.ok(paths(enabled.atlas).includes(file), file);
  // Python is optional on the host. When it cannot start, its own reader explains why.
  if (!paths(enabled.atlas).includes('example.py')) {
    assert.match(enabled.atlas.meta.warnings.join('\n'), /Python/i);
  }

  // Reuse the same directory to make sure a saved all-language run cannot add files
  // or framework labels back into a default run.
  const standard = analyze(root);
  assert.deepEqual(paths(standard.atlas), ['index.ts', 'util.js']);
  assert.ok(!standard.atlas.meta.frameworks.includes('FastAPI'));
  assert.equal(standard.notice, 'Skipped Python, Go, C#, Rust files. Use --all-languages to include them.');

  fs.writeFileSync(path.join(root, '.gitignore'), 'example.go\n');
  const ignored = analyze(root, '--ignore', 'example.py', 'example.cs', 'example.rs');
  assert.equal(ignored.notice, '');
});

test('a workspace prints one notice for all packages and keeps JSON on stdout', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-workspace-languages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ workspaces: ['packages/*'] }));
  for (const [name, file] of [['one', 'tool.go'], ['two', 'tool.rs']]) {
    const directory = path.join(root, 'packages', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(directory, 'index.ts'), 'export const count = 1;');
    fs.writeFileSync(path.join(directory, file), '');
  }

  const { atlas, notice } = analyze(root);
  assert.equal(atlas.kind, 'workspace');
  assert.equal(atlas.scopes.length, 2);
  assert.equal(notice, 'Skipped Go, Rust files. Use --all-languages to include them.');
  for (const { atlas: scope } of atlas.scopes) assert.deepEqual(scope.meta.languages, ['typescript']);
});
