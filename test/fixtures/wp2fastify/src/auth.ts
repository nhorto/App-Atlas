import type { FastifyInstance } from 'fastify';
import { AUTH_ROUTES } from './routes.js';

export function registerAuth(app: FastifyInstance): void {
  app.post(AUTH_ROUTES.login, async () => ({ ok: true }));
  app.post(AUTH_ROUTES.logout, async () => ({ ok: true }));
  app.get(AUTH_ROUTES.me, async (req) => ({ me: (req as { principal?: unknown }).principal }));
}
