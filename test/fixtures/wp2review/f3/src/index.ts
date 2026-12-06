import express from 'express';
import { db } from './db';
import { sendError } from './errors';
import { getUserOrThrow, verifyAuth } from './session';
const app = express();
app.post('/api/a', async (req, res) => {
  try {
    if (!req.session?.user) return res.status(401).json({ error: 'Unauthorized' });
    const x = await db.item.create({ data: req.body });
    res.json(x);
  } catch (e) { res.status(500).json({ error: 'fail' }); }
});
app.post('/api/b', async (req, res) => {
  if (!req.session?.user) return sendError(res, 401, 'Unauthorized');
  const x = await db.item.create({ data: req.body });
  res.json(x);
});
app.post('/api/c', async (req, res) => {
  await getUserOrThrow(req);
  const x = await db.item.create({ data: req.body });
  res.json(x);
});
app.post('/api/d', async (req, res) => {
  const auth = await verifyAuth(req);
  if (!auth.ok) return res.status(401).json({ error: 'Unauthorized' });
  const x = await db.item.create({ data: req.body });
  res.json(x);
});
app.post('/api/e', async (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(401).json({ error: 'Unauthorized' });
  const x = await db.item.deleteMany({ where: { userId } });
  res.json(x);
});
app.post('/api/f', async (req, res) => {
  const session = req.session;
  if (!session?.user) { res.status(401).json({ error: 'Unauthorized' }); }
  const x = await db.item.create({ data: req.body });
  res.json(x);
});
app.listen(3000);
