import { getServerSession } from 'next-auth';
import { UnauthorizedError } from './errors';
export async function requireSession() {
  const s = await getServerSession();
  if (!s?.user) throw new UnauthorizedError();
  return s;
}
export function assertAdmin(req: Request) {
  if (req.headers.get('x-admin-key') !== process.env.ADMIN_KEY) throw new UnauthorizedError();
}
