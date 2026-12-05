import express from 'express';
import { db } from './db';
import { getUser, optionalAuth, loadUser } from './auth';
const app = express();
app.post('/api/notes', async (req, res) => {
  const user = await getUser(req);
  const note = await db.note.create({ data: { body: req.body.text, userId: user?.id } });
  res.json(note);
});
app.post('/api/comments', optionalAuth, async (req, res) => {
  const c = await db.comment.create({ data: { body: req.body.text } });
  res.json(c);
});
app.post('/api/posts', async (req, res) => {
  const u = loadUser(req, { optional: true });
  const p = await db.post.create({ data: { body: req.body.text } });
  res.json(p);
});
app.listen(3000);
