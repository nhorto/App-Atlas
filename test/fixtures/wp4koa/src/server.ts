import Koa from 'koa';
import Router from '@koa/router';
import { db } from './db';

const app = new Koa();
const router = new Router();

// Open, writes in its own handler.
router.post('/api/comments', async (ctx) => {
  ctx.body = await db.comment.create({ data: ctx.request.body as { text: string } });
});

// Who am I: the caller's own session, or null.
router.get('/api/me', async (ctx) => {
  const user = ctx.state.user;
  ctx.body = { user: user ?? null };
});

app.use(router.routes());
app.listen(3000);
