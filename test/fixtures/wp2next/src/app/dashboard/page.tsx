// Signed-out visitors are sent to the sign-in page before anything is read.
import { redirect } from 'next/navigation';
import { auth } from '../../lib/auth';

export default async function Dashboard() {
  const session = await auth();
  if (!session) redirect('/login');
  return <main>Hello {session.user?.name}</main>;
}
