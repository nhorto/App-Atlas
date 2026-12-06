/** @fileoverview Mounts visitor and staff doors and exercises differently named Hono continuations. */
import { Hono } from 'hono';
import { requireMember } from './entry-check.js';
import { chooseApp, makeEmptyApp, makeVisitorApp } from './visitor-app.js';

const root = new Hono().basePath('/access');
const visitors = makeVisitorApp();
const staff = makeVisitorApp();
visitors.post('/comment', (c) => c.text('Comment submitted'));
visitors.post('/member/added', (c) => c.text('Private comment submitted'));
staff.use('*', requireMember);
staff.post('/review', (c) => c.text('Comment reviewed'));
root.route('/visitor', visitors);
root.route('/staff', staff);
root.route('/uncertain', chooseApp(Math.random() > 0.5));

const direct = makeEmptyApp();
const directStaff = makeEmptyApp();
direct.post('/message', (c) => c.text('Message submitted'));
directStaff.use('*', requireMember);
directStaff.post('/moderate', (c) => c.text('Message moderated'));
root.route('/direct', direct);
root.route('/direct-staff', directStaff);

async function requireTooLate(c, proceed) {
  await proceed();
  if (!c.get('session')) return c.text('Sign in', 401);
}

const late = makeEmptyApp();
late.use('*', requireTooLate);
late.post('/mounted', (c) => c.text('Message submitted'));
root.route('/late', late);
root.post('/late-inline', async (c, n) => {
  if (!c.get('session')) {
    await n();
    return c.text('Sign in', 401);
  }
  return n();
}, (c) => c.text('Message submitted'));
root.post('/late-destructured', async function (c, { call: proceed }) {
  await proceed.call(arguments[1]);
  if (!c.get('session')) return c.text('Sign in', 401);
}, (c) => c.text('Message submitted'));
root.post('/late-named', requireTooLate, (c) => c.text('Message submitted'));
root.post('/before-next', requireMember, (c) => c.text('Message submitted'));
root.post('/unrelated-next', async (c, proceed) => {
  const next = () => c.req.header('accept');
  next();
  if (!c.get('session')) return c.text('Sign in', 401);
  await proceed();
}, (c) => c.text('Message submitted'));

export default root;
