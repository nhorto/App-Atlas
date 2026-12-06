/** @fileoverview A small Hono API whose doors send keys to the browser next to text that must never be shown. */
import { Hono } from 'hono';
import { db, decryptProviderKey, mask } from './db';
import { requireUser } from './guard';

type Env = { Bindings: { PARTNER_SECRET: string; OPENAI_API_KEY: string; WEBHOOK_SECRET: string } };
const app = new Hono<Env>();
const DEV_PARTNER = 'Gy6Tn2Rb8Hf4Jd';

// A fallback written beside the key.
app.get('/rotate', async (c) => {
  await requireUser(c);
  return c.json({ secret: c.env.PARTNER_SECRET ?? 'Zq7vR2mXw9LpT4kd' });
});

// Template text beside the key.
app.get('/link', async (c) => {
  await requireUser(c);
  return c.json({ header: `${c.env.PARTNER_SECRET}.Hd4Wq8Ln2Zt6Ry` });
});

// Two keys in one response, and (written in by the test) a key-shaped string far enough along the line to be cut off.
app.get('/both', async (c) => {
  await requireUser(c);
  return c.json({ partner: c.env.PARTNER_SECRET, openai: c.env.OPENAI_API_KEY, note: 'see the partner docs, page two', extra: 'x', signature: 'KEY_SHAPED_VALUE' });
});

// A fallback on the next line, a fallback kept in a constant, and a plain word as a fallback.
app.get('/dev', async (c) => {
  await requireUser(c);
  const partner = c.env.PARTNER_SECRET ||
    'Mv5Ks9Pt3Wc7Qx';
  const webhook = c.env.WEBHOOK_SECRET ?? 'swordfish';
  return c.json({ partner, fallback: c.env.PARTNER_SECRET || DEV_PARTNER, webhook, mode: 'dev' });
});

/** Reads one stored key with its plain value, for code that calls the provider. */
async function loadKey(id: string) {
  const stored = await db.query.providerKeys.findFirst({ id });
  return { id: stored.id, label: stored.label, apiKey: await decryptProviderKey(stored.apiKeyEncrypted) };
}

// Quiet: the row is spread, then its key is replaced with a masked one.
app.get('/keys/:id', async (c) => {
  await requireUser(c);
  const row = await loadKey(c.req.param('id'));
  return c.json({ ...row, apiKey: mask(row.apiKey) });
});

// Quiet: the same, masked in place.
app.get('/keys/:id/tail', async (c) => {
  await requireUser(c);
  const row = await loadKey(c.req.param('id'));
  return c.json({ ...row, apiKey: '••••' + row.apiKey.slice(-4) });
});

// Quiet: a list of rows, each with its key masked.
app.get('/keys', async (c) => {
  await requireUser(c);
  const rows = [await loadKey('k1'), await loadKey('k2')];
  return c.json(rows.map((row) => ({ ...row, apiKey: mask(row.apiKey) })));
});

// Red: the mask comes first, so the spread row's plain key wins.
app.get('/keys/:id/raw', async (c) => {
  await requireUser(c);
  const row = await loadKey(c.req.param('id'));
  return c.json({ apiKey: mask(row.apiKey), ...row });
});

export default app;
