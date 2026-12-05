/** @fileoverview Exercises Worker bindings, settings and the exported schedule. */
import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';

const app = new Hono();
const notes = { name: 'notes' };
app.get('/read', async (c) => {
  const db = drizzle(c.env.DB);
  await db.select().from(notes);
  await c.env.DB.prepare('SELECT title FROM notes').first();
  await c.env.CACHE.get('key');
  await c.env.FILES.get('file');
  await c.env.AI.run('model', { text: 'hello' });
  await c.env.TASKS.send({ action: 'refresh' });
  await fetch('https://api.resend.com/emails', { method: 'POST' });
  await fetch(`https://${c.env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`);
  const { ROOM, ASSETS } = c.env;
  c.env.SET_ONLY = 'updated';
  return c.json({ url: c.env.APP_URL, box: c.env.MAILBOX, mode: c.env.DEV_MODE, fallback: c.env.LOCAL_ONLY,
    aud: c.env.ACCESS_AUD, signature: c.env.SIGNING_TOKEN, localSecret: c.env.SAMPLE_SECRET,
    usesWindows: c.env['WINDOWS_ENV'], room: c.env.ROOM ?? ROOM, assets: c.env.ASSETS ?? ASSETS });
});

export default {
  fetch(req, env) {
    const d1 = env.DB;
    d1.prepare('UPDATE notes SET title = ?').bind('hello').run();
    env.DB.prepare(req.headers.get('query'));
    env.CACHE.put('key', 'value');
    env.FILES.put('file', 'content');
    return app.fetch(req, env);
  },
  scheduled(_event, env) {
    env.DB.prepare('DELETE FROM notes WHERE archived = 1').run();
  },
} satisfies ExportedHandler;
