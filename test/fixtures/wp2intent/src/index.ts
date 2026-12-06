// The check comes from a package that is not installed here, so its body cannot be read:
// only atlas.json can say that `requireTeam` is a check.
import { Hono } from 'hono';
import { requireTeam } from '@acme/team-auth';

const app = new Hono();

app.get('/projects', async (c) => {
  const team = await requireTeam(c);
  return c.json({ team });
});
app.get('/share/:id', (c) => c.json({ shared: c.req.param('id') }));
app.get('/whoami', (c) => c.json({ me: null }));
app.post('/projects', async (c) => c.json({ ok: true }));

export default app;
