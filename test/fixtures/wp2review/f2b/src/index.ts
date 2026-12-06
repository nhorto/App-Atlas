import express from 'express';
import { db } from './db';
const app = express();
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/public')) {
    if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
});

app.post("/api/public/contact", async (req, res) => { const m = await db.message.create({ data: req.body }); res.json(m); });
app.get("/api/reports", async (req, res) => { res.json(await db.report.findMany()); });
app.listen(3000);
