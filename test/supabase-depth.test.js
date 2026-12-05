/** @fileoverview Checks Supabase policy replay, caller refusals and credential receipts through the real atlas. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject, AtlasGraph, AtlasSource, callMcpTool, persistAtlas } from '../dist/node/index.js';
import { renderAtlasMarkdown } from '../dist/node/export/markdown.js';

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-supabase-depth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

function tool(root, name) {
  return callMcpTool(new AtlasSource(root), name, {}).content.map((item) => item.text).join('\n');
}

test('replays per-operation row policies and proves broad PostgREST writes with grants', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001_tables.sql': `-- Declares example rooms, memberships and preferences.
CREATE TABLE public.rooms (id uuid, owner_id uuid);
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
GRANT SELECT, UPDATE, DELETE ON public.rooms TO authenticated;
GRANT INSERT ON public.rooms TO anon;
CREATE POLICY "read rooms" ON public.rooms FOR SELECT TO authenticated USING (true);
CREATE POLICY "add rooms" ON public.rooms FOR INSERT TO anon WITH CHECK ((TRUE));
CREATE POLICY "change rooms" ON public.rooms FOR UPDATE TO authenticated USING (true);
CREATE POLICY "delete rooms" ON public.rooms FOR DELETE TO authenticated USING (true);
CREATE TABLE private.rooms (id uuid);
ALTER TABLE private.rooms ENABLE ROW LEVEL SECURITY;
CREATE POLICY scoped ON private.rooms FOR ALL TO service_role USING (true);
CREATE TABLE public.memberships (id uuid, user_id uuid);
ALTER TABLE memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY "read by anybody" ON memberships FOR SELECT USING (true);
CREATE POLICY own ON memberships FOR ALL TO authenticated USING ((SELECT auth.uid()) = memberships.user_id);
CREATE TABLE public.preferences (id uuid);
ALTER TABLE preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY "everyone" ON preferences FOR ALL TO authenticated USING (true);
CREATE POLICY narrower ON preferences AS RESTRICTIVE FOR UPDATE TO authenticated USING (current_setting('app.gate') = 'on');
CREATE TABLE public.delayed (id uuid);
ALTER TABLE delayed ENABLE ROW LEVEL SECURITY;
CREATE POLICY ready ON delayed FOR ALL TO authenticated USING (true);
CREATE TABLE public.groups (id uuid);
ALTER TABLE groups ENABLE ROW LEVEL SECURITY;
CREATE POLICY everyone ON groups FOR ALL USING (true);
`,
    'supabase/migrations/002_changes.sql': `-- Replaces policies without widening another table.
DROP POLICY IF EXISTS "delete rooms" ON public.rooms;
CREATE POLICY "delete rooms" ON public.rooms FOR DELETE TO authenticated USING (true);
DROP POLICY "read by anybody" ON memberships;
ALTER TABLE preferences DISABLE ROW LEVEL SECURITY;
REVOKE UPDATE ON public.groups FROM authenticated;
`,
  });
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  const rules = (name) => atlas.nodes.find((node) => node.kind === 'type' && node.name === name).meta.tableRules;
  assert.deepEqual(Object.fromEntries(Object.entries(rules('rooms')).map(([key, rule]) => [key, rule.kind])), {
    select: 'signed-in-all-rows', insert: 'public-write', update: 'signed-in-all-rows', delete: 'signed-in-all-rows',
  });
  assert.deepEqual(rules('rooms').delete.receipt, [
    { path: 'supabase/migrations/002_changes.sql', line: 3, nodeId: null },
  ]);
  assert.equal(rules('private.rooms').update.kind, 'service-only');
  assert.equal(rules('memberships').select.kind, 'owner-only');
  assert.equal(rules('memberships').update.kind, 'owner-only');
  assert.equal(rules('preferences').update.kind, 'no-rls');
  assert.equal(rules('preferences').update.receipt[0].line, 5);
  assert.equal(rules('groups').select.kind, 'public-read');
  assert.equal(rules('groups').update.kind, 'other');
  assert.match(rules('groups').update.reason, /revoke/);
  const door = (table, method) => atlas.nodes.find((node) => node.meta.route === `/rest/v1/${table}` &&
    node.meta.method === method)?.meta.access;
  assert.equal(door('rooms', 'DELETE').verdict, 'open');
  assert.match(door('rooms', 'DELETE').reason, /any signed-in user can delete every row in rooms/);
  assert.match(door('rooms', 'POST').reason, /anyone with the app's public key can insert rows into rooms/);
  assert.equal(door('delayed', 'PATCH').verdict, 'unknown');
  assert.equal(door('memberships', 'PATCH').verdict, 'checked');
  const markdown = renderAtlasMarkdown(new AtlasGraph(atlas));
  assert.match(markdown, /any signed-in user can delete every row in rooms \(supabase\/migrations\/002_changes\.sql:3\)/);
  persistAtlas(root, atlas);
  assert.match(tool(root, 'data_stores'), /any signed-in user can delete every row in rooms/);
});

test('holds back on restrictive policies and detects a mutable entitlement used by a view', async (t) => {
  const root = fixture(t, {
    'supabase/migrations/001.sql': `-- Gives users control of their own sample profile.
CREATE TABLE public.profiles (id uuid, plan text);
CREATE TABLE public.guarded_profiles (id uuid, plan text);
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE guarded_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY mine ON profiles FOR ALL TO authenticated USING (auth.uid() = id);
CREATE POLICY mine ON guarded_profiles FOR ALL TO authenticated USING (id = auth.uid());
CREATE OR REPLACE FUNCTION public.is_paid() RETURNS boolean LANGUAGE sql AS $$
  SELECT COALESCE((SELECT plan FROM public.profiles WHERE id = auth.uid()), 'free') = 'paid';
$$;
CREATE OR REPLACE FUNCTION public.guard_paid() RETURNS boolean LANGUAGE sql AS $$
  SELECT COALESCE((SELECT plan FROM public.guarded_profiles WHERE id = auth.uid()), 'free') = 'paid';
$$;
CREATE VIEW catalog AS SELECT CASE WHEN public.is_paid() THEN true ELSE false END AS paid;
CREATE VIEW guarded_catalog AS SELECT CASE WHEN public.guard_paid() THEN true ELSE false END AS paid;
REVOKE UPDATE (plan) ON guarded_profiles FROM authenticated;
CREATE TABLE drafts (id uuid, owner_id uuid);
ALTER TABLE drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY anyone ON drafts FOR SELECT USING (true);
CREATE POLICY writers ON drafts FOR UPDATE TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY restrict_write ON drafts AS RESTRICTIVE FOR UPDATE TO authenticated USING (organization_check());
CREATE POLICY auth_delete ON drafts FOR DELETE TO authenticated USING (true);
ALTER POLICY auth_delete ON drafts USING (auth.uid() = owner_id);
`,
  });
  const { atlas } = await analyzeProject(root);
  const table = (name) => atlas.nodes.find((n) => n.kind === 'type' && n.name === name).meta;
  assert.equal(table('drafts').tableRules.update.kind, 'other');
  assert.equal(table('drafts').tableRules.delete.kind, 'owner-only');
  assert.equal(table('drafts').tableRules.delete.receipt[0].line, 23);
  assert.equal(table('profiles').writableEntitlements[0].column, 'plan');
  assert.deepEqual(table('profiles').writableEntitlements[0].receipt.map((site) => site.line), [6, 9]);
  assert.equal(table('guarded_profiles').writableEntitlements, undefined);
});

test('reads caller verification and reachable effects in deployed Edge Functions', async (t) => {
  const db = `import { createClient } from 'npm:@supabase/supabase-js';
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const supabase = createClient(Deno.env.get('SUPABASE_URL'), serviceKey);
`;
  const paid = "await fetch('https://api.openai.com/v1/messages');";
  const write = "await supabase.from('articles').update({ featured: true });";
  const refuse = "return new Response('Unauthorized', { status: 401 });";
  const cases = {
    user: [`const { data: { user }, error } = await supabase.auth.getUser(req.headers.get('authorization'));
      if (error || !user) ${refuse}
      ${write}`, 'checked'],
    claims: [`const { data, error } = await supabase.auth.getClaims(jwt);
      if (!data?.claims || error) ${refuse}
      ${paid}`, 'checked'],
    optional: [`if (req.headers.get('authorization')) {
      const { data } = await supabase.auth.getUser();
      if (!data?.user) ${refuse}
    }
    ${paid}`, 'open'],
    'body-user': [`const { userId } = await req.json();
      if (!userId) ${refuse}
      const { data: member } = await supabase.from('members').select('role').eq('id', userId).single();
      if (member?.role !== 'editor') return new Response('Denied', { status: 403 });
      ${write}`, 'open'],
    'query-email': [`const email = new URL(req.url).searchParams.get('email');
      if (!email) ${refuse}
      ${write}`, 'open'],
    'identity-only': [`await supabase.auth.getUser();
      ${paid}`, 'open'],
    'truthy-result': [`const verified = await supabase.auth.getUser(jwt);
      if (!verified) ${refuse}
      ${paid}`, 'unknown'],
    'late-check': [`${paid}
      const { data } = await supabase.auth.getUser();
      if (!data?.user) ${refuse}`, 'open'],
    'unreachable': [`if (false) { ${paid} }
      return Response.json({ ok: true });`, 'unknown'],
    'provider-config': [`const { mode } = await req.json();
      if (mode === 'chat' && Deno.env.get('OPENAI_API_KEY')) { ${paid} }`, 'open'],
    'wrong-secret': [`const key = req.headers.get('authorization');
      if (key !== Deno.env.get('JOB_SECRET')) return new Response(null, { status: 404 });
      ${paid}`, 'unknown'],
    'unread-check': [`await verifyCaller(req);
      ${paid}`, 'unknown'],
    'verified-branch': [`const { data } = await supabase.auth.getUser();
      if (data?.user) { ${paid} }
      return Response.json({ done: true });`, 'unknown'],
    'user-scoped-write': [`const scoped = createClient(url, Deno.env.get('SB_PUBLIC_KEY'));
      await scoped.from('articles').update({ featured: true });`, 'unknown'],
    'sdk-call': [`const ai = new OpenAI();
      await ai.responses.create({ input: 'hello' });`, 'open'],
    'signed-webhook': [`try {
      await stripe.webhooks.constructEventAsync(body, signature, Deno.env.get('STRIPE_WEBHOOK_SECRET'));
      ${write}
    } catch {
      return Response.json({ error: 'Invalid signature' }, { status: 400 });
    }`, 'intended-open'],
    'unverified-webhook': [`const signature = req.headers.get('stripe-signature');
      if (!signature) return Response.json({ error: 'Missing header' }, { status: 400 });
      const body = await req.json();
      ${write}`, 'open'],
    'plain-fetch': [`await fetch('https://api.example.com/public');
      return Response.json({ ok: true });`, 'unknown'],
    'default-key': [paid, 'unknown'],
  };
  const config = Object.keys(cases).filter((name) => name !== 'default-key')
    .map((name) => `[functions."${name}"]\nverify_jwt = false\n`).join('\n');
  const root = fixture(t, {
    'supabase/config.toml': config,
    ...Object.fromEntries(Object.entries(cases).map(([name, [body]]) => [
      `supabase/functions/${name}/index.ts`, `/** @fileoverview Runs an example request handler. */
