/**
 * @fileoverview The two things that happen before the command loads.
 *
 * Both are about somebody's first contact with this tool, and both are invisible from
 * inside the process that gets them right — an ESM import is hoisted above every
 * statement written beside it, so a guard that lives in the command runs after the
 * import it was meant to guard. That is why `cli.ts` is a preflight and `main.ts` is
 * the command, and why these tests spawn the real binary rather than importing it.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { isSqliteExperimentalWarning, nodeIsTooOld } from '../dist/node/preflight.js';
import { displayPath, ignoreAtlasDirectory } from '../dist/node/index.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'dist', 'node', 'cli.js');

// ---------------------------------------------------------------------------
// Node's version (#112)
// ---------------------------------------------------------------------------

/**
 * Runs the published entry point with `process.versions.node` lied about.
 *
 * A loader is the only way to test this without an actual Node 20 on the machine, and
 * it exercises the real file: the guard reads `process.versions.node` exactly as it
 * would on somebody's old install.
 */
async function withNodeVersion(version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pre-'));
  try {
    const shim = path.join(dir, 'shim.mjs');
    fs.writeFileSync(
      shim,
      `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)}, configurable: true });\n` +
        // A URL, not a path: `import('C:\\…')` is not a specifier Windows accepts, and
        // the failure looked exactly like the guard firing — every case exiting 1,
        // including the ones that should have passed.
        `await import(${JSON.stringify(pathToFileURL(CLI).href)});\n`,
    );
    try {
      const { stdout, stderr } = await run(process.execPath, [shim, '--version'], { cwd: dir });
      return { code: 0, stdout, stderr };
    } catch (err) {
      return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('an old Node gets a sentence, not a stack trace', async () => {
  // `engines` is not enforced by npx or npm install — they warn at most, and the
  // warning scrolls past. Before this, Node 20 met App Atlas with `SyntaxError: The
  // requested module 'node:sqlite' does not provide an export named 'DatabaseSync'`,
  // which nobody reads as "my Node is old".
  const { code, stderr } = await withNodeVersion('20.11.0');
  assert.equal(code, 1, 'and it exits non-zero, so a script knows too');
  assert.match(stderr, /needs Node 22\.13 or newer/);
  assert.match(stderr, /you have 20\.11\.0/, 'the version they have is named');
  assert.doesNotMatch(stderr, /DatabaseSync|SyntaxError|at .*\.js:\d+/, 'no stack trace survives');
});

test('the floor is a floor, not an equality', async () => {
  // 22.4 is below it and 24 is above it. A check written as a string compare would
  // get the second of these wrong, and "24" < "22.5" is exactly the shape of bug that
  // ships quietly.
  assert.equal((await withNodeVersion('22.12.0')).code, 1, 'node:sqlite still needs a flag on 22.12');
  assert.equal((await withNodeVersion('24.0.0')).code, 0);
  assert.equal((await withNodeVersion('22.13.0')).code, 0, 'the floor itself is allowed');
});

// ---------------------------------------------------------------------------
// Node's warning about its own experiment (#114)
// ---------------------------------------------------------------------------

test('the first two lines are ours, not Node\'s roadmap', async () => {
  // `node:sqlite` is marked experimental, so every command opened with two lines
  // about somebody else's plans before App Atlas said anything at all.
  const { stdout, stderr } = await run(process.execPath, [CLI, '--version']);
  assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
  assert.doesNotMatch(stderr, /ExperimentalWarning/);
  assert.doesNotMatch(stderr, /trace-warnings/);
});

test('every other warning still reaches the reader', () => {
  // Suppressed by type *and* text, never wholesale: `--no-warnings` would have been
  // one flag and would have hidden deprecations and unhandled rejections with it. A
  // warning nobody expected is exactly when somebody needs to see one.
  assert.equal(isSqliteExperimentalWarning('SQLite is an experimental feature', 'ExperimentalWarning'), true);
  assert.equal(isSqliteExperimentalWarning('Fetch API is an experimental feature', 'ExperimentalWarning'), false);
  assert.equal(isSqliteExperimentalWarning('SQLite is going away', 'DeprecationWarning'), false);
  assert.equal(isSqliteExperimentalWarning(new Error('SQLite is an experimental feature'), { type: 'ExperimentalWarning' }), true);
});

test('the floor is compared as numbers, not as text', () => {
  // '24.0.0' < '22.5.0' as strings, which would have made every future Node an
  // unsupported one — quietly, for everybody, on the day 24 shipped.
  assert.equal(nodeIsTooOld('20.11.0'), true);
  assert.equal(nodeIsTooOld('22.4.9'), true);
  assert.equal(nodeIsTooOld('22.5.0'), true, 'node:sqlite needs a flag before 22.13');
  assert.equal(nodeIsTooOld('22.13.0'), false, 'the floor itself is allowed');
  assert.equal(nodeIsTooOld('23.3.0'), true, 'the odd line needed the flag until 23.4');
  assert.equal(nodeIsTooOld('23.4.0'), false);
  assert.equal(nodeIsTooOld('24.0.0'), false);
  assert.equal(nodeIsTooOld('100.0.0'), false);
});

// ---------------------------------------------------------------------------
// A path somebody can read (#115)
// ---------------------------------------------------------------------------

test('a path inside where you are standing stays relative', () => {
  const cwd = path.join(os.tmpdir(), 'here');
  assert.equal(displayPath(path.join(cwd, '.app-atlas', 'atlas.db'), cwd), path.join('.app-atlas', 'atlas.db'));
});

test('a sibling reads fine with one dot-dot', () => {
  const cwd = path.join(os.tmpdir(), 'work', 'web');
  assert.equal(displayPath(path.join(os.tmpdir(), 'work', 'api', 'atlas.db'), cwd), path.join('..', 'api', 'atlas.db'));
});

test('once it starts climbing, the absolute path is the honest one', () => {
  // `app-atlas analyze ~/testProject` from an unrelated directory printed
  // `../../../Users/nicholashorton/testProject/.app-atlas/atlas.db` — correct,
  // unreadable, and it looks like a bug even when it is not one.
  const cwd = path.join(os.tmpdir(), 'a', 'b', 'c');
  const target = path.join(os.homedir(), 'testProject', '.app-atlas', 'atlas.db');
  assert.equal(displayPath(target, cwd), target);
});

test('the directory you are already in is named, not left blank', () => {
  const cwd = path.join(os.tmpdir(), 'here');
  assert.equal(displayPath(cwd, cwd), cwd, 'an empty string would print nothing at all');
});

// ---------------------------------------------------------------------------
// The map does not clutter somebody's repo (#113)
// ---------------------------------------------------------------------------

/** Makes a throwaway project with optional Git metadata. */
async function cacheFixture(t, git = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-ign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (git) await run('git', ['init', '-q', dir]);
  return dir;
}

test('the cache ignore file keeps the project ignore file byte for byte', async (t) => {
  const dir = await cacheFixture(t);
  const projectIgnore = path.join(dir, '.gitignore');
  fs.writeFileSync(projectIgnore, 'dist');
  assert.equal(ignoreAtlasDirectory(dir), true);
  assert.equal(ignoreAtlasDirectory(dir), false);
  assert.equal(fs.readFileSync(projectIgnore, 'utf8'), 'dist');
  assert.equal(fs.readFileSync(path.join(dir, '.app-atlas/.gitignore'), 'utf8'), '*\n');
});

test('an existing cache ignore file can opt into tracking particular files', async (t) => {
  const dir = await cacheFixture(t);
  const localIgnore = path.join(dir, '.app-atlas/.gitignore');
  fs.mkdirSync(path.dirname(localIgnore));
  fs.writeFileSync(localIgnore, '*\n!atlas.json\n');
  assert.equal(ignoreAtlasDirectory(dir), false);
  assert.equal(fs.readFileSync(localIgnore, 'utf8'), '*\n!atlas.json\n');
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);
});

test('a tracked ignore file deliberately removed from the cache stays removed', async (t) => {
  const dir = await cacheFixture(t);
  const localIgnore = path.join(dir, '.app-atlas/.gitignore');
  fs.mkdirSync(path.dirname(localIgnore));
  fs.writeFileSync(localIgnore, '!atlas.json\n');
  await run('git', ['-C', dir, 'add', '-f', '.app-atlas/.gitignore']);
  fs.unlinkSync(localIgnore);
  assert.equal(ignoreAtlasDirectory(dir), false);
  assert.equal(fs.existsSync(localIgnore), false);
});

test('a plain folder gets its cache ignore file inside the cache', async (t) => {
  const dir = await cacheFixture(t, false);
  assert.equal(ignoreAtlasDirectory(dir), true);
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);
  assert.equal(fs.readFileSync(path.join(dir, '.app-atlas/.gitignore'), 'utf8'), '*\n');
});

test('analysis keeps workspace caches out of git status without editing tracked files', async (t) => {
  const dir = await cacheFixture(t);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'dist');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"workspace","workspaces":["apps/*"]}\n');
  for (const name of ['api', 'web']) {
    const app = path.join(dir, 'apps', name);
    fs.mkdirSync(app, { recursive: true });
    fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name }));
    fs.writeFileSync(path.join(app, 'index.ts'), '/** @fileoverview Provides an example app. */\nexport const up = true;\n');
  }
  await run('git', ['-C', dir, 'add', '.']);
  const status = () => run('git', ['-C', dir, 'status', '--porcelain=v1', '--untracked-files=all']);
  const before = (await status()).stdout;
  const { stdout } = await run(process.execPath, [CLI, 'analyze', dir, '--no-ai']);
  assert.equal((await status()).stdout, before);
  for (const scope of ['.', 'apps/api', 'apps/web']) {
    assert.equal(fs.readFileSync(path.join(dir, scope, '.app-atlas/.gitignore'), 'utf8'), '*\n');
  }
  assert.equal(fs.existsSync(path.join(dir, 'apps/api/.gitignore')), false);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), 'dist');
  assert.equal(stdout.match(/\.app-atlas\/ has its own \.gitignore/g)?.length, 1);
});
