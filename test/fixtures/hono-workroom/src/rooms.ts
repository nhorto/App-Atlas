/** @fileoverview Groups the workshop's cabinet requests and its public information. */
import { createRoute } from '@hono/zod-openapi';
import { cabinets as storage } from './cabinets.js';
import { inventory } from './descriptions.js';
import { checkSetup } from './entry-check.js';
import { makeRouter } from './factory.js';

class ReplyError extends Error {
  constructor(readonly status: number) { super(); }
}

/** Mounts the cabinet app and returns the workshop's complete route table. */
export function rooms() {
  return makeRouter().basePath('/rooms').route('/equipment', storage)
    .get('/', (c) => c.text('Workshop hours'))
    .openapi(inventory, (c) => c.text('Inventory requested'))
    .post('/open-workshop', (c) => {
      checkSetup(c);
      return c.text('Ready');
    })
    .openapi(createRoute({ method: 'post', path: '/reserve', responses: {} }), (c) => {
      const secret = c.env.SETUP_CREDENTIAL;
      if (!secret) throw new ReplyError(503);
      if (c.req.header('authorization') !== secret) throw new ReplyError(403);
      return c.text('Reserved');
    });
}
