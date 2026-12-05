// Refuses a signed-out caller with a 401 before doing anything.
import { auth } from '../../../lib/auth';

export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user) return new Response('Unauthorized', { status: 401 });
  const body = await request.json();
  return Response.json(body);
}
