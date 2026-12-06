/** @fileoverview Verifies that the CLI installs the check skill without losing a project's edits. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
const bundled = fs.readFileSync(new URL('../skills/atlas/SKILL.md', import.meta.url), 'utf8');

test('init --skill installs for both agents, keeps edits, and replaces them on force', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-init-skill-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const run = (...flags) => execFileSync(process.execPath, [cli, 'init', root, ...flags], { encoding: 'utf8' });
  const claude = path.join(root, '.claude', 'skills', 'atlas', 'SKILL.md');
  const codex = path.join(root, '.agents', 'skills', 'atlas', 'SKILL.md');

  assert.match(run('--skill'), /Ask your agent to run an atlas check/);
  assert.equal(fs.readFileSync(claude, 'utf8'), bundled);
  assert.equal(fs.readFileSync(codex, 'utf8'), bundled);
  assert.equal(fs.existsSync(path.join(root, 'AGENTS.md')), false);
  assert.match(run('--skill'), /already up to date/);

  fs.appendFileSync(codex, '\nA project-specific instruction.\n');
  assert.match(run('--skill'), /kept your copy.*--force.*\.agents/);
  assert.match(fs.readFileSync(codex, 'utf8'), /A project-specific instruction/);
  assert.equal(fs.readFileSync(claude, 'utf8'), bundled);

  assert.match(run('--skill', '--force'), /updated.*\.agents/);
  assert.equal(fs.readFileSync(claude, 'utf8'), bundled);
  assert.equal(fs.readFileSync(codex, 'utf8'), bundled);
});

test('init without --skill still writes the documentation conventions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-init-default-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, [cli, 'init'], { cwd: root });
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /app-atlas:conventions/);
  assert.equal(fs.existsSync(path.join(root, '.agents')), false);
  assert.equal(fs.existsSync(path.join(root, '.claude')), false);
});
