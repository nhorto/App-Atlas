import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { createOrder, ordersFor } from '../controllers/orders.js';
import { db } from '../db.js';
import { summarize } from '../ai.js';
import { h, withAccount } from '../helpers.js';

export const apiRouter = Router();

const demoLimit = rateLimit({ windowMs: 24 * 60 * 60 * 1000, max: 3 });
const looseLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 100 });

apiRouter.post('/orders', createOrder);
apiRouter.get('/customers/:customerId/orders', ordersFor);

// Wrapped in a pass-through the project wrote: still this door's own handler.
apiRouter.post('/feedback', h(async (req, res) => {
  res.json(await db.feedback.create({ data: { text: req.body.text } }));
}));

// Wrapped in something that may turn callers away: not called open.
apiRouter.post('/notes', withAccount(async (req, res) => {
  res.json(await db.note.create({ data: { text: req.body.text } }));
}));

// A paid AI call with nothing in front.
apiRouter.post('/ai/summary', h(async (req, res) => res.json(await summarize(req.body.text))));
// The same behind a free-trial limit: three a day per visitor.
apiRouter.post('/ai/demo', demoLimit, h(async (req, res) => res.json(await summarize(req.body.text))));
// The same behind a loose limit: a hundred an hour per visitor.
apiRouter.post('/ai/bulk', looseLimit, h(async (req, res) => res.json(await summarize(req.body.text))));
