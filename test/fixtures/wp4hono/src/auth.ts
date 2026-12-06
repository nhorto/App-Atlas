import { betterAuth } from 'better-auth';
import type { Context } from 'hono';
import { db } from './db';

export const auth = betterAuth({});

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Who is calling, or null. Reads the session cookie and refuses nobody. */
export async function currentUser(c: Context) {
  const token = c.req.header('cookie');
  if (!token) return null;
  return db.session.findFirst({ where: { token } });
}

/** Stops a caller who is not signed in. */
export async function requireUser(c: Context) {
  const user = await currentUser(c);
  if (!user) throw new HttpError(401, 'Sign in first.');
  return user;
}
