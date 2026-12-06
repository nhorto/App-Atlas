import express from 'express';
import { db } from './db';
const app = express();
const PUBLIC_PREFIXES = ['/api/public'];
const isPublic = (p: string) => PUBLIC_PREFIXES.some((x) => p.startsWith(x));
app.use((req, res, next) => {
  if (isPublic(req.path)) return next();
  if (!req.headers.authorization) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

app.post("/api/public/contact", async (req, res) => { const m = await db.message.create({ data: req.body }); res.json(m); });
app.get("/api/reports", async (req, res) => { res.json(await db.report.findMany()); });
app.listen(3000);
