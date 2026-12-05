import express from 'express';
import { db } from './db';
const app = express();
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/public')) return next();
  if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  next();
});
app.post('/api/public/contact', async (req, res) => { res.json(await db.message.create({ data: req.body })); });
app.post('/public/x', async (req, res) => { res.json(await db.message.create({ data: req.body })); });
app.listen(3000);
