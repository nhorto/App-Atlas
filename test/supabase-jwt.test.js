/** @fileoverview Checks that deployed Supabase functions reflect the JWT setting for each function. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeProject } from '../dist/node/index.js';

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-supabase-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const name of ['inbound-hook', 'profile']) {
    const dir = path.join(root, 'supabase', 'functions', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.ts'), [
      '/** @fileoverview Answers an example Edge Function request. */',
      "Deno.serve(() => new Response('ok'));",
    ].join('\n'));
  }
  fs.writeFileSync(path.join(root, 'supabase/config.toml'), [
    '# Sets the platform JWT handling for each example function.',
    '[functions."inbound-hook"]',
    'verify_jwt = false # A webhook provider sends its own signature.',
    '[functions.profile]',
    'verify_jwt = true',
  ].join('\n'));
  return root;
}

function edgeFunction(atlas, name) {
  return atlas.nodes.find((node) => node.meta?.route === `/functions/v1/${name}`);
}

test('verify_jwt false drops the platform check and records the exact setting', async (t) => {
  const root = repo(t);
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const hook = edgeFunction(atlas, 'inbound-hook');
  assert.ok(hook);
  assert.equal(hook.meta.guards.some((guard) => guard.provider === 'Supabase'), false);
  assert.ok(hook.meta.sites.some((site) =>
    site.path === 'supabase/config.toml' && site.line === 3 && site.snippet === 'verify_jwt = false'));
  assert.ok(edgeFunction(atlas, 'profile').meta.guards.some((guard) => guard.provider === 'Supabase'));
});

test('Supabase functions outside workspace members appear in the repository root scope', (t) => {
  const root = repo(t);
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"workspace","workspaces":["apps/*"]}');
  for (const name of ['api', 'web']) {
    const dir = path.join(root, 'apps', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
    for (const file of ['index.ts', 'config.ts', 'helper.ts']) {
      fs.writeFileSync(path.join(dir, file), '/** @fileoverview Supports an example app. */\nexport const ready = true;\n');
    }
  }
  const cli = fileURLToPath(new URL('../dist/node/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'analyze', root, '--no-ai', '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const workspace = JSON.parse(result.stdout);
  assert.equal(workspace.kind, 'workspace');
  const repository = workspace.scopes.find(({ scope }) => scope.dir === '.');
  assert.ok(edgeFunction(repository.atlas, 'inbound-hook'));
  assert.ok(edgeFunction(repository.atlas, 'profile'));
  assert.ok(workspace.scopes.filter(({ scope }) => scope.dir !== '.').every(({ atlas }) => !edgeFunction(atlas, 'profile')));
  const exported = spawnSync(process.execPath, [cli, 'export', root, '--stdout'], { encoding: 'utf8' });
  assert.equal(exported.status, 0, exported.stderr);
  const section = exported.stdout.split('## Repository root')[1];
  assert.match(section, /ANY \/functions\/v1\/inbound-hook/);
});

test("the platform's verify_jwt is not a check: the public anon key gets past it", async (t) => {
  const root = repo(t);
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const profile = edgeFunction(atlas, 'profile');
  assert.ok(profile.meta.access, 'the door has a verdict');
  assert.notEqual(profile.meta.access.verdict, 'checked');
  assert.notEqual(profile.meta.access.verdict, 'intended-open');
  assert.equal(profile.meta.access.verdict, 'unknown');
  assert.match(profile.meta.access.reason, /public key/);
});
