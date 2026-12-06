import express from 'express';
import { apiRouter } from './routes/index.js';
import adminRoutes from './routes/admin.js';
import { db } from './db.js';

const app = express();
app.use(express.json());

// Registered before the step below, so the step never runs for it.
app.post('/early', async (req, res) => {
  res.json(await db.event.create({ data: { at: Date.now() } }));
});

// A step that only passes every request on: it changes nothing about who gets in.
app.use((req, _res, next) => {
  console.log(req.method, req.path);
  next();
});

app.use('/api/v1', apiRouter);
app.use('/api/v1', adminRoutes(db));

// A step the app wrote that can answer a request itself. Only the doors registered after
// it are behind it.
app.use((req, res, next) => {
  if (req.headers['x-maintenance']) return res.status(503).json({ error: 'down for maintenance' });
  next();
});

app.post('/late', async (req, res) => {
  res.json(await db.event.create({ data: { at: Date.now() } }));
});

app.listen(3000);
