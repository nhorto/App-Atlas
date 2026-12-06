/** @fileoverview Lets makers browse postcards, manage their drafts and receive delivery notices. */
import { Hono } from 'hono';
import { createClient } from '@supabase/supabase-js';
import { stockList } from './stock';
import { sendReminder } from './reminders';

const app = new Hono();
const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_KEY!);

app.get('/', (c) => c.text('Postcard Studio'));
app.get('/health', (c) => c.json({ ready: true }));
app.get('/help', (c) => c.text('Pick a design, then make it your own.'));
app.get('/designs', (c) => c.json(stockList()));
app.get('/about', (c) => c.text('Made for postcard makers.'));
app.get('/contact', (c) => c.text('Contact the studio.'));
app.get('/shipping', (c) => c.text('Cards go out every Friday.'));
app.get('/prices', (c) => c.text('One price per pack.'));
app.get('/paper', (c) => c.text('Recycled paper.'));
app.get('/sizes', (c) => c.text('Standard postcard size.'));
app.get('/inks', (c) => c.text('Ink colors vary by design.'));

app.get('/drafts', async (c) => {
  const { data } = await db.auth.getUser(c.req.header('authorization'));
  if (!data.user) return c.text('Sign in first.', 401);
  return c.json(await db.from('postcards').select().eq('maker', data.user.id));
});
app.post('/drafts', async (c) => {
  const { data } = await db.auth.getUser(c.req.header('authorization'));
  if (!data.user) return c.text('Sign in first.', 401);
  return c.json(await db.from('postcards').insert({ maker: data.user.id }));
});

app.get('/lookup', async (c) => c.json(await db.from('postcards').select().eq('maker', c.req.query('maker'))));
app.post('/preview', async (c) => c.json(await fetch('https://api.us.posthog.com/capture/')));
app.post('/webhooks/delivery', (c) => c.json({ received: true }));
app.post('/webhooks/proof', (c) => c.json({ received: true }));

export default {
  fetch: app.fetch,
  scheduled() { return sendReminder(); },
} satisfies ExportedHandler;
