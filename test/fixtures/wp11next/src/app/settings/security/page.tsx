/** @fileoverview Red: the security settings page passes every session's token to a client component. */
import { headers } from 'next/headers';
import { SessionList } from '@/components/session-list';
import { auth, requireSession } from '@/lib/auth';

export default async function SecurityPage() {
  await requireSession();
  const openSessions = await auth.api.listSessions({ headers: await headers() });
  const sessions = [...openSessions]
    .filter((device) => device.userAgent !== "")
    .map((device) => ({
      id: device.id,
      token: device.token,
    }));
  return <SessionList sessions={sessions} />;
}
