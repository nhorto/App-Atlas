/** @fileoverview A small Hono API with doors that do and don't send a stored key to the browser. */
import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { askProvider, loadProviderCredentials, loadProviderSummary } from './credentials';
import { db, decryptProviderKey, hashKey } from './db';
import { requireUser } from './guard';

type Env = { Bindings: { OPENAI_API_KEY: string; STRIPE_PUBLISHABLE_KEY: string; MODEL_NAME: string } };
const app = new Hono<Env>();

// Red: a stored key, decrypted, sent back in the response.
app.post('/api/keys/:id/reveal', async (c) => {
  const user = await requireUser(c);
  const row = await db.query.providerKeys.findFirst({ id: c.req.param('id'), userId: user.id });
  if (!row) return c.json({ error: 'not found' }, 404);
  const apiKey = await decryptProviderKey(row.apiKeyEncrypted);
  return c.json({ apiKey });
});

// Red: the same, through a helper in another file.
app.get('/api/provider/credentials', async (c) => {
  const user = await requireUser(c);
  return c.json(await loadProviderCredentials(user.id));
});

// Red: a secret environment variable sent back.
app.get('/api/debug/config', async (c) => {
  await requireUser(c);
  return c.json({ model: c.env.MODEL_NAME, key: c.env.OPENAI_API_KEY });
});

// Not red: only a hash of the key.
app.get('/api/keys/:id/fingerprint', async (c) => {
  const user = await requireUser(c);
  const row = await db.query.providerKeys.findFirst({ id: c.req.param('id'), userId: user.id });
  return c.json({ hash: row?.apiKeyHash, digest: hashKey(row?.apiKeyEncrypted ?? '') });
});

// Not red: a masked value, the key's id and whether there is one.
app.get('/api/keys', async (c) => {
  const user = await requireUser(c);
  const rows = await db.query.providerKeys.findMany({ userId: user.id });
  return c.json(rows.map((row) => ({
    keyId: row.id,
    masked: `••••${row.apiKeyLast4}`,
    hasKey: !!row.apiKeyEncrypted,
    preview: (row.apiKeyEncrypted ?? '').slice(-4),
  })));
});

// Not red: the settings summary helper drops the key.
app.get('/api/provider/summary', async (c) => {
  const user = await requireUser(c);
  return c.json(await loadProviderSummary(user.id));
});

// Not red: the server calls the provider and sends back only the answer.
app.post('/api/provider/ask', async (c) => {
  const user = await requireUser(c);
  return c.json(await askProvider(user.id, 'hello'));
});

// Not red: the session token goes into an httpOnly cookie, never the body.
app.post('/api/login', async (c) => {
  const session = await db.query.sessions.findFirst({ userId: 'u1' });
  setCookie(c, 'session', session?.token ?? '', { httpOnly: true, secure: true, sameSite: 'Lax' });
  return c.json({ ok: true });
});

// Not red: a caller's own session token handed back to them is how sign-in works.
app.post('/api/token', async (c) => {
  const session = await db.query.sessions.findFirst({ userId: 'u1' });
  return c.json({ token: session?.token });
});

// Not red: a publishable key is meant for the browser.
app.get('/api/public-config', (c) => c.json({ publishableKey: c.env.STRIPE_PUBLISHABLE_KEY }));

// Not red: a new key shown once to the person who just made it.
app.post('/api/keys', async (c) => {
  const user = await requireUser(c);
  const apiKey = crypto.randomUUID();
  await db.insert('providerKeys').values({ userId: user.id, apiKeyHash: hashKey(apiKey) });
  return c.json({ apiKey });
});

export default app;
