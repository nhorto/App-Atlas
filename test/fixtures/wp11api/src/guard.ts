/** @fileoverview The fixture's sign-in check: refuses callers without a session. */
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';

/** Returns the signed-in user, or turns the caller away with 401. */
export async function requireUser(c: Context): Promise<{ id: string }> {
  const id = c.req.header('x-user');
  if (!id) throw new HTTPException(401, { message: 'Sign in first' });
  return { id };
}
