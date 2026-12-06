import { db } from './db';
export async function getUser(req: any) {
  const token = req.headers.authorization;
  if (!token) return null;
  const session = await db.session.findUnique({ where: { token } });
  if (!session) throw new HttpError(401, 'Invalid session');
  return session.user;
}
export async function optionalAuth(req: any, res: any, next: any) {
  const token = req.headers.authorization;
  if (!token) return next();
  const user = await db.session.findUnique({ where: { token } });
  if (!user) return res.status(401).json({ error: 'Invalid token' });
  req.user = user;
  next();
}
export function loadUser(req: any, opts: { optional?: boolean } = {}) {
  const u = req.session?.user;
  if (!u && !opts.optional) throw new HttpError(401, 'Sign in');
  return u;
}
class HttpError extends Error { constructor(public status: number, m: string) { super(m); } }