${db}import OpenAI from 'npm:openai@4';
Deno.serve(async (req) => { ${body} });`,
    ])),
  });
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  for (const [name, [, verdict]] of Object.entries(cases)) {
    const access = atlas.nodes.find((node) => node.meta.route === `/functions/v1/${name}`).meta.access;
    assert.equal(access.verdict, verdict, `${name}: ${access.reason}`);
    if (verdict === 'open') {
      assert.match(access.reason, /^anyone can send a request/);
      assert.ok(access.receipt.some(({ path }) => path === 'supabase/config.toml'));
    }
    if (verdict === 'checked') assert.ok(access.receipt.every((site) => site.line > 3));
  }
});

test('reports client secret references and committed literals without copying their values', async (t) => {
  const key = ['sk', 'live', 'Az1qW2sXe3dVc4tR5fGb6hY'].join('_');
  const jwt = [{ alg: 'HS256' }, { role: 'service_role', iss: 'synthetic' }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).concat('syntheticSignature123456').join('.');
  const anon = [{ alg: 'HS256' }, { role: 'anon', iss: 'supabase' }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).concat('syntheticSignature123457').join('.');
  const signing = Buffer.from('Branch test data for a named signing secret').toString('base64');
  const root = fixture(t, {
    'package.json': '{"name":"browser-fixture","dependencies":{"next":"1","vite":"1"}}',
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': `import './settings';
const openaiKey = import.meta.env.VITE_OPENAI_API_KEY;
const secret = import.meta.env['VITE_SERVICE_TOKEN'];
const publicKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const anonKey = "${anon}";
const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY;
`,
    'src/settings.ts': `export const source = process.env.SUPABASE_SERVICE_ROLE_KEY;`,
    'app/component.tsx': `'use client';
