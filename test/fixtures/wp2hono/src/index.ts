import { Hono } from 'hono';
import { HttpError } from './errors.ts';
import { currentPerson, requireAgent, requireOrch, requirePerson } from './auth.ts';
import { ownCard } from './cards.ts';

const app = new Hono().basePath('/api');

// Same-origin only for browsers. A caller who sends no origin header walks straight
// past this, so it is not a check on who is calling.
app.use('*', async (c, next) => {
  const origin = c.req.header('origin');
  if (origin && origin !== 'https://app.example' && c.req.method !== 'GET') throw new HttpError(403, 'Bad origin');
  await next();
});

app.post('/auth/start', async (c) => c.json({ ok: true }));
app.post('/auth/verify', async (c) => c.json({ ok: true }));
app.post('/auth/logout', async (c) => c.json({ ok: true }));
app.get('/me', async (c) => {
  const p = await currentPerson(c);
  return c.json({ person: p });
});
app.get('/e/:token', async (c) => c.redirect('/'));
app.get('/health', (c) => c.json({ ok: true }));

app.get('/inbox', async (c) => {
  const me = await requirePerson(c);
  return c.json({ me });
});
app.get('/cards/:id', async (c) => {
  const card = await ownCard(c, c.req.param('id'));
  return c.json(card);
});
app.post('/agent/ask', async (c) => {
  const machine = requireAgent(c);
  return c.json({ machine });
});
app.get('/orch/work', async (c) => { requireOrch(c); return c.json([]); });

export default { fetch: app.fetch };
