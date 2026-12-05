import express from 'express';
import { db } from './db';
function deny(res: any) { return res.status(401).json({ error: 'Unauthorized' }); }
const app = express();
app.use((req, res, next) => {
  if (req.method === 'GET') return next();
  if (!req.headers.authorization) return deny(res);
  next();
});

app.post("/api/public/contact", async (req, res) => { const m = await db.message.create({ data: req.body }); res.json(m); });
app.get("/api/reports", async (req, res) => { res.json(await db.report.findMany()); });
app.listen(3000);
