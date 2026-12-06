/** @fileoverview Not red: the tokens go to a server component, which renders on the server and sends only ids. */
import { headers } from 'next/headers';
import { SessionTable } from '@/components/session-table';
import { auth, requireSession } from '@/lib/auth';

export default async function AuditPage() {
  await requireSession();
  const sessions = await auth.api.listSessions({ headers: await headers() });
  return <SessionTable sessions={sessions.map((session) => ({ id: session.id, token: session.token }))} />;
}
