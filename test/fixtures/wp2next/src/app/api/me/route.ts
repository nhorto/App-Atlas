// Returns the signed-in person, or null. Reading the session is not refusing anybody.
import { auth } from '../../../lib/auth';

export async function GET() {
  const session = await auth();
  return Response.json({ user: session?.user ?? null });
}
