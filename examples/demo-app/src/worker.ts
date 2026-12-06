/** @fileoverview Gives App Atlas a small synthetic community board to check. */
import { Hono } from 'hono';
import type { Ai, D1Database } from '@cloudflare/workers-types';

type Bindings = {
  DB: D1Database;
  AI: Ai;
  STAFF_TOKEN: string;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get('/health', (c) => c.json({ online: true }));

app.post('/api/announcements', async (c) => {
  const { message } = await c.req.json<{ message: string }>();
  await c.env.DB.prepare('INSERT INTO announcements (message) VALUES (?)').bind(message).run();
  return c.json({ published: true }, 201);
});

app.post('/api/summarize', async (c) => {
  const { text } = await c.req.json<{ text: string }>();
  const summary = await c.env.AI.run('@cf/facebook/bart-large-cnn', { input_text: text });
  return c.json(summary);
});

app.get('/api/staff/drafts', async (c) => {
  if (!c.env.STAFF_TOKEN || c.req.header('Authorization') !== `Bearer ${c.env.STAFF_TOKEN}`) {
    return c.json({ error: 'Sign-in required' }, 401);
  }
  const drafts = await c.env.DB.prepare('SELECT id, message FROM drafts').all();
  return c.json(drafts.results);
});

app.post('/api/staff/drafts', async (c) => {
  if (!c.env.STAFF_TOKEN || c.req.header('Authorization') !== `Bearer ${c.env.STAFF_TOKEN}`) {
    return c.json({ error: 'Sign-in required' }, 401);
  }
  const { message } = await c.req.json<{ message: string }>();
  await c.env.DB.prepare('INSERT INTO drafts (message) VALUES (?)').bind(message).run();
  return c.json({ saved: true }, 201);
});

/** Routes incoming requests to the synthetic board and its staff tools. */
export default app;