export const { NEXT_PUBLIC_STRIPE_SECRET_KEY: payment } = process.env;
export const ref = createClient(url, 'service_role');
export const helpText = 'service_role';
export const example = 'sk-your-api-key-goes-here';`,
    'app/api/server/route.ts': `export const read = () => process.env.STRIPE_SECRET_KEY;`,
    'supabase/functions/internal/index.ts': `const signingSecret = Deno.env.get('SIGNING_SECRET') || "${signing}";
export const token = "${jwt}";`,
    'lib/config.py': `provider_key = "${key}"`,
  });
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Atlas test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add synthetic source']);
  fs.writeFileSync(path.join(root, 'untracked.ts'), `export const demo = "${key}A";`);
  const { atlas } = await analyzeProject(root, { cache: 'off' });
  assert.deepEqual(atlas.meta.secretFindings.map((item) => item.name).sort(), [
    'API key literal', 'NEXT_PUBLIC_STRIPE_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'VITE_OPENAI_API_KEY',
    'VITE_SERVICE_TOKEN', 'service_role', 'signingSecret', 'token',
  ].sort());
  assert.deepEqual(atlas.meta.secretFindings.find(({ name }) => name === 'token'), {
    name: 'token', kind: 'source-literal', path: 'supabase/functions/internal/index.ts', line: 2,
  });
  persistAtlas(root, atlas);
  for (const output of [JSON.stringify(atlas), renderAtlasMarkdown(new AtlasGraph(atlas)), tool(root, 'env_vars')]) {
    assert.ok(output.includes('SUPABASE_SERVICE_ROLE_KEY'));
    for (const secret of [key, jwt, signing]) assert.ok(!output.includes(secret), 'secret value leaked');
  }
});
