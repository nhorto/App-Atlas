/** @fileoverview Not red: the devices page passes only ids, a hash and the last four characters to the client. */
import { headers } from 'next/headers';
import { SessionList } from '@/components/session-list';
import { auth, requireSession } from '@/lib/auth';

export default async function DevicesPage() {
  await requireSession();
  const sessions = await auth.api.listSessions({ headers: await headers() });
  const safe = sessions.map((session) => ({
    id: session.id,
    lastFour: session.token.slice(-4),
    tokenHash: session.tokenHash,
  }));
  return <SessionList sessions={safe} />;
}
