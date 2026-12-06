import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { registerAuth } from './auth.js';
import { AUTH_ROUTES, SERVICE_ROUTES } from './routes.js';

type Mode = 'development' | 'production';

const PUBLIC: Record<Mode, ReadonlySet<string>> = {
  development: new Set([AUTH_ROUTES.login, AUTH_ROUTES.logout]),
  production: new Set([AUTH_ROUTES.login, AUTH_ROUTES.logout]),
};

function sessionFrom(req: { headers: Record<string, string | undefined> }): string | null {
  return req.headers.cookie ?? null;
}

function installAuthGate(app: FastifyInstance, mode: Mode): void {
  const isPublic = PUBLIC[mode];
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? req.url;
    if (isPublic.has(path)) return;
    const token = sessionFrom(req as never);
    if (token !== null) {
      return;
    }
    if (mode === 'production') return reply.code(401).send({ error: 'unauthenticated' });
    const principal = req.headers['x-dev-principal'];
    if (!principal) return reply.code(401).send({ error: 'unauthenticated' });
  });
}

export function buildApp(mode: Mode) {
  const app = Fastify();
  installAuthGate(app, mode);
  app.get(SERVICE_ROUTES.catalog, async () => []);
  app.get(SERVICE_ROUTES.attachment, async () => null);
  app.post('/api/commands/:name', async (req) => ({ ran: (req.params as { name: string }).name }));
  registerAuth(app);
  return app;
}
