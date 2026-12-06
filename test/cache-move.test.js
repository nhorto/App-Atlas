/**
 * @fileoverview Checks that the analysis cache gives the same report as a fresh run after
 * the project folder is moved, and after the cache is reused by a checkout of an older
 * commit.
 *
 * Week 3 saw a paid call in an unchanged file come out "couldn't tell" when `.app-atlas/`
 * was copied into another folder. `check --since` stopped copying the cache because of
 * it. These tests pin the behaviour an owner relies on: moving or renaming a project, or
 * reusing its cache in a worktree, never changes an answer. A cache is only ever allowed
 * to make a run faster.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject, buildReport, reportItems } from '../dist/node/index.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/wp7check/', import.meta.url));

/** The report reduced to what an owner sees: each item's kind and id, in order. */
function seen(atlas) {
  return reportItems(buildReport(atlas)).map((item) => `${item.kind} ${item.id}`).sort();
}

function scratch(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-cache-move-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const app = path.join(base, 'app');
  fs.cpSync(FIXTURE, app, { recursive: true, filter: (src) => !src.includes('.app-atlas') });
  return { base, app };
}

test('a moved project reads the same with its cache as without', async (t) => {
  const { base, app } = scratch(t);
  await analyzeProject(app, { allLanguages: false });
  const moved = path.join(base, 'somewhere', 'else', 'app');
  fs.mkdirSync(path.dirname(moved), { recursive: true });
  fs.renameSync(app, moved);
  const cached = await analyzeProject(moved, { allLanguages: false });
  const fresh = await analyzeProject(moved, { allLanguages: false, cache: 'off' });
  assert.deepEqual(seen(cached.atlas), seen(fresh.atlas));
  assert.ok(seen(fresh.atlas).some((line) => line.includes('POST /api/ask')), 'the paid door is on the report');
});

test('an older commit reusing a newer cache reads the same as a fresh run', async (t) => {
  const { base, app } = scratch(t);
  const git = (...args) => execFileSync('git', ['-C', app, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=atlas', '-c', 'user.email=atlas@example.invalid', 'commit', '-q', '-m', 'start');

  const index = path.join(app, 'src', 'index.ts');
  const source = fs.readFileSync(index, 'utf8').replace(/\r\n/g, '\n');
  const edited = source
    .replace("app.post('/api/notes', async (c) => {\n", "app.post('/api/notes', async (c) => {\n  await requireUser(c);\n")
    .replace('export default app;', "app.delete('/api/notes/:id', async (c) => c.json(await db.note.delete({ where: { id: c.req.param('id') } })));\n\nexport default app;");
  assert.notEqual(edited, source, 'the fixture still has the lines this test edits');
  fs.writeFileSync(index, edited);
  await analyzeProject(app, { allLanguages: false });

  const older = path.join(base, 'older');
  git('worktree', 'add', '-q', '--detach', older, 'HEAD');
  t.after(() => {
    try {
      execFileSync('git', ['-C', app, 'worktree', 'remove', '--force', older], { stdio: 'ignore' });
    } catch {
      // The folder is removed with the scratch directory either way.
    }
  });
  fs.cpSync(path.join(app, '.app-atlas'), path.join(older, '.app-atlas'), { recursive: true });
  const cached = await analyzeProject(older, { allLanguages: false });
  const fresh = await analyzeProject(older, { allLanguages: false, cache: 'off' });
  assert.deepEqual(seen(cached.atlas), seen(fresh.atlas));
});
