/** @fileoverview The fixture's sign-in library: who is calling, and the sessions they have open. */
export const auth = {
  api: {
    getSession: async (_options: unknown) => ({ user: { id: 'u1' }, session: { id: 's1', token: 't1' } }),
    listSessions: async (_options: unknown) => [{ id: 's1', token: 't1', tokenHash: 'h1', userAgent: 'x', createdAt: new Date() }],
  },
};

/** Returns the signed-in session, or sends the visitor to sign in. */
export async function requireSession() {
  const session = await auth.api.getSession({});
  if (!session) throw new Error('redirect:/sign-in');
  return session;
}
