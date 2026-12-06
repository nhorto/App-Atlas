/** @fileoverview Sign-in for the fixture: one check that really turns strangers away. */
import type { Context } from 'hono';
import { db } from './db';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Stops a caller who is not signed in. */
export async function requireUser(c: Context) {
  const token = c.req.header('cookie');
  const user = token ? await db.session.findFirst({ where: { token } }) : null;
  if (!user) throw new HttpError(401, 'Sign in first.');
  return user;
}
