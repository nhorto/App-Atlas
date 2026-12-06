import Fastify from 'fastify';
import { db } from './db';

const app = Fastify();

// Open, writes in its own handler.
app.post('/api/posts', async (request, reply) => {
  const post = await db.post.create({ data: request.body as { title: string } });
  return reply.code(201).send(post);
});

// The object form: open, deletes whichever user's posts the address names.
app.route({
  method: 'DELETE',
  url: '/api/users/:userId/posts',
  handler: async (request) => {
    const { userId } = request.params as { userId: string };
    return db.post.deleteMany({ where: { authorId: userId } });
  },
});

// Checked in its own handler: a 401 before the write.
app.post('/api/drafts', async (request, reply) => {
  if (!request.headers.authorization) return reply.code(401).send({ error: 'Unauthorized' });
  return db.draft.create({ data: request.body as { title: string } });
});

// A fixed reply.
app.get('/api/build-info', async () => ({ name: 'posts', version: 3 }));

app.listen({ port: 3000 });
