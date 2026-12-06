import { Hono } from 'hono';
import { db } from './db';
import { auth, currentUser, requireUser } from './auth';
import { archiveNote, purgeNotes, removeFavorite, saveNote } from './notes';
import { unauthorized } from './errors';

const app = new Hono();

// The sign-in library answers everything under /api/auth.
app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

// A fixed greeting: the same for everyone.
app.get('/', (c) => c.text('Hello'));

// Open, and writes — in the handler itself.
app.post('/api/notes', async (c) => {
  const body = await c.req.json();
  const note = await db.note.create({ data: { text: body.text } });
  return c.json(note, 201);
});

// Open, and writes one call away.
app.post('/api/notes/quick', async (c) => {
  const { text } = await c.req.json();
  return c.json(await saveNote(text));
});

// Open, and writes two calls away.
app.post('/api/notes/:id/archive', async (c) => c.json(await archiveNote(c.req.param('id'))));

// Open, but the write is three calls away: not followed.
app.post('/api/notes/purge', async (c) => c.json(await purgeNotes()));

// Checked: requireUser throws a 401 before anything happens.
app.post('/api/notes/private', async (c) => {
  await requireUser(c);
  const body = await c.req.json();
  return c.json(await db.note.create({ data: { text: body.text, private: true } }));
});

// Reads a public list: anyone may read it, so this is not red.
app.get('/api/recipes', async (c) => c.json(await db.recipe.findMany()));

// The favorites shape: a user id from the address picks whose favorites are read or removed.
app.get('/api/favorites/:userId', async (c) => {
  const userId = c.req.param('userId');
  const rows = await db.favorite.findMany({ where: { userId } });
  return c.json(rows);
});
app.delete('/api/favorites/:userId/:recipeId', async (c) => {
  const { userId, recipeId } = c.req.param();
  return c.json(await removeFavorite(userId, recipeId));
});
// The same shape behind a check: checked, never red.
app.delete('/api/my/favorites/:userId/:recipeId', async (c) => {
  await requireUser(c);
  const { userId, recipeId } = c.req.param();
  return c.json(await removeFavorite(userId, recipeId));
});

// Who am I: the caller's own session, or null.
app.get('/api/me', async (c) => {
  const user = await currentUser(c);
  return c.json({ user: user ?? null });
});
// Near miss: also looks somebody up by an id from the query string.
app.get('/api/session', async (c) => {
  const user = await currentUser(c);
  const other = await db.user.findUnique({ where: { id: c.req.query('id') } });
  return c.json({ user, other });
});
// Near miss: called /whoami, but answers with every user.
app.get('/api/whoami', async (c) => {
  const user = await currentUser(c);
  const everyone = await db.user.findMany();
  return c.json({ user, everyone });
});

// Signing in: a wrong password is answered with a 401, which is the door working.
app.post('/api/login', async (c) => {
  const { email, password } = await c.req.json();
  const user = await db.user.findFirst({ where: { email } });
  if (!user || user.password !== password) return unauthorized(c);
  return c.json({ ok: true });
});

// Writes first, and only then asks for a key: the 401 comes too late to be a check.
app.post('/api/notes/late-check', async (c) => {
  const note = await db.note.create({ data: { text: 'x' } });
  if (!c.req.header('x-key')) return unauthorized(c);
  return c.json(note);
});

export default app;
