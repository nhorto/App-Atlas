/** @fileoverview Exercises Next.js refusals, URL middleware and metadata, including cases where the evidence is incomplete. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeProject } from '../dist/node/index.js';

function write(root, file, text) {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
}

function fixture(t, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'atlas-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, 'package.json', JSON.stringify({ dependencies: { next: '^15.0.0' } }));
  for (const [file, code] of Object.entries(files)) {
    write(root, file, file.endsWith('.ico') ? code : `/** @fileoverview Synthetic Next.js example. */\n${code}`);
  }
  return root;
}

async function doors(root, options = {}) {
  const { atlas } = await analyzeProject(root, { followReferences: true, cache: 'off', ...options });
  return new Map(atlas.nodes.filter((n) => n.kind === 'endpoint').map((n) => [n.name, n.meta]));
}

const factory = `
  import { createServerClient as makeClient } from '@supabase/ssr';
  export const createClient = () => makeClient('url', 'key', {});
`;
const session = `
  import { createClient } from './factory';
  export async function readSession() {
    const client = createClient();
    const { data, error } = await client.auth.getSession();
    if (error) console.error(error);
    return data.session;
  }
`;

test('awaited sign-in helpers follow a request-cached Better Auth reader to the refusal', async (t) => {
  const root = fixture(t, {
    'auth.ts': `
      import { betterAuth as buildAuth } from 'better-auth';
      export const auth = buildAuth({});
    `,
    'checks.ts': `
      import { cache as requestCache } from 'react';
      import { headers } from 'next/headers';
      import { redirect } from 'next/navigation';
      import { auth } from './auth';
      const read = requestCache(async () => auth.api.getSession({ headers: await headers() }));
      export async function requireAccount() {
        const session = await read();
        if (!session) redirect('/sign-in');
        return session;
      }
      export async function returnsResponse() {
        const session = await read();
        if (!session) return Response.json({}, { status: 401 });
      }
      const fakeCache = (_callback) => async () => ({ user: {} });
      const fakeRead = fakeCache(async () => auth.api.getSession({ headers: await headers() }));
      export async function usesFakeCache() {
        const session = await fakeRead();
        if (!session) redirect('/sign-in');
      }
    `,
    'app/actions.ts': `
      'use server';
      import { requireAccount, returnsResponse, usesFakeCache } from '../checks';
      export async function checked() {
        const account = await requireAccount();
        return doWork(account);
      }
      export async function unawaited() {
        requireAccount();
        return doWork();
      }
      export async function responseIgnored() {
        await returnsResponse();
        return doWork();
      }
      export async function fake() {
        await usesFakeCache();
        return doWork();
      }
      export async function tooLate() {
        await doWork();
        await requireAccount();
      }
    `,
  });
  const result = await doors(root);
  const checked = result.get('checked').access;
  assert.equal(checked.verdict, 'checked');
  assert.equal(checked.receipt[0].path, 'checks.ts');
  assert.match(checked.receipt[0].snippet, /redirect/);
  for (const name of ['unawaited', 'responseIgnored', 'fake', 'tooLate']) {
    assert.equal(result.get(name).access.verdict, 'unknown', JSON.stringify(result.get(name).guards));
  }
});

test('redirect-only actions are public, with the redirect as evidence', async (t) => {
  const root = fixture(t, {
    'app/actions.ts': `
      'use server';
      import { redirect as navigate } from 'next/navigation';
      export async function sendToPage(destination: string) {
        return navigate(destination);
      }
      export const sendHome = async () => navigate('/');
      export async function redirectAfterWork() {
        await doWork();
        return navigate('/');
      }
      export async function destinationFromStore() {
        return navigate(findDestination());
      }
      export async function defaultFromStore(destination = findDestination()) {
        return navigate(destination);
      }
    `,
  });
  const result = await doors(root);
  for (const name of ['sendToPage', 'sendHome']) {
    const access = result.get(name).access;
    assert.equal(access.verdict, 'intended-open');
    assert.match(access.reason, /only redirects/);
    assert.match(access.receipt[0].snippet, /navigate\(/);
  }
  for (const name of ['redirectAfterWork', 'destinationFromStore', 'defaultFromStore']) {
    assert.equal(result.get(name).access.verdict, 'unknown', name);
  }
});

test('a route requires verified identity through two project files, including after a cached edit', async (t) => {
  const root = fixture(t, {
    'factory.ts': factory,
    'session.ts': session,
    'app/manage/route.ts': `
      import { readSession } from '../../session';
      export async function GET() {
        const session = await readSession();
        if (!session?.user) throw Error('Sign in first');
        return Response.json({ id: session.user.id });
      }
    `,
  });
  const first = (await doors(root, { cache: 'use' })).get('GET /manage').access;
  assert.equal(first.verdict, 'unknown');
  assert.match(first.reason, /without verifying who is calling/);
  assert.equal(first.receipt[0].path, 'session.ts');
  assert.equal(first.receipt[1].path, 'app/manage/route.ts');
  write(root, 'session.ts', session.replace('getSession()', 'getUser()').replace('return data.session;', 'return data.user;'));
  write(root, 'app/manage/route.ts', `
    /** @fileoverview Shows the account only after verifying the signed-in user. */
    import { readSession } from '../../session';
    export async function GET() {
      const user = await readSession();
      if (!user) throw Error('Sign in first');
      return Response.json({ id: user.id });
    }
  `);
  const verified = (await doors(root, { cache: 'use' })).get('GET /manage').access;
  assert.equal(verified.verdict, 'checked');
  assert.match(verified.receipt[0].snippet, /throw Error/);
  write(root, 'factory.ts', `
    /** @fileoverview Substitutes anonymous demo data for account sessions. */
    export const createClient = () => ({ auth: { getSession: () => ({ data: { session: { user: {} } } }) } });
  `);
  const edited = (await doors(root, { cache: 'use' })).get('GET /manage').access;
  assert.equal(edited.verdict, 'unknown');
});

test('server actions prove refusal, including aliases and a catch that ends the action', async (t) => {
  const root = fixture(t, {
    'factory.ts': factory,
    'session.ts': session,
    'format.ts': `export const failure = (message: string) => ({ error: encodeURIComponent(message) });`,
    'auth.ts': `import NextAuth from 'next-auth'; export const { auth } = NextAuth({});`,
    'app/page.tsx': `
      import { currentUser } from '@clerk/nextjs/server';
      export default async function Page() {
        const user = await currentUser();
        return <main>{user ? 'Hello again' : 'Welcome'}</main>;
      }
    `,
    'app/actions.ts': `
      'use server';
      import { createClient } from '../factory';
      import { readSession } from '../session';
      import { failure } from '../format';
      import { auth as clerk, currentUser } from '@clerk/nextjs/server';
      import { auth as authJs } from '../auth';
      import { redirect as go } from 'next/navigation';
      function baseUrl() {
        const url = process.env.PUBLIC_URL?.replace(' ', '') || 'https://example.com';
        return url.startsWith('http') ? url : 'https://' + url;
      }

      export async function checkout() {
        try {
          const client = createClient();
          const { error, data: { user: account } } = await client.auth.getUser();
          if (error || !account) {
            if (error) console.error(error);
            throw new Error('Missing account');
          }
          return account.id;
        } catch (error) {
          return failure(error.message);
        }
      }
      export const portal = async () => {
        const session = await readSession();
        if (!session?.user) return go(SIGNUP_URL);
        return session.user.id;
      };
      export const welcome = async () => {
        const { userId } = await clerk();
        if (!userId) return Response.json({ error: 'Sign in' }, { status: 401 });
        return userId;
      };
      export async function settings() {
        const session = await authJs();
        if (!session) throw new Error('Missing account');
        return session.user.email;
      }
      export async function softFail() {
        try {
          const user = await currentUser();
          if (!user) throw new Error('Missing account');
        } catch (error) {
          console.warn(error);
        }
        return 'work still happens';
      }
      export async function catchDoesWork() {
        try {
          const user = await currentUser();
          if (!user) throw new Error('Missing account');
        } catch (error) {
          return fetch('https://example.com/messages', { method: 'POST' });
        }
      }
      export async function promiseInsteadOfUser() {
        const user = currentUser();
        if (!user) throw new Error('Missing account');
        return 'work still happens';
      }
      export async function priorWork() {
        await fetch('https://example.com/messages', { method: 'POST' });
        const user = await currentUser();
        if (!user) throw new Error('Missing account');
      }
      export async function namesOnly(user: { id: string }) {
        if (!user) throw new Error('Missing account');
        return user.id;
      }
      export async function writeWhileThrowing() {
        const user = await currentUser();
        if (!user) throw await fetch('https://example.com/messages', { method: 'POST' });
      }
      export async function authObjectIsNotAUser() {
        const auth = await clerk();
        if (!auth) throw new Error('Missing account');
        return 'work still happens';
      }
    `.replace('SIGNUP_URL', '`${baseUrl()}/signup`'),
  });
  const all = await doors(root);
  for (const [name, snippet] of [
    ['checkout', /throw new Error/],
    ['welcome', /status: 401/],
    ['settings', /throw new Error/],
  ]) {
    assert.equal(all.get(name)?.access.verdict, 'checked', name);
    assert.match(all.get(name).access.receipt[0].snippet, snippet, name);
  }
  for (const name of [
    'softFail', 'catchDoesWork', 'promiseInsteadOfUser', 'priorWork', 'namesOnly',
    'writeWhileThrowing', 'authObjectIsNotAUser', 'portal', '/',
  ]) {
    assert.equal(all.get(name)?.access.verdict, 'unknown', name);
  }
});

test('awaited helpers must verify the identity they use to refuse access', async (t) => {
  const root = fixture(t, {
    'auth.ts': `
      /** @fileoverview Supplies three sign-in readers for the synthetic actions. */
      import { createServerClient } from '@supabase/ssr';
      import { cookies } from 'next/headers';
      async function client() {
        const jar = await cookies();
        return createServerClient('url', 'key', { cookies: jar });
      }
      export async function requireSession() {
        const supabase = await client();
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('Sign in first');
      }
      export async function requireUser() {
        const supabase = await client();
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) throw new Error('Sign in first');
      }
      export async function requireClaims() {
        const supabase = await client();
        const { data: { claims } } = await supabase.auth.getClaims();
        if (!claims?.sub) throw new Error('Sign in first');
      }
    `,
    'app/actions.ts': `
      /** @fileoverview Lets a signed-in caller submit changes through three test actions. */
      'use server';
      import { createServerClient } from '@supabase/ssr';
      import { requireSession, requireUser, requireClaims } from '../auth';
      export async function saveFromCookie() { await requireSession(); return 'saved'; }
      export async function saveForUser() { await requireUser(); return 'saved'; }
      export async function saveFromClaims() { await requireClaims(); return 'saved'; }
      export async function verifyAfterCookie() {
        const supabase = createServerClient('url', 'key', {});
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new Error('Sign in first');
        await requireUser();
        return 'saved';
      }
    `,
    'app/settings/route.ts': `
      /** @fileoverview Tests a session-based 401 that the general refusal reader can see. */
      import { createServerClient } from '@supabase/ssr';
      export async function POST() {
        const supabase = createServerClient('url', 'key', {});
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return Response.json({}, { status: 401 });
        return Response.json({ saved: true });
      }
      export async function PUT() {
        const supabase = createServerClient('url', 'key', {});
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) throw new UnauthorizedError();
        return Response.json({ saved: true });
      }
    `,
  });
  const all = await doors(root);
  for (const name of ['saveFromCookie', 'POST /settings', 'PUT /settings']) {
    const access = all.get(name)?.access;
    assert.equal(access?.verdict, 'unknown', name);
    assert.match(access.reason, /without verifying who is calling/);
    assert.match(access.receipt[0].snippet, /getSession/);
  }
  for (const name of ['saveForUser', 'saveFromClaims', 'verifyAfterCookie']) {
    assert.equal(all.get(name)?.access.verdict, 'checked', name);
  }
});

test('middleware matches concrete URLs without lending a refusal to excluded or conditional paths', async (t) => {
  const simplePage = 'export default function Page() { return <main>Welcome</main>; }';
  const route = 'export function GET() { return Response.json({ ready: true }); }';
  const root = fixture(t, {
    'app/secure/page.tsx': simplePage,
    'app/excluded/page.tsx': simplePage,
    'app/always/route.ts': route,
    'app/conditional/route.ts': route,
    'app/other/[id]/route.ts': route,
    'app/actions.ts': `'use server'; export async function action() { return 'ok'; }`,
    'middleware.ts': `
      import { currentUser } from '@clerk/nextjs/server';
      import { NextResponse } from 'next/server';
      export async function middleware() {
        const user = await currentUser();
        if (!user) return NextResponse.json({ error: 'Sign in' }, { status: 401 });
        return NextResponse.next();
      }
      export const config = { matcher: [
        '/((?!excluded|conditional|other).*)',
        { source: '/always' },
        { source: '/conditional', has: [{ type: 'header', key: 'x-check' }] },
        '/other/specific'
      ] };
    `,
  });
  const all = await doors(root);
  assert.equal(all.get('/secure').access.verdict, 'checked');
  assert.equal(all.get('/secure').access.receipt[0].path, 'middleware.ts');
  assert.equal(all.get('GET /always').access.verdict, 'checked');
  assert.equal(all.get('/excluded').access.verdict, 'intended-open');
  assert.equal(all.get('GET /conditional').access.verdict, 'unknown');
  assert.equal(all.get('GET /other/:id').access.verdict, 'unknown');
  const action = all.get('action');
  assert.equal(action.access.verdict, 'unknown');
  assert.deepEqual(action.guards, []);
  assert.equal(action.gateUnclear, undefined);
});

test('reserved metadata modules and static files get receipts, while personalized metadata stays unknown', async (t) => {
  const root = fixture(t, {
    'app/robots.ts': `export default function robots() { return { rules: { userAgent: '*', allow: '/' } }; }`,
    'app/sitemap.ts': `export default function sitemap() { return [{ url: 'https://example.com' }]; }`,
    'app/favicon.ico': 'fixture for file discovery only',
    'app/opengraph-image.tsx': `export default function og() { return new Response('card'); }`,
    'app/twitter-image.tsx': `export { default } from './opengraph-image';`,
    'app/private/robots.ts': `export default function NotARootConvention() { return {}; }`,
    'app/brand/sitemap.ts': `export const helper = () => 'local helper';`,
  });
  const all = await doors(root);
  for (const [route, file] of [
    ['/robots.txt', 'robots.ts'], ['/sitemap.xml', 'sitemap.ts'], ['/favicon.ico', 'favicon.ico'],
    ['/opengraph-image', 'opengraph-image.tsx'], ['/twitter-image', 'twitter-image.tsx'],
  ]) {
    const access = all.get(`GET ${route}`).access;
    assert.equal(access.verdict, 'intended-open', route);
    assert.equal(access.receipt[0].path, `app/${file}`);
  }
  assert.equal(all.has('GET /private/robots.txt'), false);
  assert.equal(all.has('GET /brand/sitemap.xml'), false);
  const ignored = await doors(root, { ignore: ['app/favicon.ico'] });
  assert.equal(ignored.has('GET /favicon.ico'), false);
  write(root, '.gitignore', 'app/favicon.ico\n');
  write(root, 'app/sitemap.ts', `
    /** @fileoverview Supplies multiple named sitemap files. */
    export function generateSitemaps() { return [{ id: 0 }]; }
    export default function sitemap() { return [{ url: 'https://example.com' }]; }
  `);
  write(root, 'app/opengraph-image.tsx', `
    /** @fileoverview Builds a personalized card. */
    import { currentUser } from '@clerk/nextjs/server';
    export default async function og() {
      const user = await currentUser();
      return new Response(user?.id ?? 'card');
    }
  `);
  const personalized = await doors(root);
  assert.equal(personalized.has('GET /favicon.ico'), false);
  assert.equal(personalized.has('GET /sitemap.xml'), false);
  assert.equal(personalized.get('GET /opengraph-image').access.verdict, 'unknown');
  assert.equal(personalized.get('GET /twitter-image').access.verdict, 'unknown');
});
