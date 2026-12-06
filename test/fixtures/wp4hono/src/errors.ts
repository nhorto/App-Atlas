import type { Context } from 'hono';

/** Answers 401. Called wherever a handler decides to say no. */
export const unauthorized = (c: Context) => c.json({ error: 'unauthorized' }, 401);
