// Deletes every note, and nothing asks who is calling. The one red door in this app.
import { prisma } from '../../../lib/db';

export async function POST() {
  await prisma.note.deleteMany();
  return Response.json({ ok: true });
}
