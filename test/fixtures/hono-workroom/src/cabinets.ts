/** @fileoverview Registers member-only cabinet requests and records their storage work. */
import { changeCabinet as change } from './descriptions.js';
import { requireMember } from './entry-check.js';
import { makeRouter } from './factory.js';

const base = makeRouter().basePath('/storage');
base.use('*', requireMember);

/** Serves cabinet changes below the storage address. */
export const cabinets = base.openapi(change, async (c) => {
  await c.env.DB.prepare('UPDATE cabinets SET reserved = 1').run();
  await c.env.CACHE.put('catalog-state', 'changed');
  await c.env.FILES.put('latest-label', 'reserved');
  await c.env.NOTICES.send({ event: 'cabinet-reserved' });
  return c.text('Cabinet updated');
}, () => undefined);
