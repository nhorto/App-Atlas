/** @fileoverview Refuses requests without a member session or the workshop's setup credential. */

/** Turns signed-out people away before the next step runs. */
export async function requireMember(c, next) {
  if (!c.get('session')) return c.text('Sign in', 401);
  await next();
}

/** Refuses setup when the supplied credential differs from the one in the environment. */
export function checkSetup(c) {
  if (c.req.header('authorization') !== c.env.SETUP_CREDENTIAL) throw new Error('Forbidden: 403');
}
