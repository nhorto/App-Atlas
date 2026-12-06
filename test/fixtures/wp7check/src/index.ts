/**
 * @fileoverview A synthetic app with one door per report question shape, and the near
 * misses beside them that must never be problems. Week 3's `check` tests edit a copy.
 */
import { Hono } from 'hono';
import { db } from './db';
import { requireUser } from './auth';
import { summarize } from './ai';

const app = new Hono();

// The same greeting for everyone: open on purpose.
app.get('/', (c) => c.text('Hello'));

// Question 1: anyone can write.
app.post('/api/notes', async (c) => {
  const body = await c.req.json();
  const note = await db.note.create({ data: { text: body.text } });
  return c.json(note, 201);
});

// Question 2: the caller picks whose notes come back.
app.get('/api/people/:userId/notes', async (c) => {
  const userId = c.req.param('userId');
  const rows = await db.note.findMany({ where: { userId } });
  return c.json(rows);
});

// Question 4: anyone can spend the AI budget.
app.post('/api/ask', async (c) => {
  const { text } = await c.req.json();
  return c.json(await summarize(text));
});

// Near miss: a read of something that may well be public. Couldn't tell, never a problem.
app.get('/api/menu', async (c) => c.json(await db.dish.findMany()));

// Near miss: the same write behind a real check. Checked, never a problem.
app.post('/api/notes/private', async (c) => {
  await requireUser(c);
  const body = await c.req.json();
  return c.json(await db.note.create({ data: { text: body.text, private: true } }));
});

export default app;
