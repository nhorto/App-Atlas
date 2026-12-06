/** @fileoverview Serves the original workshop and a second mount with an extra check. */
import { requireMember } from './entry-check.js';
import { makeRouter } from './factory.js';
import { rooms } from './rooms.js';

const app = makeRouter().basePath('/api');
const defaultRooms = rooms();
app.route('/north', defaultRooms);
app.use('/south/*', requireMember);
app.route('/south', Date.now() % 2 ? defaultRooms : rooms());

const annex = makeRouter();
annex.get('/notice', (c) => c.text('Visitor information'));
app.route('/annex', annex);
annex.use('*', requireMember);
annex.get('/added-too-late', (c) => c.text('Not on the mounted copy'));

app.use('/contact', requireMember);
app.get('/contact/mailing', (c) => c.text('Mailing address'));
app.doc31('/schema.json', { openapi: '3.1.0', info: { title: 'Workroom', version: '1' } });
app.get('/overlap', (c) => c.text('Public notice'));
app.get('/overlap', (c) => {
  if (!c.get('session')) return c.text('Sign in', 401);
  return c.text('Member notice');
});

const documents = [{ path: '/api/documents/diagram', methods: ['GET'] }] as const;
app.on(['GET', 'POST'], '/documents/*', (c, next) => {
  const entry = documents.find((row) => row.path === c.req.path);
  if (!entry || !(entry.methods as readonly string[]).includes(c.req.method)) return next();
  return c.env.FILES.get('diagram');
});

export default app;
