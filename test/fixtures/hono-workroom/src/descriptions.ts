/** @fileoverview Describes the cabinet requests and a draft that is never served. */
import { createRoute as describe } from '@hono/zod-openapi';
import { requireMember } from './entry-check.js';

/** Describes the address where signed-in members can rename a cabinet. */
export const changeCabinet = describe({ method: 'patch', path: '/cabinets/{id}', responses: {} });

/** Records an unregistered draft for moving a cabinet. */
export const moveCabinet = describe({ method: 'post', path: '/draft', responses: {} });

/** Describes a request with its own check, outside the member-only sub-app. */
export const inventory = describe({
  method: 'post',
  path: '/inventory',
  middleware: [requireMember],
  responses: {},
});
