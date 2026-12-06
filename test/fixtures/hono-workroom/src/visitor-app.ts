/** @fileoverview Builds separate visitor and staff apps with some routes in common. */
import { Hono } from 'hono';
import { logger } from 'hono/logger';
import { requireMember } from './entry-check.js';

/** Makes one visitor app, with a member check on a subset of its doors. */
export function makeVisitorApp() {
  const app = new Hono();
  app.use(logger());
  app.use('/member/*', requireMember);
  app.post('/member/inside', (c) => c.text('Private bulletin'));
  app.post('/shared-bulletin', (c) => c.text('Public bulletin'));
  return app;
}

/** Makes an empty app for registrations that do not come from a factory body. */
export const makeEmptyApp = function () {
  return new Hono();
};

/** Chooses an app at runtime, with no single allocation standing for its result. */
export function chooseApp(staff) {
  const app = new Hono();
  app.use('*', requireMember);
  app.post('/unplaced', (c) => c.text('A bulletin'));
  if (staff) return app;
  return makeEmptyApp();
}
