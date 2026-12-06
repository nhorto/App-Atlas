import { Router } from 'express';
import { authenticate } from '../auth.js';

/** Everything under /admin is behind `authenticate`, written once on the router. */
export default (db) => {
  const router = Router();
  router.use('/admin', authenticate(db));
  router.get('/admin/stats', async (_req, res) => res.json(await db.order.count()));
  router.post('/admin/reset', async (_req, res) => res.json(await db.order.deleteMany({})));
  return router;
};
